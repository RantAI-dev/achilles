//! The clean-up of unfinished uploads: expired pending rows and left-behind `uploads/` objects.

use achilles_blobs::{
    BlobCleanupConfig, BlobCleanupDeps, BlobQuotaGuard, CreatedBlob, PendingCleanupReport,
    UploadsSweepReport, run_pending_cleanup_once, run_uploads_sweep_once,
};
use sqlx::{PgConnection, PgPool};

use super::orphan_keys::{queued_keys, wait_for_lock_waiters};
use super::*;

const DEFAULT: BlobCleanupConfig = BlobCleanupConfig::DEFAULT;
const BYTES: &[u8] = b"never finished";

/// The Workspace ledger tables, written as `PgBlobQuotaGuard` writes them (achilles-workspace
/// depends on this crate, so its guard cannot be used here).
#[derive(Default)]
pub(super) struct LedgerGuard {
    /// Run once from `lock_org_storage`, between the candidate read and the row lock.
    on_lock: Mutex<Option<(PgPool, String)>>,
    pub(super) fail_release_of: Mutex<Option<Uuid>>,
    /// Every `drop_registrations` call, as `(org, blob)`.
    dropped: Mutex<Vec<(Uuid, Uuid)>>,
}

async fn lock_storage(conn: &mut PgConnection, org_id: Uuid) -> Result<(), BlobError> {
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING",
    )
    .bind(org_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query("SELECT 1 FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(org_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

impl BlobQuotaGuard for LedgerGuard {
    fn reserve<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
        size_bytes: i64,
        ttl: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            lock_storage(conn, org_id).await?;
            sqlx::query(
                "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
                 VALUES ($1, $2, $3, now() + $4 * interval '1 second')",
            )
            .bind(org_id)
            .bind(blob_id)
            .bind(size_bytes)
            .bind(ttl.as_secs_f64())
            .execute(&mut *conn)
            .await?;
            sqlx::query(
                "UPDATE workspace_org_storage SET reserved_bytes = reserved_bytes + $2 \
                 WHERE org_id = $1",
            )
            .bind(org_id)
            .bind(size_bytes)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    }

    fn release<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            if *self.fail_release_of.lock().unwrap() == Some(blob_id) {
                return Err(BlobError::Internal("release failed".to_owned()));
            }
            sqlx::query(
                "WITH gone AS (DELETE FROM workspace_upload_reservations \
                   WHERE org_id = $1 AND blob_id = $2 RETURNING size_bytes) \
                 UPDATE workspace_org_storage s SET reserved_bytes = s.reserved_bytes - gone.size_bytes \
                 FROM gone WHERE s.org_id = $1",
            )
            .bind(org_id)
            .bind(blob_id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    }

    fn extend<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            sqlx::query(
                "UPDATE workspace_upload_reservations \
                 SET expires_at = GREATEST(expires_at, now() + interval '1 hour') \
                 WHERE org_id = $1 AND blob_id = $2",
            )
            .bind(org_id)
            .bind(blob_id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    }

    fn drop_registrations<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        self.dropped.lock().unwrap().push((org_id, blob_id));
        Box::pin(async { Ok(()) })
    }

    fn lock_org_storage<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            let hook = self.on_lock.lock().unwrap().take();
            if let Some((pool, sql)) = hook {
                sqlx::query(sqlx::AssertSqlSafe(sql)).execute(&pool).await?;
            }
            lock_storage(conn, org_id).await
        })
    }
}

/// One org with a user, a service that reserves through [`LedgerGuard`], and the clean-up deps.
struct Stage {
    f: Fixture,
    guard: Arc<LedgerGuard>,
    service: BlobService,
    org: Uuid,
    me: Caller,
}

