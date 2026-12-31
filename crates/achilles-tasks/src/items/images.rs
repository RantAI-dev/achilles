//! Images attached to work items (`work_item_images`) and their org storage quota contributor.
//!
//! Unlike Docs images, a row in `work_item_images` is the only record that the bytes are used:
//! its `ON DELETE NO ACTION` foreign key keeps the blob on `blob.reclaim`, and
//! [`WorkQuotaContributor`] counts each distinct blob once towards the organization's storage.
use std::sync::Arc;

use achilles_blobs::{BlobError, is_raster_type, lock_ready_blob};
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::workspace_hooks::{BoxFuture, StorageHookError, StorageQuotaContributor};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::{
    Caller, Result, access, begin, conflict, db, invalid,
    items::image_cleanup::schedule_work_image_cleanup, missing,
};

/// Maximum number of images one work item may hold.
pub const MAX_ITEM_IMAGES: i64 = 100;

/// Pixel dimensions read from a raster image header.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImageSize {
    pub width: i32,
    pub height: i32,
}

/// Request body for `POST /v1/work-items/{itemId}/images`.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegisterWorkItemImage {
    pub blob_id: String,
}

/// One image registered on a work item.
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemImage {
    pub blob_id: String,
    pub width: i32,
    pub height: i32,
    pub content_type: String,
    pub size_bytes: i64,
}

/// Result of registering an image on a work item.
#[derive(Debug, Clone)]
pub struct RegisteredWorkImage {
    pub image: WorkItemImage,
    pub created: bool,
}

/// The refusal for bytes that are not a raster picture a work item can show.
#[must_use]
pub fn not_an_image(field: &str) -> ApiError {
    ApiError::invalid(vec![FieldError {
        field: field.to_owned(),
        code: "invalid".into(),
        message: "Use a JPEG, PNG, WebP or GIF image of at most 16384 by 16384 pixels.".into(),
    }])
}

fn storage_limit_error() -> ApiError {
    ApiError::new(ErrorCode::WorkspaceStorageLimitReached)
}

fn from_blob_error(err: BlobError) -> ApiError {
    match err {
        BlobError::NotFound => missing(),
        BlobError::Denied => crate::denied(),
        BlobError::Conflict => conflict(),
        BlobError::StorageLimitReached => storage_limit_error(),
        BlobError::Invalid(fields) => ApiError::invalid(fields),
        BlobError::TooLarge => ApiError::new(ErrorCode::PayloadTooLarge),
        other => ApiError::new(ErrorCode::Internal).with_cause(other.to_string()),
    }
}

