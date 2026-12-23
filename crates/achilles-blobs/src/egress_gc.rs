//! Daily garbage collection for unreferenced `egress/` `blobs` rows and orphan `egress/` S3
//! objects older than [`EGRESS_GC_MIN_AGE`].

use std::collections::HashSet;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use achilles_audit::{Actor, AuditContext, AuditEvent, Outcome};
use achilles_perm::{OrgId, PgTupleWriter};
use serde_json::json;
use sqlx::{Connection, PgConnection, PgPool};
use uuid::Uuid;

use crate::error::BlobError;
use crate::reclaim::{blob_tuples, delete_row_unless_referenced};
use crate::service::egress_key_lock_name;
use crate::store::{BoxFuture, ObjectStore, StoreError};

/// S3 key prefix swept by [`run_egress_gc_once`]. Keys outside this prefix are never touched.
pub const EGRESS_PREFIX: &str = "egress/";

/// Minimum age before an unreferenced `egress/` row or orphan S3 object can be deleted (24 hours).
pub const EGRESS_GC_MIN_AGE: Duration = Duration::from_secs(86_400);

/// Default interval between periodic `egress/` GC passes (24 hours).
pub const EGRESS_GC_INTERVAL: Duration = Duration::from_secs(86_400);

const EGRESS_GC_LOCK_NAME: &str = "achilles_egress_gc";

/// How long taking or releasing the pass's advisory lock may take: five seconds, like the
/// request transaction's `lock_timeout` and the storage reconcile pass's release limit. A
/// stalled lock session must not hold the sweep hostage; when the limit ends, dropping the
/// lock connection closes its socket. PostgreSQL frees the lock once it sees the close, which
/// on a half-open connection waits for TCP keepalive.
const EGRESS_GC_UNLOCK_TIMEOUT: Duration = Duration::from_secs(5);

/// Reports which `egress/` keys a recording still owns. A recording owns its key in every state
/// except a `failed` row that ended more than 24 hours ago.
pub trait ActiveEgressKeys: Send + Sync {
    /// Returns the subset of `keys` that a recording still owns, read on `conn`.
    fn active_keys<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        keys: &'a [String],
    ) -> BoxFuture<'a, Result<HashSet<String>, sqlx::Error>>;
}

/// [`ActiveEgressKeys`] implementation that reports no active egress keys.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoActiveEgressKeys;

impl ActiveEgressKeys for NoActiveEgressKeys {
    fn active_keys<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _keys: &'a [String],
    ) -> BoxFuture<'a, Result<HashSet<String>, sqlx::Error>> {
        Box::pin(async { Ok(HashSet::new()) })
    }
}

/// Dependencies required to run an `egress/` garbage-collection pass.
#[derive(Clone)]
pub struct EgressGcDeps {
    pub pool: PgPool,
    pub store: Arc<dyn ObjectStore>,
    pub active_keys: Arc<dyn ActiveEgressKeys>,
}

impl fmt::Debug for EgressGcDeps {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EgressGcDeps").finish_non_exhaustive()
    }
}

/// Tunable bounds for an `egress/` garbage-collection pass.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EgressGcConfig {
    pub min_age: Duration,
    pub list_timeout: Duration,
    pub delete_timeout: Duration,
    pub blob_batch_limit: i64,
}

impl EgressGcConfig {
    /// Production defaults: 24 h min age, 30 s per LIST page, 5 s per S3 delete, 500-row batches.
    pub const DEFAULT: Self = Self {
        min_age: EGRESS_GC_MIN_AGE,
        list_timeout: Duration::from_secs(30),
        delete_timeout: Duration::from_secs(5),
        blob_batch_limit: 500,
    };
}

impl Default for EgressGcConfig {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// Summary counts produced by one [`run_egress_gc_once`] pass.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct EgressGcReport {
    pub skipped_locked: bool,
    pub blobs_deleted: usize,
    pub blobs_kept_referenced: usize,
    pub objects_scanned: usize,
    pub objects_deleted: usize,
    pub pages_scanned: usize,
}

/// Runs one `egress/` GC pass with [`EgressGcConfig::DEFAULT`].
pub async fn run_egress_gc_once(deps: &EgressGcDeps) -> Result<EgressGcReport, BlobError> {
    run_egress_gc_once_with_config(deps, EgressGcConfig::DEFAULT).await
}

