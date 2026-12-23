//! Deletes the row of a blob that nothing references any more, with its permission tuples, and
//! schedules `blob.delete_object` in the same transaction to delete its S3 object after the
//! commit: this handler never touches the store, so a commit cut short by a dropped connection
//! cannot lose bytes a still-referenced blob needs. Scheduled as `blob.reclaim` by whoever
//! removes the last reference, with a grace period of [`BLOB_RECLAIM_GRACE_SECS`] from that
//! removal. Any foreign key that still points at the blob keeps it: the handler names no other
//! table. So every foreign key to `blobs` must stay `NO ACTION` or `RESTRICT` and not
//! deferrable; an `ON DELETE CASCADE` or `SET NULL` key would let this job delete or clear the
//! row that uses the blob instead of keeping the blob. There are two exceptions, both
//! `ON DELETE CASCADE` and neither a use of the blob: its upload reservation, and its row in
//! `blob_multipart_uploads`. A multipart blob that is not `ready` is left to its upload's own
//! clean-up. A row that only permits fetching the blob is not a use of it either: the quota guard
//! removes it through `drop_registrations`.

use std::sync::Arc;
use std::time::Duration;

use achilles_audit::{Actor, AuditContext, AuditError, AuditEvent, Outcome};
use achilles_db::BoxFuture;
use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, JobRegistryError, NewScheduledJob,
    ScheduledJobHandler, schedule_job, schedule_jobs,
};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PgTupleWriter, Relation, Subject, SubjectType, Tuple,
    TupleSubject,
};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::BlobError;
use crate::guards::{BlobQuotaGuard, NoQuota};
use crate::store::ObjectStore;

/// The scheduled job kind that deletes an unreferenced blob.
pub const BLOB_RECLAIM_JOB: &str = "blob.reclaim";
/// How long after the last removal the blob is deleted, in seconds (24 hours).
pub const BLOB_RECLAIM_GRACE_SECS: i64 = 86_400;
/// How long after its owner cancels a ready upload the blob is deleted, in seconds (1 hour).
/// Cancelled bytes no longer count toward the storage limit, so this bounds how many of them an
/// upload and cancel loop can keep in the store.
pub const CANCELLED_BLOB_RECLAIM_GRACE_SECS: i64 = 3_600;
/// A waiting job must still lie ahead when the cancel that relies on it commits. A job that comes
/// due while the cancel is open could run first, still see the reservation, defer for good and
/// leave the blob without a reclaim. The lead is far longer than a request transaction may take;
/// its only cost is a second job for a cancel repeated in the last minutes of the wait.
const WAITING_RECLAIM_MIN_LEAD_SECS: i32 = 600;

/// The whole run, including the database work.
const HANDLER_TIMEOUT: Duration = Duration::from_secs(10);
const FOREIGN_KEY_VIOLATION: &str = "23503";

