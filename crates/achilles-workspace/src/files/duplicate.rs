//! The Drive duplicate hook: copies the source's current version as version 1
//! of the new asset, reusing its blob, thumbnail and filename with 0 new bytes. It never checks the
//! quota, so a duplicate succeeds when the org is full.

use achilles_audit::{Actor, ActorType, AuditEvent, Outcome};
use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{
    AssetDuplicate, AssetDuplicateHook, HookActor, StorageHookError,
};
use achilles_db::BoxFuture;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::WorkspaceError;
use crate::storage::failure::hook_failure;
use crate::storage::{apply_ref_delta, lock_org_storage};

/// Copies one Drive file's current version onto a duplicate. Registered in `serve.rs`.
#[derive(Clone, Copy, Debug, Default)]
pub struct DriveDuplicateHook;

type SourceVersionRow = (Uuid, Option<Uuid>, i64, Option<i64>, Option<String>);

fn hook_error(message: impl Into<String>) -> StorageHookError {
    StorageHookError {
        hook: "drive_duplicate",
        message: message.into(),
        is_retryable: false,
    }
}

/// Maps a workspace failure onto the hook error the caller sees, keeping a database
/// failure's retryability (a deadlock or lock timeout may run the transaction again).
fn workspace_failure(err: WorkspaceError) -> StorageHookError {
    match err {
        WorkspaceError::Database(cause) => hook_failure(cause),
        WorkspaceError::Hook(hook_err) => hook_err,
        other => hook_error(other.to_string()),
    }
}

fn actor_of(hook_actor: &HookActor) -> Result<Actor, StorageHookError> {
    match hook_actor.user_id {
        Some(user_id) => {
            let kind = if hook_actor.is_guest {
                ActorType::Guest
            } else {
                ActorType::User
            };
            Actor::new(kind, user_id).map_err(|err| hook_error(err.to_string()))
        }
        None => Ok(Actor::system()),
    }
}

impl AssetDuplicateHook<PgConnection> for DriveDuplicateHook {
    fn name(&self) -> &'static str {
        "drive_duplicate"
    }

    fn handles(&self, kind: AssetKind) -> bool {
        kind == AssetKind::File
    }

    fn duplicate<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        dup: &'a AssetDuplicate,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            // The caller holds the source asset row (FOR SHARE); the org row comes next, in
            // the canonical order, before any refs row is locked.
            lock_org_storage(conn, dup.org_id)
                .await
                .map_err(workspace_failure)?;

            let source: Option<SourceVersionRow> = sqlx::query_as(
                "SELECT v.blob_id, v.thumbnail_blob_id, b.size, tb.size, v.filename \
                     FROM workspace_assets a \
                     JOIN workspace_file_versions v \
                       ON v.org_id = a.org_id AND v.asset_id = a.id \
                       AND v.id = a.current_file_version_id \
                     JOIN blobs b ON b.org_id = v.org_id AND b.id = v.blob_id \
                     LEFT JOIN blobs tb \
                       ON tb.org_id = v.org_id AND tb.id = v.thumbnail_blob_id \
                     WHERE a.org_id = $1 AND a.id = $2",
            )
            .bind(dup.org_id)
            .bind(dup.source_asset_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(hook_failure)?;
            let Some((blob_id, thumbnail_blob_id, size_bytes, thumbnail_size, filename)) = source
            else {
                return Err(hook_error("the source file has no current version"));
            };

            let version_id = Uuid::now_v7();
            // is_pinned stays false on the copy: a pin belongs to the version a person
            // pinned, and the new version has not been pinned by anyone.
            sqlx::query(
                "INSERT INTO workspace_file_versions \
                 (id, org_id, asset_id, version_number, blob_id, thumbnail_blob_id, \
                  is_pinned, created_by, filename) \
                 VALUES ($1, $2, $3, 1, $4, $5, false, $6, $7)",
            )
            .bind(version_id)
            .bind(dup.org_id)
            .bind(dup.new_asset_id)
            .bind(blob_id)
            .bind(thumbnail_blob_id)
            .bind(dup.actor.user_id)
            .bind(filename)
            .execute(&mut *conn)
            .await
            .map_err(hook_failure)?;
            sqlx::query(
                "UPDATE workspace_assets \
                 SET current_file_version_id = $3, updated_at = now() \
                 WHERE org_id = $1 AND id = $2",
            )
            .bind(dup.org_id)
            .bind(dup.new_asset_id)
            .bind(version_id)
            .execute(&mut *conn)
            .await
            .map_err(hook_failure)?;

            // Two blobs in one transaction are locked in id order, by their refs rows here.
            let mut refs: Vec<(Uuid, i64)> = vec![(blob_id, size_bytes)];
            if let (Some(thumbnail_id), Some(thumbnail_bytes)) = (thumbnail_blob_id, thumbnail_size)
            {
                refs.push((thumbnail_id, thumbnail_bytes));
            }
            refs.sort_by_key(|(blob_id, _)| *blob_id);
            for (ref_blob_id, ref_size) in refs {
                apply_ref_delta(conn, dup.org_id, ref_blob_id, ref_size, 1, 0)
                    .await
                    .map_err(workspace_failure)?;
            }

            achilles_audit::record(
                conn,
                &AuditEvent {
                    org_id: Some(dup.org_id),
                    actor: actor_of(&dup.actor)?,
                    request_id: dup.actor.request_id.clone(),
                    action: "workspace.file_version_created".to_owned(),
                    object_type: Some("asset".to_owned()),
                    object_id: Some(dup.new_asset_id),
                    outcome: Outcome::Succeeded,
                    metadata: json!({
                        "versionNumber": 1,
                        "blobId": blob_id,
                        "sizeBytes": size_bytes,
                    }),
                },
            )
            .await
            .map_err(|err| hook_error(err.to_string()))?;
            Ok(())
        })
    }
}