/// Judges a registration before taking locks or reading S3. `Some(size)` means the image is
/// already registered on the item so no object read is needed; `None` means the caller must
/// probe the object outside any transaction.
pub async fn prepare_image(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    blob_id: Uuid,
    max_size_bytes: u64,
) -> Result<Option<ImageSize>> {
    let mut tx = begin(pool, caller, false).await?;
    access::item(&mut tx, caller, item_id, true).await?;
    let is_archived: bool =
        sqlx::query_scalar("SELECT is_archived FROM tasks WHERE org_id = $1 AND id = $2")
            .bind(caller.org_id)
            .bind(item_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
    if is_archived {
        return Err(conflict());
    }

    if let Some((width, height)) =
        existing_registration(&mut tx, caller.org_id, item_id, blob_id).await?
    {
        return Ok(Some(ImageSize { width, height }));
    }

    judge_blob(&mut tx, caller, blob_id, max_size_bytes, "/blobId").await?;
    Ok(None)
}

/// Pre-judges one blob from `NewWorkItem.imageBlobIds` before probing S3; any refusal maps to
/// `400 invalid_request` on `/imageBlobIds`.
pub async fn prepare_create_blob(
    pool: &PgPool,
    caller: &Caller,
    blob_id: Uuid,
    max_size_bytes: u64,
) -> Result<()> {
    let mut tx = begin(pool, caller, false).await?;
    match judge_blob(&mut tx, caller, blob_id, max_size_bytes, "/imageBlobIds").await {
        Ok(_) => Ok(()),
        Err(err) if (400..500).contains(&err.status()) => Err(invalid("/imageBlobIds")),
        Err(err) => Err(err),
    }
}

/// Registers a probed image on `item_id`, re-judging access, blob state and org storage quota
/// under the canonical locks.
#[allow(
    clippy::too_many_arguments,
    reason = "caller, ids, probed size, and quota context"
)]
pub async fn register_image(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    blob_id: Uuid,
    size: ImageSize,
    max_size_bytes: u64,
    quota_limit: u64,
    contributors: &[Arc<dyn StorageQuotaContributor<PgConnection>>],
) -> Result<RegisteredWorkImage> {
    let mut tx = begin(pool, caller, true).await?;
    access::item(&mut tx, caller, item_id, true).await?;
    let is_archived: bool =
        sqlx::query_scalar("SELECT is_archived FROM tasks WHERE org_id = $1 AND id = $2 FOR SHARE")
            .bind(caller.org_id)
            .bind(item_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
    if is_archived {
        return Err(conflict());
    }

    if let Some((width, height)) =
        existing_registration(&mut tx, caller.org_id, item_id, blob_id).await?
    {
        let ready = lock_ready_blob(&mut tx, caller.org_id, blob_id)
            .await
            .map_err(from_blob_error)?;
        let content_type = ready
            .detected_type
            .filter(|found| is_raster_type(found))
            .ok_or_else(|| not_an_image("/blobId"))?;
        tx.commit().await.map_err(db)?;
        return Ok(RegisteredWorkImage {
            image: WorkItemImage {
                blob_id: blob_id.to_string(),
                width,
                height,
                content_type,
                size_bytes: ready.size_bytes,
            },
            created: false,
        });
    }

    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM work_item_images WHERE org_id = $1 AND item_id = $2",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if count >= MAX_ITEM_IMAGES {
        return Err(conflict());
    }

    // Canonical lock order: organizations (FOR KEY SHARE) -> workspace_org_storage (FOR UPDATE)
    // -> workspace_upload_reservations -> blobs (FOR SHARE).
    let ledger_used = lock_org_storage_row(&mut tx, caller.org_id).await?;
    let ready = lock_ready_blob(&mut tx, caller.org_id, blob_id)
        .await
        .map_err(from_blob_error)?;
    let uploaded_by: Option<Uuid> =
        sqlx::query_scalar("SELECT uploaded_by FROM blobs WHERE org_id = $1 AND id = $2")
            .bind(caller.org_id)
            .bind(blob_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
    if uploaded_by != Some(caller.user_id) {
        return Err(missing());
    }
    if !u64::try_from(ready.size_bytes).is_ok_and(|s| s <= max_size_bytes) {
        return Err(ApiError::new(ErrorCode::PayloadTooLarge));
    }
    let content_type = ready
        .detected_type
        .filter(|found| is_raster_type(found))
        .ok_or_else(|| not_an_image("/blobId"))?;

    let reserved_released = consume_reservation(&mut tx, caller.org_id, blob_id).await?;
    if !reserved_released && !blob_already_counted(&mut tx, caller.org_id, blob_id).await? {
        let used = total_used_bytes(&mut tx, caller.org_id, ledger_used, contributors).await?;
        let add = u64::try_from(ready.size_bytes).map_err(|_| invalid("/blobId"))?;
        if used.checked_add(add).is_none_or(|t| t > quota_limit) {
            return Err(storage_limit_error());
        }
    }

    let inserted = sqlx::query(
        "INSERT INTO work_item_images (org_id, item_id, blob_id, width, height, added_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, item_id, blob_id) DO NOTHING",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(blob_id)
    .bind(size.width)
    .bind(size.height)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let created = inserted.rows_affected() == 1;
    if created {
        caller
            .audit(
                &mut tx,
                "work.item_image_added",
                "work_item",
                item_id,
                json!({ "blobId": blob_id, "sizeBytes": ready.size_bytes }),
            )
            .await?;
        schedule_work_image_cleanup(&mut tx, caller.org_id, item_id, blob_id)
            .await
            .map_err(db)?;
    }

    tx.commit().await.map_err(db)?;
    Ok(RegisteredWorkImage {
        image: WorkItemImage {
            blob_id: blob_id.to_string(),
            width: size.width,
            height: size.height,
            content_type,
            size_bytes: ready.size_bytes,
        },
        created,
    })
}

/// Registers probed images inside `create_item`'s transaction. Any refused blob returns `400` on
/// `/imageBlobIds` so the whole create rolls back cleanly.
#[allow(
    clippy::too_many_arguments,
    reason = "create transaction, caller, probed images, and quota context"
)]
pub(crate) async fn register_images_in_create(
    conn: &mut PgConnection,
    caller: &Caller,
    item_id: Uuid,
    images: &[(Uuid, ImageSize)],
    max_size_bytes: u64,
    quota_limit: u64,
    contributors: &[Arc<dyn StorageQuotaContributor<PgConnection>>],
) -> Result<()> {
    if images.is_empty() {
        return Ok(());
    }
    let mut sorted: Vec<(Uuid, ImageSize)> = images.to_vec();
    sorted.sort_by_key(|(id, _)| *id);

    let ledger_used = lock_org_storage_row(conn, caller.org_id).await?;
    let mut additional_bytes: u64 = 0;
    let mut verified: Vec<(Uuid, ImageSize, i64, bool)> = Vec::with_capacity(sorted.len());

    for (blob_id, size) in sorted {
        let ready = match lock_ready_blob(conn, caller.org_id, blob_id).await {
            Ok(ready) => ready,
            Err(
                BlobError::NotFound
                | BlobError::Denied
                | BlobError::Conflict
                | BlobError::Invalid(_)
                | BlobError::TooLarge,
            ) => return Err(invalid("/imageBlobIds")),
            Err(err) => return Err(from_blob_error(err)),
        };
        let uploaded_by: Option<Uuid> =
            sqlx::query_scalar("SELECT uploaded_by FROM blobs WHERE org_id = $1 AND id = $2")
                .bind(caller.org_id)
                .bind(blob_id)
                .fetch_one(&mut *conn)
                .await
                .map_err(db)?;
        if uploaded_by != Some(caller.user_id)
            || !u64::try_from(ready.size_bytes).is_ok_and(|s| s <= max_size_bytes)
            || !ready.detected_type.as_deref().is_some_and(is_raster_type)
        {
            return Err(invalid("/imageBlobIds"));
        }
        let has_res = has_reservation(conn, caller.org_id, blob_id).await?;
        if !has_res && !blob_already_counted(conn, caller.org_id, blob_id).await? {
            let add = u64::try_from(ready.size_bytes).map_err(|_| invalid("/imageBlobIds"))?;
            additional_bytes = additional_bytes
                .checked_add(add)
                .ok_or_else(storage_limit_error)?;
        }
        verified.push((blob_id, size, ready.size_bytes, has_res));
    }

    if additional_bytes > 0 {
        let used = total_used_bytes(conn, caller.org_id, ledger_used, contributors).await?;
        if used
            .checked_add(additional_bytes)
            .is_none_or(|t| t > quota_limit)
        {
            return Err(storage_limit_error());
        }
    }

    for (blob_id, size, size_bytes, has_res) in verified {
        if has_res {
            let _ = consume_reservation(conn, caller.org_id, blob_id).await?;
        }
        let inserted = sqlx::query(
            "INSERT INTO work_item_images (org_id, item_id, blob_id, width, height, added_by)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (org_id, item_id, blob_id) DO NOTHING",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .bind(blob_id)
        .bind(size.width)
        .bind(size.height)
        .bind(caller.user_id)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
        if inserted.rows_affected() == 1 {
            caller
                .audit(
                    conn,
                    "work.item_image_added",
                    "work_item",
                    item_id,
                    json!({ "blobId": blob_id, "sizeBytes": size_bytes }),
                )
                .await?;
            schedule_work_image_cleanup(conn, caller.org_id, item_id, blob_id)
                .await
                .map_err(db)?;
        }
    }

    Ok(())
}

/// Authorizes downloading `blob_id` as an image of `item_id` inside one `REPEATABLE READ`
/// snapshot so access revocation and registration are judged consistently.
pub async fn resolve_image_download(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    blob_id: Uuid,
) -> Result<()> {
    let mut tx = achilles_db::begin_request(pool).await.map_err(db)?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(caller.org_id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    caller.recheck(&mut tx).await?;
    access::item(&mut tx, caller, item_id, false).await?;
    let registered: bool = sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM work_item_images
            WHERE org_id = $1 AND item_id = $2 AND blob_id = $3
        )",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(blob_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if !registered {
        return Err(missing());
    }
    tx.commit().await.map_err(db)?;
    Ok(())
}