/// Schedules `blob.reclaim` for `blob_id` at the database's `now()` plus
/// [`BLOB_RECLAIM_GRACE_SECS`], in the caller's transaction.
///
/// The job has no dedupe key on purpose. A keyed `schedule_job` waits on a pending row that a
/// runner holds, and the caller holds the room and media row locks that the runner's foreign key
/// check needs: that would deadlock. A plain insert never waits.
pub async fn schedule_blob_reclaim(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<(), sqlx::Error> {
    schedule_reclaim_after(conn, org_id, blob_id, BLOB_RECLAIM_GRACE_SECS).await
}

/// [`schedule_blob_reclaim`] for every blob of `blob_ids`, in that order. One insert for all of them.
pub async fn schedule_blob_reclaims(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_ids: &[Uuid],
) -> Result<(), sqlx::Error> {
    if blob_ids.is_empty() {
        return Ok(());
    }
    let run_at_ms = reclaim_run_at(conn, BLOB_RECLAIM_GRACE_SECS).await?;
    let jobs: Vec<NewScheduledJob> = blob_ids
        .iter()
        .map(|&blob_id| reclaim_job(org_id, blob_id, run_at_ms))
        .collect();
    schedule_jobs(conn, &jobs).await
}

/// [`schedule_blob_reclaim`] for a cancelled upload, after
/// [`CANCELLED_BLOB_RECLAIM_GRACE_SECS`].
pub(crate) async fn schedule_cancelled_blob_reclaim(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<(), sqlx::Error> {
    schedule_reclaim_after(conn, org_id, blob_id, CANCELLED_BLOB_RECLAIM_GRACE_SECS).await
}

async fn schedule_reclaim_after(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
    grace_secs: i64,
) -> Result<(), sqlx::Error> {
    let run_at_ms = reclaim_run_at(conn, grace_secs).await?;
    schedule_job(conn, &reclaim_job(org_id, blob_id, run_at_ms)).await?;
    Ok(())
}

/// The database's `now()` plus `grace_secs`, in milliseconds.
async fn reclaim_run_at(conn: &mut PgConnection, grace_secs: i64) -> Result<i64, sqlx::Error> {
    let now_ms: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(conn)
        .await?;
    Ok(now_ms.saturating_add(grace_secs.saturating_mul(1000)))
}

fn reclaim_job(org_id: Uuid, blob_id: Uuid, run_at_ms: i64) -> NewScheduledJob {
    NewScheduledJob {
        id: Uuid::now_v7(),
        org_id,
        kind: BLOB_RECLAIM_JOB.to_owned(),
        run_at_ms,
        payload: json!({ "blobId": blob_id }),
        dedupe_key: None,
    }
}

/// Whether a `pending` reclaim for this blob already waits, from any scheduler (an earlier
/// cancel, the prune, a last-reference removal), and is due late enough that no runner can hold
/// it ([`WAITING_RECLAIM_MIN_LEAD_SECS`]). A plain read: it takes no lock and never waits
/// on a row a runner holds, which would deadlock against the caller's locks (see
/// [`schedule_blob_reclaim`]). Served by `idx_scheduled_jobs_org_id_pending_run_at` on
/// `(org_id, run_at, id) WHERE status = 'pending'`; `kind` and the payload filter within the
/// org's pending rows.
pub(crate) async fn blob_reclaim_waiting(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM scheduled_jobs \
             WHERE org_id = $1 AND kind = $2 AND status = 'pending' \
               AND payload->>'blobId' = $3 \
               AND run_at > clock_timestamp() + make_interval(secs => $4) \
         )",
    )
    .bind(org_id)
    .bind(BLOB_RECLAIM_JOB)
    .bind(blob_id.to_string())
    .bind(f64::from(WAITING_RECLAIM_MIN_LEAD_SECS))
    .fetch_one(&mut *conn)
    .await
}

/// Whether a later pending job for the same blob owns the grace period: a blob removed from two
/// places waits 24 hours after the last removal.
async fn superseded_by_later_job(
    conn: &mut PgConnection,
    job_id: Uuid,
    blob_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM scheduled_jobs me \
             JOIN scheduled_jobs other ON other.org_id = me.org_id \
             WHERE me.id = $1 \
               AND other.kind = $2 AND other.status = 'pending' \
               AND other.id <> me.id \
               AND other.payload->>'blobId' = $3 \
               AND other.run_at > me.run_at)",
    )
    .bind(job_id)
    .bind(BLOB_RECLAIM_JOB)
    .bind(blob_id.to_string())
    .fetch_one(&mut *conn)
    .await
}

/// Registers [`BlobReclaimHandler`] and [`crate::BlobDeleteObjectHandler`] on `registry`, the
/// latter deleting objects from `store`, with no quota guard. A real [`BlobQuotaGuard`] must be
/// registered with [`register_job_handlers_with_quota_guard`] instead.
pub fn register_job_handlers(
    registry: JobRegistry,
    store: Arc<dyn ObjectStore>,
) -> Result<JobRegistry, JobRegistryError> {
    register_job_handlers_with_quota_guard(registry, store, Arc::new(NoQuota))
}

/// Registers [`BlobReclaimHandler`] with `guard`, so each reclaim releases the blob's
/// reservation through it, and [`crate::BlobDeleteObjectHandler`] deleting objects from
/// `store`. A real quota guard must be registered here too, or a reclaimed blob keeps its
/// reservation.
pub fn register_job_handlers_with_quota_guard(
    registry: JobRegistry,
    store: Arc<dyn ObjectStore>,
    guard: Arc<dyn BlobQuotaGuard>,
) -> Result<JobRegistry, JobRegistryError> {
    registry
        .register(Arc::new(BlobReclaimHandler::new().with_quota_guard(guard)))?
        .register(Arc::new(
            crate::delete_object::BlobDeleteObjectHandler::new(store),
        ))
}

