//! Post-commit deletion of a reclaimed blob's S3 object.
//!
//! `blob.reclaim` deletes the `blobs` row and schedules this job in the same transaction, so the
//! object is deleted only after that commit. No two `blobs` rows share a storage key and no key is
//! ever reused after its row is deleted, so this job never needs to re-check `blobs`, and repeating
//! it is idempotent. Recovery opts in because a delete that keeps failing must not leak the object
//! forever.

use std::sync::Arc;
use std::time::Duration;

use achilles_db::BoxFuture;
use achilles_db::jobs::{
    DueJob, JobContext, JobError, NewScheduledJob, RecoveryPolicy, ScheduledJobHandler,
    schedule_job,
};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::store::ObjectStore;

/// The scheduled job kind that deletes a reclaimed blob's object.
pub const BLOB_DELETE_OBJECT_JOB: &str = "blob.delete_object";
/// How long after creation a failed `blob.delete_object` may still be recovered.
pub const BLOB_DELETE_OBJECT_RECOVERY_MAX_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

const HANDLER_TIMEOUT: Duration = Duration::from_secs(10);
const OBJECT_DELETE_TIMEOUT: Duration = Duration::from_secs(5);

/// Schedules `blob.delete_object` for `storage_key` at `run_at_ms`, in the caller's transaction.
/// No dedupe key: a keyed insert could wait on a row a runner holds.
pub(crate) async fn schedule_blob_object_delete(
    conn: &mut PgConnection,
    org_id: Uuid,
    storage_key: &str,
    run_at_ms: i64,
) -> Result<(), sqlx::Error> {
    schedule_job(
        conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id,
            kind: BLOB_DELETE_OBJECT_JOB.to_owned(),
            run_at_ms,
            payload: json!({ "storageKey": storage_key }),
            dedupe_key: None,
        },
    )
    .await?;
    Ok(())
}

/// Deletes one S3 object named by a `blob.delete_object` payload.
pub struct BlobDeleteObjectHandler {
    store: Arc<dyn ObjectStore>,
}

impl BlobDeleteObjectHandler {
    #[must_use]
    pub fn new(store: Arc<dyn ObjectStore>) -> Self {
        Self { store }
    }
}

impl ScheduledJobHandler for BlobDeleteObjectHandler {
    fn kind(&self) -> &'static str {
        BLOB_DELETE_OBJECT_JOB
    }

    fn timeout(&self) -> Duration {
        HANDLER_TIMEOUT
    }

    fn recovery(&self) -> Option<RecoveryPolicy> {
        Some(RecoveryPolicy {
            max_age: BLOB_DELETE_OBJECT_RECOVERY_MAX_AGE,
        })
    }

    fn run<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        job: &'a DueJob,
        _ctx: &'a JobContext,
    ) -> BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            let key = storage_key_from_payload(&job.payload).ok_or_else(|| {
                JobError::Permanent(
                    "blob.delete_object payload must be {\"storageKey\": <non-empty string>}"
                        .to_owned(),
                )
            })?;
            match tokio::time::timeout(OBJECT_DELETE_TIMEOUT, self.store.delete(&key)).await {
                Ok(Ok(())) => Ok(()),
                Ok(Err(err)) => Err(JobError::Retry(format!(
                    "deleting the object failed: {err}"
                ))),
                Err(_elapsed) => Err(JobError::Retry("deleting the object timed out".to_owned())),
            }
        })
    }
}

fn storage_key_from_payload(payload: &Value) -> Option<String> {
    let object = payload.as_object()?;
    if object.len() != 1 {
        return None;
    }
    let key = object.get("storageKey")?.as_str()?;
    if key.is_empty() {
        return None;
    }
    Some(key.to_owned())
}

#[cfg(test)]
mod tests {
    use super::storage_key_from_payload;
    use serde_json::json;

    #[test]
    fn valid_key_is_accepted() {
        assert_eq!(
            storage_key_from_payload(&json!({ "storageKey": "blobs/o/b/a" })).as_deref(),
            Some("blobs/o/b/a")
        );
    }

    #[test]
    fn missing_key_is_rejected() {
        assert_eq!(storage_key_from_payload(&json!({})), None);
        assert_eq!(storage_key_from_payload(&json!({ "key": "x" })), None);
        assert_eq!(storage_key_from_payload(&json!("blobs/o/b/a")), None);
    }

    #[test]
    fn empty_key_is_rejected() {
        assert_eq!(storage_key_from_payload(&json!({ "storageKey": "" })), None);
    }

    #[test]
    fn extra_field_is_rejected() {
        assert_eq!(
            storage_key_from_payload(&json!({ "storageKey": "x", "extra": 1 })),
            None
        );
    }

    #[test]
    fn non_string_key_is_rejected() {
        assert_eq!(storage_key_from_payload(&json!({ "storageKey": 42 })), None);
        assert_eq!(
            storage_key_from_payload(&json!({ "storageKey": null })),
            None
        );
    }
}