async fn existing_registration(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
    blob_id: Uuid,
) -> Result<Option<(i32, i32)>> {
    sqlx::query_as(
        "SELECT width, height FROM work_item_images
         WHERE org_id = $1 AND item_id = $2 AND blob_id = $3",
    )
    .bind(org_id)
    .bind(item_id)
    .bind(blob_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)
}

async fn judge_blob(
    conn: &mut PgConnection,
    caller: &Caller,
    blob_id: Uuid,
    max_size_bytes: u64,
    field: &str,
) -> Result<i64> {
    let row: Option<(Option<Uuid>, String, i64, Option<String>)> = sqlx::query_as(
        "SELECT uploaded_by, status, size, detected_type FROM blobs WHERE org_id = $1 AND id = $2",
    )
    .bind(caller.org_id)
    .bind(blob_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?;
    let Some((uploaded_by, status, size_bytes, detected_type)) = row else {
        return Err(missing());
    };
    if uploaded_by != Some(caller.user_id) {
        return Err(missing());
    }
    if status != "ready" {
        return Err(conflict());
    }
    if !u64::try_from(size_bytes).is_ok_and(|s| s <= max_size_bytes) {
        return Err(ApiError::new(ErrorCode::PayloadTooLarge));
    }
    if !detected_type.as_deref().is_some_and(is_raster_type) {
        return Err(not_an_image(field));
    }
    Ok(size_bytes)
}

async fn lock_org_storage_row(conn: &mut PgConnection, org_id: Uuid) -> Result<u64> {
    sqlx::query("SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE")
        .bind(org_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?;
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING",
    )
    .bind(org_id)
    .execute(&mut *conn)
    .await
    .map_err(db)?;
    let (active, trashed, reserved): (i64, i64, i64) = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes
         FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE",
    )
    .bind(org_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    [active, trashed, reserved]
        .into_iter()
        .try_fold(0_u64, |sum, v| {
            let v = u64::try_from(v).ok()?;
            sum.checked_add(v)
        })
        .ok_or_else(|| {
            ApiError::new(ErrorCode::Internal).with_cause("invalid org storage counters")
        })
}

async fn total_used_bytes(
    conn: &mut PgConnection,
    org_id: Uuid,
    ledger_used: u64,
    contributors: &[Arc<dyn StorageQuotaContributor<PgConnection>>],
) -> Result<u64> {
    let mut total = ledger_used;
    for contributor in contributors {
        let bytes = contributor
            .used_bytes(&mut *conn, org_id)
            .await
            .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err.to_string()))?;
        total = total.checked_add(bytes).ok_or_else(|| {
            ApiError::new(ErrorCode::Internal).with_cause("storage bytes overflow")
        })?;
    }
    Ok(total)
}