impl Stage {
    async fn new() -> Self {
        let f = Fixture::new().await;
        let org = f.create_org("Org").await;
        let user = f.create_user(org, "member").await;
        let guard = Arc::new(LedgerGuard::default());
        let service = BlobService::new(
            f.db.pool.clone(),
            f.perm.clone(),
            f.store.clone(),
            S3Config {
                endpoint: "http://s3.internal:8333".to_owned(),
                public_endpoint: "https://blobs.example.test".to_owned(),
                bucket: "achilles-test".to_owned(),
                region: "us-east-1".to_owned(),
                access_key_id: "test-key".to_owned(),
                secret_access_key: "test-secret".to_owned(),
                timeout: Duration::from_secs(30),
                upload_ttl: Duration::from_secs(900),
                download_ttl: Duration::from_secs(300),
                max_size_bytes: 26_214_400,
            },
        )
        .with_quota_guard(guard.clone());
        Self {
            f,
            guard,
            service,
            org,
            me: caller(org, user, false),
        }
    }

    fn deps(&self) -> BlobCleanupDeps {
        BlobCleanupDeps {
            pool: self.f.db.pool.clone(),
            store: self.f.store.clone(),
            quota_guard: self.guard.clone(),
        }
    }

    /// A reserved pending upload whose staged object is in the store, not yet expired.
    async fn pending(&self) -> Uuid {
        let CreatedBlob { blob, .. } = self
            .service
            .create_with_quota(&self.me, new_blob("a.txt", "text/plain", BYTES))
            .await
            .unwrap();
        self.f.store.put(
            &staging_key(self.org, blob.id),
            BYTES,
            "text/plain",
            "a.txt",
        );
        blob.id
    }

    /// Moves the deadline `minutes` into the past.
    async fn expire(&self, id: Uuid, minutes: i32) {
        sqlx::query("UPDATE blobs SET expires_at = now() - $2 * interval '1 minute' WHERE id = $1")
            .bind(id)
            .bind(minutes)
            .execute(&self.f.db.pool)
            .await
            .unwrap();
    }

    async fn expired(&self) -> Uuid {
        let id = self.pending().await;
        self.expire(id, 120).await;
        id
    }

    async fn status(&self, id: Uuid) -> Option<String> {
        sqlx::query_scalar("SELECT status FROM blobs WHERE id = $1")
            .bind(id)
            .fetch_optional(&self.f.db.pool)
            .await
            .unwrap()
    }

    async fn count(&self, sql: &'static str, id: Uuid) -> i64 {
        sqlx::query_scalar(sql)
            .bind(id)
            .fetch_one(&self.f.db.pool)
            .await
            .unwrap()
    }

    async fn reservations(&self, id: Uuid) -> i64 {
        self.count(
            "SELECT count(*) FROM workspace_upload_reservations WHERE blob_id = $1",
            id,
        )
        .await
    }

    /// The ledger's counter, after checking it against a recount of the reservation rows.
    async fn reserved_bytes(&self) -> i64 {
        let (ledger, recount): (i64, i64) = sqlx::query_as(
            "SELECT reserved_bytes, \
             (SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM workspace_upload_reservations \
              WHERE org_id = $1) \
             FROM workspace_org_storage WHERE org_id = $1",
        )
        .bind(self.org)
        .fetch_one(&self.f.db.pool)
        .await
        .unwrap();
        assert_eq!(ledger, recount, "the ledger drifted from its reservations");
        ledger
    }

    async fn clean(&self) -> PendingCleanupReport {
        run_pending_cleanup_once(&self.deps(), DEFAULT)
            .await
            .unwrap()
    }
}

fn size() -> i64 {
    i64::try_from(BYTES.len()).unwrap()
}

