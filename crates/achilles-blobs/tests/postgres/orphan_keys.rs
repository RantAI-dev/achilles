//! `blob_orphan_keys`: enqueue, drain, retry, the claim and the migrations that add it.

use std::str::FromStr;

use achilles_blobs::{
    BlobCleanupConfig, BlobCleanupDeps, NoQuota, OrphanDrainReport, drain_orphan_keys,
    enqueue_orphan_key, run_orphan_drain_once,
};
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tokio::sync::Notify;

use super::pg::{DbGuard, finish_all};
use super::*;

const DEFAULT: BlobCleanupConfig = BlobCleanupConfig::DEFAULT;

/// The fake store with a delete that can be held open, and multipart aborts.
pub(super) struct GatedStore {
    inner: Arc<FakeStore>,
    gate: Mutex<Option<(Arc<Notify>, Arc<Notify>)>>,
    /// The key and upload id of every abort, with the deletes made before it.
    aborts: Mutex<Vec<(String, String, usize)>>,
    fail_abort: Mutex<Option<StoreError>>,
}

impl GatedStore {
    fn new(inner: Arc<FakeStore>) -> Arc<Self> {
        Arc::new(Self {
            inner,
            gate: Mutex::new(None),
            aborts: Mutex::default(),
            fail_abort: Mutex::default(),
        })
    }

    /// Holds the next delete: the first notify says it started, the second lets it finish.
    fn hold_next_delete(&self) -> (Arc<Notify>, Arc<Notify>) {
        let gate = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        *self.gate.lock().unwrap() = Some(gate.clone());
        gate
    }
}

impl ObjectStore for GatedStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        self.inner.head(key)
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.copy(from, to)
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        self.inner.read_verified(key, max_bytes)
    }

    fn abort_multipart<'a>(
        &'a self,
        key: &'a str,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let deletes = self.inner.deletes().len();
            self.aborts
                .lock()
                .unwrap()
                .push((key.to_owned(), upload_id.to_owned(), deletes));
            match self.fail_abort.lock().unwrap().clone() {
                Some(err) => Err(err),
                None => Ok(()),
            }
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let gate = self.gate.lock().unwrap().take();
            if let Some((entered, release)) = gate {
                entered.notify_one();
                release.notified().await;
            }
            self.inner.delete(key).await
        })
    }
}

pub(super) fn deps(f: &Fixture, store: Arc<dyn ObjectStore>) -> BlobCleanupDeps {
    BlobCleanupDeps {
        pool: f.db.pool.clone(),
        store,
        quota_guard: Arc::new(NoQuota),
    }
}