async fn has_reservation(conn: &mut PgConnection, org_id: Uuid, blob_id: Uuid) -> Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM workspace_upload_reservations
            WHERE org_id = $1 AND blob_id = $2
        )",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)
}

async fn consume_reservation(conn: &mut PgConnection, org_id: Uuid, blob_id: Uuid) -> Result<bool> {
    let size: Option<i64> = sqlx::query_scalar(
        "DELETE FROM workspace_upload_reservations
         WHERE org_id = $1 AND blob_id = $2 RETURNING size_bytes",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?;
    if let Some(size) = size {
        sqlx::query(
            "UPDATE workspace_org_storage
             SET reserved_bytes = GREATEST(reserved_bytes - $2, 0), updated_at = now()
             WHERE org_id = $1",
        )
        .bind(org_id)
        .bind(size)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
        return Ok(true);
    }
    Ok(false)
}

async fn blob_already_counted(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM workspace_blob_refs WHERE org_id = $1 AND blob_id = $2)
             OR EXISTS (SELECT 1 FROM crdt_snapshot_blob_pins WHERE org_id = $1 AND blob_id = $2)
             OR EXISTS (SELECT 1 FROM work_item_images WHERE org_id = $1 AND blob_id = $2)",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)
}

/// Counts each distinct blob referenced by `work_item_images` once towards the organization's
/// storage quota, excluding blobs already counted by Drive refs, upload reservations, or CRDT pins.
#[derive(Debug, Clone, Copy, Default)]
pub struct WorkQuotaContributor;