/// Runs one `egress/` GC pass using `config` under a global PostgreSQL session advisory lock.
pub async fn run_egress_gc_once_with_config(
    deps: &EgressGcDeps,
    config: EgressGcConfig,
) -> Result<EgressGcReport, BlobError> {
    let min_age_ms = i64::try_from(config.min_age.as_millis())
        .map_err(|_| BlobError::Internal("egress gc min_age overflow".to_owned()))?;
    if config.blob_batch_limit <= 0 {
        return Err(BlobError::Internal(
            "egress gc blob_batch_limit must be positive".to_owned(),
        ));
    }

    // Detach the lock session from the pool so cancelling or dropping this future closes the TCP
    // connection immediately instead of returning a locked session to the pool.
    let mut lock_conn = deps.pool.acquire().await?.detach();
    // Bound the try-lock too: it never waits server-side, but a stalled session hangs the reply
    // forever, and this detached connection carries no statement timeout.
    let acquired: bool = match tokio::time::timeout(
        EGRESS_GC_UNLOCK_TIMEOUT,
        sqlx::query_scalar("SELECT pg_try_advisory_lock(hashtextextended($1, 0))")
            .bind(EGRESS_GC_LOCK_NAME)
            .fetch_one(&mut lock_conn),
    )
    .await
    {
        Ok(acquired) => acquired?,
        Err(_elapsed) => {
            // BlobError::Timeout reads as an object-store timeout in the caller's log line, so
            // name the database lock here, where the cause is known.
            tracing::warn!(
                timeout_secs = EGRESS_GC_UNLOCK_TIMEOUT.as_secs(),
                "timed out taking the egress gc database lock"
            );
            return Err(BlobError::Timeout);
        }
    };

    if !acquired {
        // Bound the close as on the release path below: a stalled session stalls it the same
        // way, and here there is no lock to free, so dropping the connection is enough.
        match tokio::time::timeout(EGRESS_GC_UNLOCK_TIMEOUT, lock_conn.close()).await {
            Ok(_) => {}
            Err(_elapsed) => {
                tracing::warn!(
                    timeout_secs = EGRESS_GC_UNLOCK_TIMEOUT.as_secs(),
                    "egress gc advisory lock close timed out"
                );
            }
        }
        return Ok(EgressGcReport {
            skipped_locked: true,
            ..Default::default()
        });
    }

    let result = run_locked_gc(deps, config, min_age_ms).await;

    // Bound the release, unlock and close together. When the limit ends, the future is dropped,
    // which drops `lock_conn` and closes its socket. PostgreSQL frees the advisory lock once it
    // sees the close, which on a half-open connection waits for TCP keepalive.
    match tokio::time::timeout(EGRESS_GC_UNLOCK_TIMEOUT, async {
        sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
            .bind(EGRESS_GC_LOCK_NAME)
            .execute(&mut lock_conn)
            .await?;
        lock_conn.close().await
    })
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            tracing::warn!(error = %err, "failed to release egress gc advisory lock");
        }
        Err(_elapsed) => {
            tracing::warn!(
                timeout_secs = EGRESS_GC_UNLOCK_TIMEOUT.as_secs(),
                "egress gc advisory lock release timed out"
            );
        }
    }

    result
}

/// Runs [`run_egress_gc_once`] on a timer (`interval`) until `shutdown` signals `true` or closes.
pub async fn run_egress_gc_loop(
    deps: EgressGcDeps,
    interval: Duration,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) {
    loop {
        // Racing the shutdown against the pass lets a mid-pass signal cancel it: cancelling drops
        // the pass's detached lock connection, closing its TCP session, so PostgreSQL releases the
        // global advisory lock immediately instead of waiting for the whole pass.
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            res = run_egress_gc_once(&deps) => {
                if let Err(err) = res {
                    tracing::warn!(error = %err, "egress gc pass failed");
                }
            }
        }
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            () = tokio::time::sleep(interval) => {}
        }
    }
}

/// Resolves when `shutdown` flips to `true` or its sender is dropped.
async fn wait_for_shutdown(shutdown: &mut tokio::sync::watch::Receiver<bool>) {
    loop {
        if *shutdown.borrow() {
            return;
        }
        if shutdown.changed().await.is_err() {
            return;
        }
    }
}