pub(super) async fn enqueue(pool: &PgPool, key: &str, upload_id: Option<&str>, delay: Duration) {
    let mut tx = pool.begin().await.unwrap();
    enqueue_orphan_key(&mut tx, key, upload_id, delay)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

pub(super) async fn queued_keys(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar("SELECT storage_key FROM blob_orphan_keys ORDER BY storage_key")
        .fetch_all(pool)
        .await
        .unwrap()
}

/// Attempts, `upload_id` and the seconds from now until the next try.
async fn queue_row(pool: &PgPool, key: &str) -> (i32, Option<String>, f64) {
    sqlx::query_as(
        "SELECT attempts, upload_id, extract(epoch FROM next_attempt_at - now())::float8 \
         FROM blob_orphan_keys WHERE storage_key = $1",
    )
    .bind(key)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn make_due(pool: &PgPool) {
    sqlx::query("UPDATE blob_orphan_keys SET next_attempt_at = now() - interval '1 second'")
        .execute(pool)
        .await
        .unwrap();
}

/// Waits until `count` sessions of this test's database wait for a lock whose event is like
/// `event`. It gives up before the server's 5 s `lock_timeout` would.
pub(super) async fn wait_for_lock_waiters(pool: &PgPool, event: &str, count: i64) {
    let reached = async {
        loop {
            let waiting: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() \
                 AND wait_event_type = 'Lock' AND wait_event LIKE $1",
            )
            .bind(event)
            .fetch_one(pool)
            .await
            .unwrap();
            if waiting >= count {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(4), reached)
        .await
        .unwrap_or_else(|_| panic!("never saw {count} sessions waiting for {event}"));
}

fn put_object(store: &FakeStore, key: &str) {
    store.put(key, b"bytes", "text/plain", "a.txt");
}

fn fail_delete(store: &FakeStore, error: Option<StoreError>) {
    store.state.lock().unwrap().fail_delete = error;
}

fn assert_delay(seconds: f64, expected: f64) {
    assert!(
        seconds > expected - 30.0 && seconds <= expected,
        "next try in {seconds}s, expected about {expected}s"
    );
}

#[tokio::test]
async fn a_key_named_by_a_live_blob_is_dropped_not_deleted() {
    let f = Fixture::new().await;
    let org = f.create_org("Org").await;
    let id = Uuid::now_v7();
    let key = format!("blobs/{org}/{id}/{}", Uuid::now_v7());
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, \
         storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 5, 'text/plain', 'a.txt', 'ready', $4, now(), now())",
    )
    .bind(id)
    .bind(org)
    .bind([7u8; 32].as_slice())
    .bind(&key)
    .execute(&f.db.pool)
    .await
    .unwrap();
    put_object(&f.store, &key);
    enqueue(&f.db.pool, &key, Some("up-1"), Duration::ZERO).await;
    let store = GatedStore::new(f.store.clone());

    let report = run_orphan_drain_once(&deps(&f, store.clone()), DEFAULT)
        .await
        .unwrap();

    assert_eq!(
        (report.claimed, report.dropped_named, report.deleted),
        (1, 1, 0)
    );
    assert!(f.store.deletes().is_empty(), "{:?}", f.store.deletes());
    assert!(store.aborts.lock().unwrap().is_empty(), "no abort either");
    assert!(f.store.object(&key).is_some());
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn a_queued_key_of_a_pending_upload_is_dropped_not_deleted() {
    let f = Fixture::new().await;
    let org = f.create_org("Org").await;
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, expires_at) \
         VALUES ($1, $2, $3, 5, 'text/plain', 'a.txt', 'pending', now() + interval '15 minutes')",
    )
    .bind(id)
    .bind(org)
    .bind([7u8; 32].as_slice())
    .execute(&f.db.pool)
    .await
    .unwrap();
    let key = staging_key(org, id);
    put_object(&f.store, &key);
    enqueue(&f.db.pool, &key, None, Duration::ZERO).await;

    let report = run_orphan_drain_once(&deps(&f, f.store.clone()), DEFAULT)
        .await
        .unwrap();

    assert_eq!(
        (report.claimed, report.dropped_named, report.deleted),
        (1, 1, 0)
    );
    assert!(f.store.object(&key).is_some());
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn a_failed_delete_is_tried_again_later() {
    let f = Fixture::new().await;
    let deps = deps(&f, f.store.clone());
    let key = "uploads/some-org/some-blob";
    put_object(&f.store, key);
    enqueue(&f.db.pool, key, None, Duration::ZERO).await;
    fail_delete(&f.store, Some(StoreError::Upstream("down".to_owned())));

    let report = run_orphan_drain_once(&deps, DEFAULT).await.unwrap();
    assert_eq!((report.failed, report.deleted), (1, 0));
    let (attempts, _, wait) = queue_row(&f.db.pool, key).await;
    assert_eq!(attempts, 1);
    assert_delay(wait, 60.0);
    // Not due yet, so the next pass leaves it.
    let early = run_orphan_drain_once(&deps, DEFAULT).await.unwrap();
    assert_eq!(early.claimed, 0);

    make_due(&f.db.pool).await;
    run_orphan_drain_once(&deps, DEFAULT).await.unwrap();
    let (attempts, _, wait) = queue_row(&f.db.pool, key).await;
    assert_eq!(attempts, 2);
    assert_delay(wait, 300.0);

    // Far past any number of tries the key is still queued, at most a day out.
    sqlx::query("UPDATE blob_orphan_keys SET attempts = 500")
        .execute(&f.db.pool)
        .await
        .unwrap();
    make_due(&f.db.pool).await;
    run_orphan_drain_once(&deps, DEFAULT).await.unwrap();
    let (attempts, _, wait) = queue_row(&f.db.pool, key).await;
    assert_eq!(attempts, 501);
    assert_delay(wait, 86_400.0);

    fail_delete(&f.store, None);
    make_due(&f.db.pool).await;
    let done = run_orphan_drain_once(&deps, DEFAULT).await.unwrap();
    assert_eq!(done.deleted, 1);
    assert!(f.store.object(key).is_none());
    assert!(queued_keys(&f.db.pool).await.is_empty());

    // An object the store does not have counts as deleted.
    enqueue(&f.db.pool, key, None, Duration::ZERO).await;
    fail_delete(&f.store, Some(StoreError::Missing));
    let missing = run_orphan_drain_once(&deps, DEFAULT).await.unwrap();
    assert_eq!(missing.deleted, 1);
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn an_enqueue_during_a_delete_survives() {
    let f = Fixture::new().await;
    let store = GatedStore::new(f.store.clone());
    let deps = deps(&f, store.clone());
    let key = "uploads/some-org/some-blob";

    enqueue(&f.db.pool, key, None, Duration::ZERO).await;
    let (entered, release) = store.hold_next_delete();
    let (report, ()) = tokio::join!(run_orphan_drain_once(&deps, DEFAULT), async {
        entered.notified().await;
        enqueue(&f.db.pool, key, None, Duration::ZERO).await;
        release.notify_one();
    });
    let report = report.unwrap();
    assert_eq!((report.deleted, report.changed), (1, 1));
    assert_eq!(queued_keys(&f.db.pool).await, [key]);

    // A failed delete must not pull a newer, later time back to its own retry.
    make_due(&f.db.pool).await;
    fail_delete(&f.store, Some(StoreError::Upstream("down".to_owned())));
    let (entered, release) = store.hold_next_delete();
    let (report, ()) = tokio::join!(run_orphan_drain_once(&deps, DEFAULT), async {
        entered.notified().await;
        enqueue(&f.db.pool, key, None, Duration::from_secs(3_600)).await;
        release.notify_one();
    });
    assert_eq!(report.unwrap().failed, 1);
    let (attempts, _, wait) = queue_row(&f.db.pool, key).await;
    assert_eq!(attempts, 1);
    assert_delay(wait, 3_600.0);
    f.finish().await;
}

#[tokio::test]
async fn enqueue_keeps_the_upload_id_and_the_later_time() {
    let f = Fixture::new().await;
    let pool = &f.db.pool;
    let key = "blobs/o/b/a";
    enqueue(pool, key, Some("up-1"), Duration::from_secs(3_600)).await;
    enqueue(pool, key, None, Duration::ZERO).await;
    let (_, upload_id, wait) = queue_row(pool, key).await;
    assert_eq!(upload_id.as_deref(), Some("up-1"));
    assert_delay(wait, 3_600.0);

    enqueue(pool, key, None, Duration::from_secs(7_200)).await;
    let (_, upload_id, wait) = queue_row(pool, key).await;
    assert_eq!(upload_id.as_deref(), Some("up-1"));
    assert_delay(wait, 7_200.0);
    assert_eq!(queued_keys(pool).await, [key]);
    f.finish().await;
}

#[tokio::test]
async fn enqueue_refuses_a_key_outside_blobs_and_uploads() {
    let f = Fixture::new().await;
    let mut tx = f.db.pool.begin().await.unwrap();
    for key in ["egress/o/r.mp4", "exports/o/e", "", "blob/o", "Uploads/o/b"] {
        let refused = enqueue_orphan_key(&mut tx, key, None, Duration::ZERO).await;
        assert!(matches!(refused, Err(BlobError::Internal(_))), "{key}");
    }
    tx.commit().await.unwrap();
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn a_key_written_past_the_check_is_never_deleted() {
    let f = Fixture::new().await;
    put_object(&f.store, "egress/o/r.mp4");
    sqlx::query("INSERT INTO blob_orphan_keys (storage_key) VALUES ('egress/o/r.mp4')")
        .execute(&f.db.pool)
        .await
        .unwrap();
    let report = run_orphan_drain_once(&deps(&f, f.store.clone()), DEFAULT)
        .await
        .unwrap();
    assert_eq!((report.failed, report.deleted), (1, 0));
    assert!(f.store.deletes().is_empty());
    assert_eq!(queued_keys(&f.db.pool).await, ["egress/o/r.mp4"]);
    f.finish().await;
}

#[tokio::test]
async fn queue_rows_survive_an_organization_delete() {
    let f = Fixture::new().await;
    let org = f.create_org("Gone").await;
    let key = format!("uploads/{org}/{}", Uuid::now_v7());
    enqueue(&f.db.pool, &key, None, Duration::ZERO).await;
    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(org)
        .execute(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(queued_keys(&f.db.pool).await, [key]);
    f.finish().await;
}

#[tokio::test]
async fn a_pass_takes_the_oldest_keys_up_to_its_limit() {
    let f = Fixture::new().await;
    for (key, age) in [("uploads/b", 20), ("uploads/a", 10), ("uploads/c", 30)] {
        enqueue(&f.db.pool, key, None, Duration::ZERO).await;
        sqlx::query(
            "UPDATE blob_orphan_keys SET next_attempt_at = now() - $2 * interval '1 minute' \
             WHERE storage_key = $1",
        )
        .bind(key)
        .bind(age)
        .execute(&f.db.pool)
        .await
        .unwrap();
    }
    let config = BlobCleanupConfig {
        drain_limit: 2,
        ..DEFAULT
    };
    let report = run_orphan_drain_once(&deps(&f, f.store.clone()), config)
        .await
        .unwrap();
    assert_eq!(report.claimed, 2);
    assert_eq!(f.store.deletes(), ["uploads/c", "uploads/b"]);
    assert_eq!(queued_keys(&f.db.pool).await, ["uploads/a"]);
    f.finish().await;
}

#[tokio::test]
async fn two_drains_never_take_the_same_key() {
    let f = Fixture::new().await;
    let keys: Vec<String> = (0..30).map(|n| format!("uploads/{n:02}")).collect();
    for key in &keys {
        enqueue(&f.db.pool, key, None, Duration::ZERO).await;
    }
    // Holds each claim before it commits, so the second pass claims while the first still has its
    // row. It must take another row and reach the same gate, not wait for that row.
    sqlx::raw_sql(
        "CREATE FUNCTION test_hold_update() RETURNS trigger LANGUAGE plpgsql AS \
         'BEGIN PERFORM pg_advisory_xact_lock_shared(1); RETURN NEW; END'; \
         CREATE TRIGGER test_hold_update BEFORE UPDATE ON blob_orphan_keys \
         FOR EACH ROW EXECUTE FUNCTION test_hold_update()",
    )
    .execute(&f.db.pool)
    .await
    .unwrap();
    let mut gate = f.db.pool.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock(1)")
        .execute(&mut *gate)
        .await
        .unwrap();
    let deps = deps(&f, f.store.clone());

    // Without the advisory lock of the job, so only the claim keeps them apart.
    let (first, second, ()) = tokio::join!(
        drain_orphan_keys(&deps, DEFAULT),
        drain_orphan_keys(&deps, DEFAULT),
        async {
            wait_for_lock_waiters(&f.db.pool, "advisory", 2).await;
            sqlx::query("SELECT pg_advisory_unlock(1)")
                .execute(&mut *gate)
                .await
                .unwrap();
        }
    );
    drop(gate);
    let (first, second) = (first.unwrap(), second.unwrap());

    assert!(
        first.claimed > 0 && second.claimed > 0,
        "{first:?} {second:?}"
    );
    assert_eq!(first.claimed + second.claimed, keys.len());
    let mut deletes = f.store.deletes();
    deletes.sort();
    assert_eq!(deletes, keys);
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn a_drain_skips_while_another_server_holds_its_lock() {
    let f = Fixture::new().await;
    enqueue(&f.db.pool, "uploads/a", None, Duration::ZERO).await;
    let mut other = f.db.pool.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock(hashtextextended('achilles_blob_orphan_drain', 0))")
        .execute(&mut *other)
        .await
        .unwrap();
    let report = run_orphan_drain_once(&deps(&f, f.store.clone()), DEFAULT)
        .await
        .unwrap();
    assert_eq!(
        report,
        OrphanDrainReport {
            skipped_locked: true,
            ..Default::default()
        }
    );
    assert!(f.store.deletes().is_empty());
    sqlx::query("SELECT pg_advisory_unlock_all()")
        .execute(&mut *other)
        .await
        .unwrap();
    drop(other);
    f.finish().await;
}

#[tokio::test]
async fn an_upload_is_aborted_before_its_object_is_deleted() {
    let f = Fixture::new().await;
    let store = GatedStore::new(f.store.clone());
    let deps = deps(&f, store.clone());
    let key = "blobs/o/b/a";
    enqueue(&f.db.pool, key, Some("up-1"), Duration::ZERO).await;
    *store.fail_abort.lock().unwrap() = Some(StoreError::Timeout);

    let failed = run_orphan_drain_once(&deps, DEFAULT).await.unwrap();
    assert_eq!((failed.failed, failed.deleted), (1, 0));
    assert!(
        f.store.deletes().is_empty(),
        "no delete after a failed abort"
    );
    assert_eq!(queue_row(&f.db.pool, key).await.0, 1);

    *store.fail_abort.lock().unwrap() = None;
    make_due(&f.db.pool).await;
    let done = run_orphan_drain_once(&deps, DEFAULT).await.unwrap();

    assert_eq!(done.deleted, 1);
    assert_eq!(f.store.deletes(), [key]);
    let last_abort = store.aborts.lock().unwrap().last().cloned();
    assert_eq!(last_abort, Some((key.to_owned(), "up-1".to_owned(), 0)));
    assert!(queued_keys(&f.db.pool).await.is_empty());

    // An upload the store no longer knows counts as aborted.
    enqueue(&f.db.pool, key, Some("up-2"), Duration::ZERO).await;
    *store.fail_abort.lock().unwrap() = Some(StoreError::NoSuchUpload);
    let unknown = run_orphan_drain_once(&deps, DEFAULT).await.unwrap();
    assert_eq!((unknown.failed, unknown.deleted), (0, 1));
    assert_eq!(f.store.deletes(), [key, key]);
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

/// The last version before the two migrations of the queue and the pending index.
const BEFORE: i64 = 20_270_201_000_000;

#[tokio::test]
async fn the_migrations_run_on_a_database_with_existing_rows() {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
    let options = PgConnectOptions::from_str(&url).unwrap();
    let admin = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone())
        .await
        .unwrap();
    let name = format!("achilles_test_{}", Uuid::now_v7().simple());
    let mut guard = DbGuard::new(options.clone());
    guard.track(name.clone());
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
        .execute(&admin)
        .await
        .unwrap();
    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options.database(&name))
        .await
        .unwrap();
    let migrator = sqlx::migrate!("../../migrations");
    migrator.run_to(BEFORE, &pool).await.unwrap();

    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Org')")
        .bind(org)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, expires_at) \
         SELECT gen_random_uuid(), $1, $2, 5, 'text/plain', 'a.txt', 'pending', now() \
         FROM generate_series(1, 50)",
    )
    .bind(org)
    .bind([7u8; 32].as_slice())
    .execute(&pool)
    .await
    .unwrap();

    migrator.run(&pool).await.unwrap();

    let (blobs, queued, index_valid): (i64, i64, bool) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM blobs), (SELECT count(*) FROM blob_orphan_keys), \
         (SELECT indisvalid FROM pg_index WHERE indexrelid = 'idx_blobs_expires_at_id'::regclass)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((blobs, queued, index_valid), (50, 0, true));

    pool.close().await;
    finish_all(&mut guard, &admin).await;
}

#[tokio::test]
async fn a_key_the_drain_may_delete_is_never_registered() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let bytes = b"\x00\x00\x00\x18ftypisom\x00\x00\x00\x00isommp41";
    for prefix in ["blobs", "uploads"] {
        let key = format!("{prefix}/{org_id}/{}", Uuid::now_v7());
        f.store.put(&key, bytes, "video/mp4", "a.mp4");
        let refused = f
            .service
            .register_server_object(org_id, &key, "a.mp4", "video/mp4", 1024)
            .await;
        assert!(
            matches!(&refused, Err(BlobError::Invalid(errors))
                if errors.iter().any(|e| e.field == "/storageKey")),
            "{key}: {refused:?}"
        );
    }
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs")
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);
    f.finish().await;
}