#[tokio::test]
async fn an_expired_pending_blob_frees_its_reservation_once() {
    let s = Stage::new().await;
    let gone = s.expired().await;
    let kept = s.pending().await;
    assert_eq!(s.reserved_bytes().await, 2 * size());

    let report = s.clean().await;
    assert_eq!((report.deleted, report.failed), (1, 0));
    assert_eq!(s.clean().await, PendingCleanupReport::default());
    assert_eq!(*s.guard.dropped.lock().unwrap(), [(s.org, gone)]);

    assert_eq!(s.reserved_bytes().await, size());
    assert_eq!(s.status(gone).await, None);
    assert_eq!(s.status(kept).await.as_deref(), Some("pending"));
    let tuples = "SELECT count(*) FROM permission_tuples WHERE object_id = $1";
    assert_eq!(s.count(tuples, gone).await, 0);
    assert_eq!(s.count(tuples, kept).await, 2);
    let audits = "SELECT count(*) FROM audit_logs WHERE object_id = $1 \
                  AND action = 'blob.deleted' AND actor_type = 'system' \
                  AND metadata->>'reason' = 'upload_expired'";
    assert_eq!(s.count(audits, gone).await, 1);
    assert_eq!(queued_keys(&s.f.db.pool).await, [staging_key(s.org, gone)]);

    s.f.finish().await;
}

/// Runs both while the org's ledger row is held, so each has done its first reads before either
/// writes, and `first` is queued on that row ahead of `second`.
async fn queued_on_the_ledger<A, B>(
    s: &Stage,
    first: impl Future<Output = A>,
    second: impl Future<Output = B>,
) -> (A, B) {
    let pool = &s.f.db.pool;
    let mut holder = pool.begin().await.unwrap();
    lock_storage(&mut holder, s.org).await.unwrap();
    tokio::join!(first, async {
        wait_for_lock_waiters(pool, "%", 1).await;
        let (out, ()) = tokio::join!(second, async {
            wait_for_lock_waiters(pool, "%", 2).await;
            holder.commit().await.unwrap();
        });
        out
    })
}

#[tokio::test]
async fn a_cancel_beside_the_cleanup_releases_once() {
    let s = Stage::new().await;
    s.pending().await;

    // The cancel writes first: the clean-up listed the blob and then finds it gone.
    let gone = s.expired().await;
    let (cancelled, report) =
        queued_on_the_ledger(&s, s.service.cancel(&s.me, gone), s.clean()).await;
    cancelled.unwrap();
    assert_eq!((report.deleted, report.left, report.failed), (0, 1, 0));
    assert_eq!(s.reserved_bytes().await, size());

    // The clean-up writes first: the cancel had passed its checks and then finds no row.
    let gone = s.expired().await;
    let (report, cancelled) =
        queued_on_the_ledger(&s, s.clean(), s.service.cancel(&s.me, gone)).await;
    assert_eq!((report.deleted, report.failed), (1, 0));
    assert!(
        matches!(cancelled, Err(BlobError::NotFound)),
        "{cancelled:?}"
    );
    assert_eq!(s.status(gone).await, None);
    assert_eq!(s.reserved_bytes().await, size());
    s.f.finish().await;
}

#[tokio::test]
async fn a_row_being_changed_is_waited_for_and_read_again() {
    let s = Stage::new().await;
    let id = s.expired().await;
    let mut other = s.f.db.pool.begin().await.unwrap();
    sqlx::query(
        "UPDATE blobs SET status = 'ready', storage_key = 'blobs/o/b/a', uploaded_at = now() \
         WHERE id = $1",
    )
    .bind(id)
    .execute(&mut *other)
    .await
    .unwrap();

    let (report, ()) = tokio::join!(s.clean(), async {
        wait_for_lock_waiters(&s.f.db.pool, "%", 1).await;
        other.commit().await.unwrap();
    });

    assert_eq!((report.left, report.deleted), (1, 0));
    assert_eq!(s.status(id).await.as_deref(), Some("ready"));
    assert_eq!(s.reservations(id).await, 1);
    assert!(queued_keys(&s.f.db.pool).await.is_empty());
    s.f.finish().await;
}