async fn run_locked_gc(
    deps: &EgressGcDeps,
    config: EgressGcConfig,
    min_age_ms: i64,
) -> Result<EgressGcReport, BlobError> {
    let mut report = EgressGcReport::default();
    sweep_unreferenced_blobs(deps, config, min_age_ms, &mut report).await?;
    sweep_orphan_objects(deps, config, min_age_ms, &mut report).await?;
    Ok(report)
}

async fn sweep_unreferenced_blobs(
    deps: &EgressGcDeps,
    config: EgressGcConfig,
    min_age_ms: i64,
    report: &mut EgressGcReport,
) -> Result<(), BlobError> {
    let mut last_id = Uuid::nil();

    loop {
        let candidates: Vec<(Uuid, Uuid, Option<String>)> = sqlx::query_as(
            "SELECT id, org_id, storage_key \
             FROM blobs \
             WHERE storage_key IS NOT NULL \
               AND starts_with(storage_key, 'egress/') \
               AND created_at < now() - ($1 * interval '1 millisecond') \
               AND id > $2 \
             ORDER BY id ASC \
             LIMIT $3",
        )
        .bind(min_age_ms)
        .bind(last_id)
        .bind(config.blob_batch_limit)
        .fetch_all(&deps.pool)
        .await?;

        if candidates.is_empty() {
            break;
        }
        let batch_len = candidates.len();

        for (blob_id, org_id, storage_key) in candidates {
            last_id = blob_id;
            let Some(storage_key) = storage_key else {
                continue;
            };
            if !storage_key.starts_with(EGRESS_PREFIX) {
                continue;
            }

            let mut tx = achilles_db::begin_request(&deps.pool).await?;
            let locked_row: Option<Option<String>> = sqlx::query_scalar(
                "SELECT storage_key \
                 FROM blobs \
                 WHERE org_id = $1 \
                   AND id = $2 \
                   AND storage_key IS NOT NULL \
                   AND starts_with(storage_key, 'egress/') \
                   AND created_at < now() - ($3 * interval '1 millisecond') \
                 FOR UPDATE SKIP LOCKED",
            )
            .bind(org_id)
            .bind(blob_id)
            .bind(min_age_ms)
            .fetch_optional(&mut *tx)
            .await?;

            let Some(Some(locked_key)) = locked_row else {
                tx.commit().await?;
                continue;
            };
            if !locked_key.starts_with(EGRESS_PREFIX) {
                tx.commit().await?;
                continue;
            }

            let active = deps
                .active_keys
                .active_keys(&mut tx, std::slice::from_ref(&locked_key))
                .await?;
            if active.contains(&locked_key) {
                report.blobs_kept_referenced += 1;
                tx.commit().await?;
                continue;
            }

            let tuples = blob_tuples(&mut tx, org_id, blob_id).await?;
            if !delete_row_unless_referenced(&mut tx, org_id, blob_id).await? {
                report.blobs_kept_referenced += 1;
                tx.commit().await?;
                continue;
            }

            if !tuples.is_empty() {
                let org = OrgId::new(org_id)?;
                let ctx = AuditContext {
                    actor: Actor::system(),
                    request_id: None,
                };
                PgTupleWriter::delete(&mut tx, org, &ctx, &tuples).await?;
            }

            achilles_audit::record(
                &mut tx,
                &AuditEvent {
                    org_id: Some(org_id),
                    actor: Actor::system(),
                    request_id: None,
                    action: "blob.deleted".to_owned(),
                    object_type: Some("blob".to_owned()),
                    object_id: Some(blob_id),
                    outcome: Outcome::Succeeded,
                    metadata: json!({ "reason": "egress_gc" }),
                },
            )
            .await?;

            tx.commit().await?;
            report.blobs_deleted += 1;
        }

        if i64::try_from(batch_len).ok() < Some(config.blob_batch_limit) {
            break;
        }
    }

    Ok(())
}