/// Runs one `blob.reclaim` job inside its claiming transaction. It holds no object store: the
/// S3 delete runs as a separate `blob.delete_object` job scheduled in this transaction, so it
/// can only happen after the commit.
pub struct BlobReclaimHandler {
    quota_guard: Arc<dyn BlobQuotaGuard>,
}

impl Default for BlobReclaimHandler {
    fn default() -> Self {
        Self::new()
    }
}

impl BlobReclaimHandler {
    #[must_use]
    pub fn new() -> Self {
        Self {
            quota_guard: Arc::new(NoQuota),
        }
    }

    /// Sets the [`BlobQuotaGuard`] whose reservation is released before the blob row is deleted.
    #[must_use]
    pub fn with_quota_guard(mut self, guard: Arc<dyn BlobQuotaGuard>) -> Self {
        self.quota_guard = guard;
        self
    }
}

impl ScheduledJobHandler for BlobReclaimHandler {
    fn kind(&self) -> &'static str {
        BLOB_RECLAIM_JOB
    }

    fn timeout(&self) -> Duration {
        HANDLER_TIMEOUT
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        ctx: &'a JobContext,
    ) -> BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            let blob_id = blob_id_from_payload(&job.payload).ok_or_else(|| {
                JobError::Permanent("blob.reclaim payload must be {\"blobId\": <uuid>}".to_owned())
            })?;
            let org_id = job.org_id;

            let superseded = superseded_by_later_job(&mut *conn, job.id, blob_id)
                .await
                .map_err(retry)?;
            if superseded {
                return Ok(());
            }

            // A blob that still has an upload reservation is left alone here: releasing it would
            // lock the org row for the rest of this run. This is safe
            // because prune_expired (run by every 409 retry and by the daily reconciliation)
            // deletes the expired reservation and schedules a fresh blob.reclaim for an
            // unattached blob, so the blob is reclaimed then without this job holding the lock.
            let reserved = self
                .quota_guard
                .has_reservation(&mut *conn, org_id, blob_id)
                .await
                .map_err(quota_error)?;
            if reserved {
                tracing::info!(
                    %org_id,
                    %blob_id,
                    "blob.reclaim deferred: blob still has an upload reservation"
                );
                return Ok(());
            }

            // The savepoint opens before the row lock and the quota release, so a foreign key
            // that still references the blob rolls the release back together with the delete
            // attempt: a kept blob keeps its reservation.
            sqlx::raw_sql("SAVEPOINT blob_reclaim_delete")
                .execute(&mut *conn)
                .await
                .map_err(retry)?;

            // Locks the row before the delete, so an attach that holds the row's share lock
            // finishes first and the foreign key check below sees its new reference.
            let row: Option<(Option<String>, bool)> = match sqlx::query_as(
                "SELECT storage_key, upload_kind = 'multipart' AND status <> 'ready' \
                 FROM blobs WHERE org_id = $1 AND id = $2 FOR UPDATE",
            )
            .bind(org_id)
            .bind(blob_id)
            .fetch_optional(&mut *conn)
            .await
            {
                Ok(row) => row,
                Err(err) => {
                    let _ = rollback_blob_reclaim_savepoint(&mut *conn).await;
                    return Err(retry(err));
                }
            };
            let Some((storage_key, false)) = row else {
                rollback_blob_reclaim_savepoint(&mut *conn)
                    .await
                    .map_err(retry)?;
                return Ok(());
            };

            // Read again under the row lock: a reservation may have committed since the read
            // above, and deleting the row would cascade to it and leave `reserved_bytes` high.
            // None can appear from here, because its foreign key needs this row. So the release
            // below finds nothing and never waits for the org row while the blob row is held.
            match self
                .quota_guard
                .has_reservation(&mut *conn, org_id, blob_id)
                .await
            {
                Ok(false) => {}
                Ok(true) => {
                    rollback_blob_reclaim_savepoint(&mut *conn)
                        .await
                        .map_err(retry)?;
                    return Ok(());
                }
                Err(err) => {
                    let _ = rollback_blob_reclaim_savepoint(&mut *conn).await;
                    return Err(quota_error(err));
                }
            }
            if let Err(err) = self.quota_guard.release(&mut *conn, org_id, blob_id).await {
                let _ = rollback_blob_reclaim_savepoint(&mut *conn).await;
                return Err(quota_error(err));
            }

            // Read the tuples first: the writer deletes only named tuples. Guests upload too, so
            // the uploader's user tuples alone would miss some.
            let tuples = match load_blob_tuples(&mut *conn, org_id, blob_id).await {
                Ok(tuples) => tuples,
                Err(err) => {
                    let _ = rollback_blob_reclaim_savepoint(&mut *conn).await;
                    return Err(match err {
                        BlobTuplesError::Db(db_err) => retry(db_err),
                        BlobTuplesError::Permanent(msg) => JobError::Permanent(msg),
                    });
                }
            };

            if let Err(err) = self
                .quota_guard
                .drop_registrations(&mut *conn, org_id, blob_id)
                .await
            {
                let _ = rollback_blob_reclaim_savepoint(&mut *conn).await;
                return Err(quota_error(err));
            }

            match delete_row_unless_referenced(&mut *conn, org_id, blob_id).await {
                Ok(true) => {
                    // Again after the delete: the foreign key check let it through only once the
                    // transaction that removed the last reference had committed, and that one
                    // carries its own job. The check above may have run before that commit.
                    let superseded =
                        match superseded_by_later_job(&mut *conn, job.id, blob_id).await {
                            Ok(superseded) => superseded,
                            Err(err) => {
                                let _ = rollback_blob_reclaim_savepoint(&mut *conn).await;
                                return Err(retry(err));
                            }
                        };
                    if superseded {
                        rollback_blob_reclaim_savepoint(&mut *conn)
                            .await
                            .map_err(retry)?;
                        return Ok(());
                    }
                    sqlx::raw_sql("RELEASE SAVEPOINT blob_reclaim_delete")
                        .execute(&mut *conn)
                        .await
                        .map_err(retry)?;
                }
                Ok(false) => {
                    // Still referenced: rolling back to the outer savepoint undoes the release and
                    // brings the registrations back.
                    rollback_blob_reclaim_savepoint(&mut *conn)
                        .await
                        .map_err(retry)?;
                    return Ok(());
                }
                Err(err) => {
                    let _ = rollback_blob_reclaim_savepoint(&mut *conn).await;
                    return Err(retry(err));
                }
            }

            if !tuples.is_empty() {
                let org = OrgId::new(org_id)
                    .map_err(|err| JobError::Permanent(format!("invalid org: {err}")))?;
                let ctx = AuditContext {
                    actor: Actor::system(),
                    request_id: None,
                };
                PgTupleWriter::delete(&mut *conn, org, &ctx, &tuples)
                    .await
                    .map_err(|err| JobError::Retry(err.to_string()))?;
            }

            achilles_audit::record(
                &mut *conn,
                &AuditEvent {
                    org_id: Some(org_id),
                    actor: Actor::system(),
                    request_id: None,
                    action: "blob.deleted".to_owned(),
                    object_type: Some("blob".to_owned()),
                    object_id: Some(blob_id),
                    outcome: Outcome::Succeeded,
                    metadata: json!({ "reason": "unreferenced" }),
                },
            )
            .await
            .map_err(audit_error)?;

            // Last, in this transaction: the object is deleted by `blob.delete_object` only
            // after this commit, so a lost commit cannot lose the bytes. A pending blob has no
            // `storage_key`, but its bytes may sit under the staging key from its upload PUT.
            let key = storage_key.unwrap_or_else(|| crate::staging_key(org_id, blob_id));
            crate::delete_object::schedule_blob_object_delete(&mut *conn, org_id, &key, ctx.now_ms)
                .await
                .map_err(retry)?;
            Ok(())
        })
    }
}