#[tokio::test]
async fn a_complete_started_before_expiry_is_kept() {
    let s = Stage::new().await;
    let id = s.pending().await;
    let (entered, release) = s.f.store.arm_read_pause();

    let (completed, report) = tokio::join!(s.service.complete(&s.me, id), async {
        entered.notified().await;
        // The deadline passes while the copy is still being verified.
        s.expire(id, 30).await;
        let report = s.clean().await;
        release.notify_one();
        report
    });

    assert_eq!(report.deleted, 0);
    assert_eq!(completed.unwrap().status, BlobStatus::Ready);
    assert_eq!(s.reservations(id).await, 1);
    s.f.finish().await;
}

#[tokio::test]
async fn a_blob_that_became_ready_is_left() {
    let s = Stage::new().await;
    let id = s.expired().await;
    *s.guard.on_lock.lock().unwrap() = Some((
        s.f.db.pool.clone(),
        "UPDATE blobs SET status = 'ready', storage_key = 'blobs/o/b/a', uploaded_at = now()"
            .to_owned(),
    ));

    let report = s.clean().await;

    assert_eq!((report.left, report.deleted), (1, 0));
    assert_eq!(s.status(id).await.as_deref(), Some("ready"));
    assert_eq!(s.reservations(id).await, 1, "the release was rolled back");
    assert_eq!(s.reserved_bytes().await, size());
    assert!(queued_keys(&s.f.db.pool).await.is_empty());
    s.f.finish().await;
}

#[tokio::test]
async fn a_deadline_moved_forward_is_read_again_under_the_lock() {
    let s = Stage::new().await;
    let id = s.expired().await;
    *s.guard.on_lock.lock().unwrap() = Some((
        s.f.db.pool.clone(),
        "UPDATE blobs SET expires_at = now() + interval '1 hour'".to_owned(),
    ));

    let report = s.clean().await;

    assert_eq!((report.left, report.deleted), (1, 0));
    assert_eq!(s.status(id).await.as_deref(), Some("pending"));
    assert_eq!(s.reservations(id).await, 1);
    s.f.finish().await;
}

#[tokio::test]
async fn a_blob_that_expires_during_a_pass_waits_for_the_next() {
    let s = Stage::new().await;
    let gone = s.expired().await;
    let later = s.pending().await;
    // Its grace ends while the first blob is being removed, before the next page is read.
    *s.guard.on_lock.lock().unwrap() = Some((
        s.f.db.pool.clone(),
        "UPDATE blobs SET expires_at = clock_timestamp() - interval '1 hour' \
         WHERE expires_at > now()"
            .to_owned(),
    ));
    let one_a_page = BlobCleanupConfig {
        pending_batch_limit: 1,
        ..DEFAULT
    };

    let report = run_pending_cleanup_once(&s.deps(), one_a_page)
        .await
        .unwrap();

    assert_eq!(report.deleted, 1);
    assert_eq!(s.status(gone).await, None);
    assert_eq!(s.status(later).await.as_deref(), Some("pending"));
    assert_eq!(s.clean().await.deleted, 1);
    s.f.finish().await;
}

