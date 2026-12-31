//! Scheduled cleanup for unused work item images (`work.image_cleanup`).
//!
//! # Lock order
//!
//! The job runner holds `scheduled_jobs` (`FOR UPDATE`). This handler then locks only
//! `tasks` (`FOR UPDATE`) before checking `work_comments`, deleting the `work_item_images` row,
//! recording the audit event, and inserting `blob.reclaim` (`dedupe_key: None`).
//!
//! It never takes the Work org advisory lock (`hashtextextended(org_id, 7)`), `teams`,
//! `organizations` (`FOR UPDATE`), `workspace_org_storage`, or `blobs` (deleting a child row in
//! `work_item_images` does not lock the referenced `blobs` row). Every scheduler (`register_image`,
//! `register_images_in_create`, `patch_item`, `bulk_edit_items`) inserts `work.image_cleanup` with
//! `dedupe_key: None`, so none of them waits on a runner-held job row:
//! - `patch_item` / `bulk_edit_items`: `advisory(7)` -> `tasks FOR UPDATE` -> `INSERT scheduled_jobs`
//! - `register_image`: `advisory(7)` -> `tasks FOR SHARE` -> `organizations FOR KEY SHARE` ->
//!   `workspace_org_storage FOR UPDATE` -> `blobs FOR SHARE` -> `INSERT scheduled_jobs`
//! - `create_comment`: `advisory(7)` -> `INSERT work_comments` (`tasks FOR KEY SHARE` via FK)
//! - `team_delete`: `teams FOR UPDATE` -> `tasks FOR UPDATE`
//! - `blob.reclaim`: `scheduled_jobs` -> `blobs FOR UPDATE`
//!
//! Because `FOR UPDATE` on `tasks` conflicts with `FOR UPDATE`, `FOR SHARE`, and `FOR KEY SHARE`,
//! no concurrent patch, registration, or comment insert can add an image address unseen while
//! this handler checks and deletes, and no lock cycle can form.
//! Audit events are written to `audit_logs`, which has no foreign key to `organizations` or `tasks`.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use achilles_audit::{Actor, AuditError, AuditEvent, Outcome};
use achilles_db::BoxFuture;
use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, JobRegistryError, NewScheduledJob, RecoveryPolicy,
    ScheduledJobHandler, schedule_job, schedule_jobs,
};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

/// The scheduled job kind that removes an unreferenced `work_item_images` row.
pub const WORK_IMAGE_CLEANUP_JOB: &str = "work.image_cleanup";

/// Seven days before an unreferenced registered image is removed, so an open draft does not lose
/// its picture.
pub const WORK_IMAGE_CLEANUP_GRACE_SECS: i64 = 7 * 86_400;

const HANDLER_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a failed cleanup is run again. The age counts from the row's `created_at`, a whole
/// grace period before the job is due, so this must stay well above that period.
const RECOVERY_MAX_AGE: Duration = Duration::from_secs(30 * 86_400);

/// Registers [`WorkImageCleanupHandler`] on `registry`.
pub fn register_job_handlers(registry: JobRegistry) -> Result<JobRegistry, JobRegistryError> {
    registry.register(Arc::new(WorkImageCleanupHandler))
}

/// Schedules `work.image_cleanup` for `(org_id, item_id, blob_id)` due after
/// [`WORK_IMAGE_CLEANUP_GRACE_SECS`], in the caller's transaction.
///
/// Uses no dedupe key so callers holding `tasks` or Work org locks never block on a runner-held
/// pending job row (see module docs).
pub(crate) async fn schedule_work_image_cleanup(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
    blob_id: Uuid,
) -> Result<(), sqlx::Error> {
    let run_at_ms = cleanup_run_at(conn).await?;
    schedule_job(conn, &cleanup_job(org_id, item_id, blob_id, run_at_ms)).await?;
    Ok(())
}