/// Deletes the blob row inside a savepoint. Returns `false` when a foreign key still names the
/// blob, after rolling the savepoint back.
pub(crate) async fn delete_row_unless_referenced(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::raw_sql("SAVEPOINT blob_reclaim_delete")
        .execute(&mut *conn)
        .await?;
    let deleted = sqlx::query("DELETE FROM blobs WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(blob_id)
        .execute(&mut *conn)
        .await;
    match deleted {
        Ok(_) => {
            sqlx::raw_sql("RELEASE SAVEPOINT blob_reclaim_delete")
                .execute(&mut *conn)
                .await?;
            Ok(true)
        }
        Err(err) if is_foreign_key_violation(&err) => {
            sqlx::raw_sql("ROLLBACK TO SAVEPOINT blob_reclaim_delete")
                .execute(&mut *conn)
                .await?;
            sqlx::raw_sql("RELEASE SAVEPOINT blob_reclaim_delete")
                .execute(&mut *conn)
                .await?;
            Ok(false)
        }
        Err(err) => Err(err),
    }
}

/// Whether any foreign key still references the blob, checked exactly as the reclaim delete
/// checks it: a trial delete inside a savepoint, always rolled back, so the row itself never
/// changes. The caller holds the blob row lock or the org storage row, so no new reference can
/// land during the probe: every attach path takes a conflicting lock on one of them first. Any
/// current or future `ON DELETE NO ACTION`/`RESTRICT` key to `blobs` counts, which is the whole
/// list `blob.reclaim` would be kept by.
pub async fn blob_still_referenced(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::raw_sql("SAVEPOINT blob_cancel_probe")
        .execute(&mut *conn)
        .await?;
    let deleted = sqlx::query("DELETE FROM blobs WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(blob_id)
        .execute(&mut *conn)
        .await;
    let rollback = async {
        sqlx::raw_sql("ROLLBACK TO SAVEPOINT blob_cancel_probe")
            .execute(&mut *conn)
            .await?;
        sqlx::raw_sql("RELEASE SAVEPOINT blob_cancel_probe")
            .execute(&mut *conn)
            .await
    };
    let referenced = match deleted {
        Ok(_) => false,
        Err(err) if is_foreign_key_violation(&err) => true,
        Err(err) => {
            // Best effort: the first error is the one to report.
            let _ = rollback.await;
            return Err(err);
        }
    };
    rollback.await?;
    Ok(referenced)
}

enum BlobTuplesError {
    Db(sqlx::Error),
    Permanent(String),
}

/// Every permission tuple whose object is the blob, read before the blob row goes.
pub(crate) async fn blob_tuples(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<Vec<Tuple>, BlobError> {
    load_blob_tuples(conn, org_id, blob_id)
        .await
        .map_err(|err| match err {
            BlobTuplesError::Db(db_err) => BlobError::from(db_err),
            BlobTuplesError::Permanent(msg) => BlobError::Internal(msg),
        })
}

async fn load_blob_tuples(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<Vec<Tuple>, BlobTuplesError> {
    let object = ObjectRef::new(
        ObjectType::new("blob").map_err(|err| BlobTuplesError::Permanent(err.to_string()))?,
        blob_id,
    )
    .map_err(|err| BlobTuplesError::Permanent(err.to_string()))?;
    let rows: Vec<(String, String, Uuid, Option<String>)> = sqlx::query_as(
        "SELECT relation, subject_type, subject_id, subject_relation FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'blob' AND object_id = $2",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(BlobTuplesError::Db)?;

    rows.into_iter()
        .map(|(relation, subject_type, subject_id, subject_relation)| {
            if subject_relation.is_some() {
                return Err(BlobTuplesError::Permanent(
                    "a blob has a userset tuple, which this job does not expect".to_owned(),
                ));
            }
            let kind = SubjectType::parse(&subject_type).ok_or_else(|| {
                BlobTuplesError::Permanent("a blob tuple has an unknown subject type".to_owned())
            })?;
            let subject = Subject::new(kind, subject_id)
                .map_err(|err| BlobTuplesError::Permanent(err.to_string()))?;
            Ok(Tuple {
                object: object.clone(),
                relation: Relation::new(&relation)
                    .map_err(|err| BlobTuplesError::Permanent(err.to_string()))?,
                subject: TupleSubject::Subject(subject),
            })
        })
        .collect()
}

fn blob_id_from_payload(payload: &Value) -> Option<Uuid> {
    let object = payload.as_object()?;
    if object.len() != 1 {
        return None;
    }
    Uuid::parse_str(object.get("blobId")?.as_str()?).ok()
}

fn is_foreign_key_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == FOREIGN_KEY_VIOLATION)
}

/// Rolls back to (and releases) the reclaim savepoint, undoing everything since it opened.
async fn rollback_blob_reclaim_savepoint(conn: &mut PgConnection) -> Result<(), sqlx::Error> {
    sqlx::raw_sql("ROLLBACK TO SAVEPOINT blob_reclaim_delete")
        .execute(&mut *conn)
        .await?;
    sqlx::raw_sql("RELEASE SAVEPOINT blob_reclaim_delete")
        .execute(&mut *conn)
        .await?;
    Ok(())
}

fn quota_error(err: BlobError) -> JobError {
    match err {
        BlobError::Invalid(_) => JobError::Permanent(err.to_string()),
        other => JobError::Retry(other.to_string()),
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