#[tokio::test]
async fn a_referenced_pending_blob_keeps_its_row_and_reservation() {
    let s = Stage::new().await;
    let pinned = s.expired().await;
    let free = s.expired().await;
    sqlx::raw_sql("CREATE TABLE test_pins (blob_id uuid NOT NULL REFERENCES blobs (id))")
        .execute(&s.f.db.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO test_pins (blob_id) VALUES ($1)")
        .bind(pinned)
        .execute(&s.f.db.pool)
        .await
        .unwrap();

    // One row at a time, so the kept row must not hold back the batch after it.
    let config = BlobCleanupConfig {
        pending_batch_limit: 1,
        ..DEFAULT
    };
    let report = run_pending_cleanup_once(&s.deps(), config).await.unwrap();

    assert_eq!((report.kept_referenced, report.deleted), (1, 1));
    assert_eq!(s.status(pinned).await.as_deref(), Some("pending"));
    assert_eq!(s.reservations(pinned).await, 1);
    assert_eq!(s.status(free).await, None);
    assert_eq!(s.reserved_bytes().await, size());
    assert_eq!(queued_keys(&s.f.db.pool).await, [staging_key(s.org, free)]);
    s.f.finish().await;
}

#[tokio::test]
async fn an_error_on_one_blob_does_not_stop_the_others() {
    let s = Stage::new().await;
    let broken = s.pending().await;
    s.expire(broken, 180).await;
    let fine = s.expired().await;
    *s.guard.fail_release_of.lock().unwrap() = Some(broken);

    let report = s.clean().await;

    assert_eq!((report.failed, report.deleted), (1, 1));
    assert_eq!(s.status(broken).await.as_deref(), Some("pending"));
    assert_eq!(s.status(fine).await, None);
    s.f.finish().await;
}

#[tokio::test]
async fn a_busy_org_is_given_up_after_the_lock_timeout() {
    let s = Stage::new().await;
    let id = s.expired().await;
    let mut other = s.f.db.pool.begin().await.unwrap();
    lock_storage(&mut other, s.org).await.unwrap();

    let started = Instant::now();
    let report = s.clean().await;

    assert_eq!((report.failed, report.deleted), (1, 0));
    assert!(started.elapsed() < Duration::from_secs(20));
    other.rollback().await.unwrap();
    assert_eq!(s.status(id).await.as_deref(), Some("pending"));
    s.f.finish().await;
}

#[tokio::test]
async fn the_uploads_sweep_leaves_young_and_pending_objects() {
    let s = Stage::new().await;
    let store = &s.f.store;
    let pending = s.pending().await;
    let ready = s.pending().await;
    s.service.complete(&s.me, ready).await.unwrap();
    // The completion removes the staged object; a failed removal would leave it.
    let leftover = staging_key(s.org, ready);
    let orphan = staging_key(s.org, Uuid::now_v7());
    let young = staging_key(s.org, Uuid::now_v7());
    // A pending row has this blob id, but in another organization.
    let foreign = staging_key(Uuid::now_v7(), pending);
    for key in [&leftover, &orphan, &young, &foreign] {
        store.put(key, BYTES, "text/plain", "a.txt");
    }
    let now_ms: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(&s.f.db.pool)
        .await
        .unwrap();
    let hour_ms = 3_600_000;
    store.set_last_modified_ms(&young, now_ms - 23 * hour_ms);
    store.set_last_modified_ms(&orphan, now_ms - 25 * hour_ms);
    store.set_list_page_size(Some(1));

    let report = run_uploads_sweep_once(&s.deps(), DEFAULT).await.unwrap();

    assert_eq!((report.queued, report.strange), (3, 0));
    let mut expected = vec![leftover, orphan, foreign];
    expected.sort();
    assert_eq!(queued_keys(&s.f.db.pool).await, expected);
    assert!(store.object(&staging_key(s.org, pending)).is_some());
    // The sweep only queues; the drain deletes.
    assert!(expected.iter().all(|key| store.object(key).is_some()));
    s.f.finish().await;
}

#[tokio::test]
async fn a_strange_key_is_left_alone() {
    let s = Stage::new().await;
    let (org, id) = (s.org, Uuid::now_v7());
    let strange = [
        "uploads/loose".to_owned(),
        format!("uploads/{org}/{id}/extra"),
        format!("uploads/{org}/{}", id.simple()),
        format!("uploads/{}/{id}", org.to_string().to_uppercase()),
        format!("uploads/{org}/notes.txt"),
    ];
    for key in &strange {
        s.f.store.put(key, BYTES, "text/plain", "a.txt");
    }

    let report = run_uploads_sweep_once(&s.deps(), DEFAULT).await.unwrap();

    assert_eq!(
        report,
        UploadsSweepReport {
            scanned: strange.len(),
            strange: strange.len(),
            ..Default::default()
        }
    );
    assert!(queued_keys(&s.f.db.pool).await.is_empty());
    assert_eq!(s.f.store.keys().len(), strange.len());
    assert!(s.f.store.deletes().is_empty());
    s.f.finish().await;
}