async fn sweep_orphan_objects(
    deps: &EgressGcDeps,
    config: EgressGcConfig,
    min_age_ms: i64,
    report: &mut EgressGcReport,
) -> Result<(), BlobError> {
    let mut continuation_token: Option<String> = None;
    // A store that cycles its continuation token (A -> B -> A) must fail the pass instead of
    // paging forever while holding the global advisory lock.
    let mut seen_tokens: HashSet<String> = HashSet::new();

    loop {
        let page = match tokio::time::timeout(
            config.list_timeout,
            deps.store
                .list_prefix(EGRESS_PREFIX, continuation_token.as_deref()),
        )
        .await
        {
            Ok(Ok(page)) => page,
            Ok(Err(StoreError::Timeout)) | Err(_) => return Err(BlobError::Timeout),
            Ok(Err(StoreError::Missing)) => {
                return Err(BlobError::Upstream(
                    "list_prefix returned missing".to_owned(),
                ));
            }
            Ok(Err(StoreError::Upstream(cause))) => return Err(BlobError::Upstream(cause)),
            Ok(Err(err @ (StoreError::NoSuchUpload | StoreError::InvalidParts))) => {
                return Err(BlobError::Upstream(err.to_string()));
            }
        };

        if let Some(next) = page.next_continuation_token.as_deref()
            && (next.is_empty() || !seen_tokens.insert(next.to_owned()))
        {
            return Err(BlobError::Upstream(
                "list_prefix repeated continuation token".to_owned(),
            ));
        }

        report.pages_scanned += 1;
        report.objects_scanned += page.objects.len();

        if !page.objects.is_empty() {
            let cutoff_ms: i64 = sqlx::query_scalar(
                "SELECT trunc(extract(epoch FROM (now() - ($1 * interval '1 millisecond'))) * 1000)::bigint",
            )
            .bind(min_age_ms)
            .fetch_one(&deps.pool)
            .await?;

            let candidate_keys: Vec<String> = page
                .objects
                .into_iter()
                .filter(|obj| {
                    obj.key.starts_with(EGRESS_PREFIX) && obj.last_modified_ms < cutoff_ms
                })
                .map(|obj| obj.key)
                .collect();

            if !candidate_keys.is_empty() {
                let mut conn = deps.pool.acquire().await?;
                let existing_blobs: Vec<Option<String>> =
                    sqlx::query_scalar("SELECT storage_key FROM blobs WHERE storage_key = ANY($1)")
                        .bind(&candidate_keys)
                        .fetch_all(&mut *conn)
                        .await?;
                let existing_set: HashSet<String> = existing_blobs.into_iter().flatten().collect();
                let active_set = deps
                    .active_keys
                    .active_keys(&mut conn, &candidate_keys)
                    .await?;
                drop(conn);

                for key in candidate_keys {
                    if existing_set.contains(&key) || active_set.contains(&key) {
                        continue;
                    }
                    delete_orphan_object_locked(deps, config.delete_timeout, &key, report).await?;
                }
            }
        }

        match page.next_continuation_token {
            Some(next) => continuation_token = Some(next),
            None => break,
        }
    }

    Ok(())
}

async fn delete_orphan_object_locked(
    deps: &EgressGcDeps,
    delete_timeout: Duration,
    key: &str,
    report: &mut EgressGcReport,
) -> Result<(), BlobError> {
    // Defense in depth: never delete anything outside `egress/`.
    if !key.starts_with(EGRESS_PREFIX) {
        return Ok(());
    }

    let mut tx = achilles_db::begin_request(&deps.pool).await?;
    let lock_name = egress_key_lock_name(key);
    // A plain pg_advisory_xact_lock waits under begin_request's 5 s lock_timeout, so one held
    // registration would abort the whole pass and skip every other key until the next day. A
    // false try-lock means that key is being registered right now: skip only it and keep sweeping.
    let locked: bool =
        sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(lock_name)
            .fetch_one(&mut *tx)
            .await?;
    if !locked {
        tx.commit().await?;
        return Ok(());
    }

    let exists_in_blobs: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM blobs WHERE storage_key = $1)")
            .bind(key)
            .fetch_one(&mut *tx)
            .await?;
    if exists_in_blobs {
        tx.commit().await?;
        return Ok(());
    }

    let active_now = deps
        .active_keys
        .active_keys(&mut tx, &[key.to_owned()])
        .await?;
    if active_now.contains(key) {
        tx.commit().await?;
        return Ok(());
    }

    match tokio::time::timeout(delete_timeout, deps.store.delete(key)).await {
        Ok(Ok(())) | Ok(Err(StoreError::Missing)) => {
            report.objects_deleted += 1;
        }
        Ok(Err(err)) => {
            tracing::warn!(key = %key, error = %err, "egress gc S3 delete failed");
        }
        Err(_elapsed) => {
            tracing::warn!(key = %key, "egress gc S3 delete timed out");
        }
    }

    tx.commit().await?;
    Ok(())
}