const HOOK: &str = "work";

const USED_BYTES_SQL: &str = "SELECT COALESCE(SUM(b.size), 0)::bigint
     FROM blobs b
     WHERE b.org_id = $1
       AND EXISTS (
           SELECT 1 FROM work_item_images i
           WHERE i.org_id = b.org_id AND i.blob_id = b.id
       )
       AND NOT EXISTS (
           SELECT 1 FROM workspace_blob_refs r
           WHERE r.org_id = b.org_id AND r.blob_id = b.id
       )
       AND NOT EXISTS (
           SELECT 1 FROM workspace_upload_reservations v
           WHERE v.org_id = b.org_id AND v.blob_id = b.id
       )
       AND NOT EXISTS (
           SELECT 1 FROM crdt_snapshot_blob_pins p
           WHERE p.org_id = b.org_id AND p.blob_id = b.id
       )";

fn hook_failure(err: sqlx::Error) -> StorageHookError {
    StorageHookError {
        hook: HOOK,
        message: err.to_string(),
        is_retryable: achilles_db::is_retryable_error(&err),
    }
}

impl StorageQuotaContributor<PgConnection> for WorkQuotaContributor {
    fn name(&self) -> &'static str {
        HOOK
    }

    fn used_bytes<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
    ) -> BoxFuture<'a, std::result::Result<u64, StorageHookError>> {
        Box::pin(async move {
            // `work_item_images` enforces RLS on `achilles.work_org`. The trait runs inside the
            // caller's transaction, so set it transaction-local and restore the prior value on
            // success; on an error the caller rolls the transaction back.
            let previous: Option<String> =
                sqlx::query_scalar("SELECT current_setting('achilles.work_org', true)")
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(hook_failure)?;
            sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
                .bind(org_id.to_string())
                .execute(&mut *conn)
                .await
                .map_err(hook_failure)?;
            let used: i64 = sqlx::query_scalar(USED_BYTES_SQL)
                .bind(org_id)
                .fetch_one(&mut *conn)
                .await
                .map_err(hook_failure)?;
            sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
                .bind(previous.as_deref().unwrap_or(""))
                .execute(&mut *conn)
                .await
                .map_err(hook_failure)?;
            u64::try_from(used).map_err(|_| StorageHookError {
                hook: HOOK,
                message: "negative byte total".to_owned(),
                is_retryable: false,
            })
        })
    }
}