/// Schedules `work.image_cleanup` for every registered image of `item_id` whose UUID appeared in
/// `old_texts` and no longer appears in `new_texts` (case-insensitive).
pub(crate) async fn schedule_removed_image_cleanups(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
    old_texts: &[&str],
    new_texts: &[&str],
) -> Result<(), sqlx::Error> {
    let mut old_ids = BTreeSet::new();
    for text in old_texts {
        collect_uuids(text, &mut old_ids);
    }
    if old_ids.is_empty() {
        return Ok(());
    }
    let mut new_ids = BTreeSet::new();
    for text in new_texts {
        collect_uuids(text, &mut new_ids);
    }
    let removed: Vec<Uuid> = old_ids.difference(&new_ids).copied().collect();
    if removed.is_empty() {
        return Ok(());
    }
    let registered: Vec<Uuid> = sqlx::query_scalar(
        "SELECT blob_id FROM work_item_images
         WHERE org_id = $1 AND item_id = $2 AND blob_id = ANY($3)
         ORDER BY blob_id",
    )
    .bind(org_id)
    .bind(item_id)
    .bind(&removed)
    .fetch_all(&mut *conn)
    .await?;
    if registered.is_empty() {
        return Ok(());
    }
    let run_at_ms = cleanup_run_at(conn).await?;
    let jobs: Vec<NewScheduledJob> = registered
        .into_iter()
        .map(|blob_id| cleanup_job(org_id, item_id, blob_id, run_at_ms))
        .collect();
    schedule_jobs(conn, &jobs).await
}

async fn cleanup_run_at(conn: &mut PgConnection) -> Result<i64, sqlx::Error> {
    let now_ms: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(conn)
        .await?;
    Ok(now_ms.saturating_add(WORK_IMAGE_CLEANUP_GRACE_SECS.saturating_mul(1000)))
}

fn cleanup_job(org_id: Uuid, item_id: Uuid, blob_id: Uuid, run_at_ms: i64) -> NewScheduledJob {
    NewScheduledJob {
        id: Uuid::now_v7(),
        org_id,
        kind: WORK_IMAGE_CLEANUP_JOB.to_owned(),
        run_at_ms,
        payload: json!({ "itemId": item_id, "blobId": blob_id }),
        dedupe_key: None,
    }
}

/// Collects every UUID literal found in `text` (case-insensitive).
fn collect_uuids(text: &str, out: &mut BTreeSet<Uuid>) {
    let bytes = text.as_bytes();
    if bytes.len() < 36 {
        return;
    }
    let mut i = 0;
    while i + 36 <= bytes.len() {
        if bytes.get(i + 8) == Some(&b'-')
            && bytes.get(i + 13) == Some(&b'-')
            && bytes.get(i + 18) == Some(&b'-')
            && bytes.get(i + 23) == Some(&b'-')
            && let Some(slice) = bytes.get(i..i + 36)
            && let Ok(candidate) = std::str::from_utf8(slice)
            && let Ok(id) = Uuid::parse_str(candidate)
        {
            out.insert(id);
            i += 36;
            continue;
        }
        i += 1;
    }
}

fn contains_uuid_ci(text: &str, needle_lower: &str) -> bool {
    let haystack = text.as_bytes();
    let needle = needle_lower.as_bytes();
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|window| window.eq_ignore_ascii_case(needle))
}

fn parse_payload(payload: &Value) -> Result<(Uuid, Uuid), JobError> {
    let object = payload.as_object().ok_or_else(|| {
        JobError::Permanent(
            "work.image_cleanup payload must be {\"itemId\": <uuid>, \"blobId\": <uuid>}"
                .to_owned(),
        )
    })?;
    if object.len() != 2 {
        return Err(JobError::Permanent(
            "work.image_cleanup payload must be {\"itemId\": <uuid>, \"blobId\": <uuid>}"
                .to_owned(),
        ));
    }
    let item_id = object
        .get("itemId")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| JobError::Permanent("missing or invalid itemId".to_owned()))?;
    let blob_id = object
        .get("blobId")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| JobError::Permanent("missing or invalid blobId".to_owned()))?;
    Ok((item_id, blob_id))
}

async fn restore_work_org(conn: &mut PgConnection, previous: Option<&str>) -> Result<(), JobError> {
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(previous.unwrap_or(""))
        .execute(&mut *conn)
        .await
        .map_err(retry)?;
    Ok(())
}

/// Runs one `work.image_cleanup` job inside its claiming transaction.
#[derive(Clone, Copy, Debug, Default)]
pub struct WorkImageCleanupHandler;

impl ScheduledJobHandler for WorkImageCleanupHandler {
    fn kind(&self) -> &'static str {
        WORK_IMAGE_CLEANUP_JOB
    }

    fn timeout(&self) -> Duration {
        HANDLER_TIMEOUT
    }

    /// An older server marks this kind `failed` as unknown while it runs after a rollback. Without
    /// recovery the image would stay for good.
    fn recovery(&self) -> Option<RecoveryPolicy> {
        Some(RecoveryPolicy {
            max_age: RECOVERY_MAX_AGE,
        })
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        _ctx: &'a JobContext,
    ) -> BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            let (item_id, blob_id) = parse_payload(&job.payload)?;
            let org_id = job.org_id;
            let expected_org = org_id.to_string();

            // `tasks`, `work_comments`, and `work_item_images` enforce RLS on `achilles.work_org`.
            // Verify it took effect so a missing setting never looks like "not named anywhere".
            let previous: Option<String> =
                sqlx::query_scalar("SELECT current_setting('achilles.work_org', true)")
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(retry)?;
            sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
                .bind(&expected_org)
                .execute(&mut *conn)
                .await
                .map_err(retry)?;
            let active_org: Option<String> =
                sqlx::query_scalar("SELECT current_setting('achilles.work_org', true)")
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(retry)?;
            if active_org.as_deref() != Some(expected_org.as_str()) {
                return Err(JobError::Retry(
                    "achilles.work_org setting mismatch".to_owned(),
                ));
            }

            let row: Option<(bool, String, String)> = sqlx::query_as(
                "SELECT is_archived, description, acceptance
                 FROM tasks
                 WHERE org_id = $1 AND id = $2
                 FOR UPDATE",
            )
            .bind(org_id)
            .bind(item_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(retry)?;
            let Some((is_archived, description, acceptance)) = row else {
                restore_work_org(conn, previous.as_deref()).await?;
                return Ok(());
            };
            if is_archived {
                restore_work_org(conn, previous.as_deref()).await?;
                return Ok(());
            }

            let needle = blob_id.to_string();
            let in_item_text =
                contains_uuid_ci(&description, &needle) || contains_uuid_ci(&acceptance, &needle);
            if in_item_text {
                restore_work_org(conn, previous.as_deref()).await?;
                return Ok(());
            }

            // `work_comments` has no soft-delete column, so every row is a live comment.
            let in_comments: bool = sqlx::query_scalar(
                "SELECT EXISTS (
                     SELECT 1 FROM work_comments
                     WHERE org_id = $1 AND item_id = $2
                       AND (strpos(lower(body), $3) > 0 OR $4 = ANY(attachment_ids))
                 )",
            )
            .bind(org_id)
            .bind(item_id)
            .bind(&needle)
            .bind(blob_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(retry)?;
            if in_comments {
                restore_work_org(conn, previous.as_deref()).await?;
                return Ok(());
            }

            let deleted = sqlx::query(
                "DELETE FROM work_item_images
                 WHERE org_id = $1 AND item_id = $2 AND blob_id = $3",
            )
            .bind(org_id)
            .bind(item_id)
            .bind(blob_id)
            .execute(&mut *conn)
            .await
            .map_err(retry)?;
            if deleted.rows_affected() == 1 {
                achilles_audit::record(
                    &mut *conn,
                    &AuditEvent {
                        org_id: Some(org_id),
                        actor: Actor::system(),
                        request_id: None,
                        action: "work.item_image_removed".to_owned(),
                        object_type: Some("work_item".to_owned()),
                        object_id: Some(item_id),
                        outcome: Outcome::Succeeded,
                        metadata: json!({ "blobId": blob_id, "reason": "unused" }),
                    },
                )
                .await
                .map_err(audit_error)?;
                achilles_blobs::schedule_blob_reclaim(&mut *conn, org_id, blob_id)
                    .await
                    .map_err(retry)?;
            }

            restore_work_org(conn, previous.as_deref()).await?;
            Ok(())
        })
    }
}

fn retry(err: sqlx::Error) -> JobError {
    JobError::Retry(err.to_string())
}

fn audit_error(err: AuditError) -> JobError {
    match err {
        AuditError::InvalidInput(rule) => JobError::Permanent(rule.to_owned()),
        AuditError::Storage { cause, .. } => JobError::Retry(cause),
    }
}
