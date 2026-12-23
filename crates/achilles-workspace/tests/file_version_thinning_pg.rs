#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Which locks a file version thinning pass holds, and for how long. What it deletes is tested in
//! `file_versions_pg` of achilles-server. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use achilles_core::workspace_hooks::{
    BoxFuture, LegalHoldGuard, NoopLegalHoldGuard, StorageHookError,
};
use achilles_workspace::files::{
    FileVersionThinningLimits, FileVersionThinningOutcome, FileVersionThinningReport,
    run_file_version_thinning_once,
};
use achilles_workspace::storage::reconcile_org;
use pg::TestDb;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use uuid::Uuid;

/// A file with an old version 1 that a pass deletes and the current version 2: its organization
/// and its asset.
async fn one_to_go(pool: &PgPool) -> (Uuid, Uuid) {
    let [org, user, asset] = [(); 3].map(|()| Uuid::now_v7());
    for (sql, ids) in [
        (
            "INSERT INTO organizations (id, name) VALUES ($1, 'Harbour Studio')",
            vec![org],
        ),
        (
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, 'Maya Lind', 'test-hash', 'active')",
            vec![user],
        ),
        (
            "INSERT INTO org_members (id, org_id, user_id, role) \
             VALUES (gen_random_uuid(), $1, $2, 'member')",
            vec![org, user],
        ),
        (
            "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
             VALUES ($3, $1, 'file', 'floor-plan.jpg', $2)",
            vec![org, user, asset],
        ),
    ] {
        let mut query = sqlx::query(sql);
        for id in ids {
            query = query.bind(id);
        }
        query.execute(pool).await.unwrap();
    }
    for number in 1..=2 {
        let (blob, version) = (Uuid::now_v7(), Uuid::now_v7());
        sqlx::query(
            "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, \
                 storage_key, detected_type, expires_at, uploaded_at) \
             VALUES ($1, $2, decode(repeat('00', 32), 'hex'), 200, 'image/jpeg', \
                 'floor-plan.jpg', 'ready', 'blobs/' || $2 || '/' || $1, 'image/jpeg', \
                 now() + interval '1 hour', now())",
        )
        .bind(blob)
        .bind(org)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO workspace_file_versions (id, org_id, asset_id, version_number, blob_id) \
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(version)
        .bind(org)
        .bind(asset)
        .bind(number)
        .bind(blob)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("UPDATE workspace_assets SET current_file_version_id = $2 WHERE id = $1")
            .bind(asset)
            .bind(version)
            .execute(pool)
            .await
            .unwrap();
    }
    sqlx::query(
        "UPDATE workspace_file_versions SET superseded_at = now() - interval '40 days' \
         WHERE asset_id = $1 AND version_number = 1",
    )
    .bind(asset)
    .execute(pool)
    .await
    .unwrap();
    reconcile_org(pool, org).await.unwrap();
    (org, asset)
}

async fn pass(
    pool: &PgPool,
    hold: &dyn LegalHoldGuard<PgConnection>,
    lock_limit: Duration,
) -> FileVersionThinningReport {
    let limits = FileVersionThinningLimits {
        lock_limit,
        ..FileVersionThinningLimits::default()
    };
    let outcome = run_file_version_thinning_once(pool, hold, &limits, None).await;
    match outcome.unwrap() {
        FileVersionThinningOutcome::Finished(report) => report,
        other => panic!("the pass did not finish: {other:?}"),
    }
}

/// Runs `sql` after every statement that deletes versions, inside its transaction.
async fn after_the_delete(pool: &PgPool, sql: &'static str) {
    sqlx::query("CREATE TABLE act (sql text NOT NULL)")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO act VALUES ($1)")
        .bind(sql)
        .execute(pool)
        .await
        .unwrap();
    sqlx::raw_sql(
        "CREATE FUNCTION act_here() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN EXECUTE (SELECT sql FROM act); RETURN NULL; END $$; \
         CREATE TRIGGER trg_act_here AFTER DELETE ON workspace_file_versions \
         FOR EACH STATEMENT EXECUTE FUNCTION act_here();",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Whether nobody holds the row that `sql` locks with `NOWAIT`.
async fn is_free(pool: &PgPool, sql: &'static str, id: Uuid) -> bool {
    match sqlx::query(sql).bind(id).fetch_one(pool).await {
        Ok(_) => true,
        Err(err) => {
            let code = err.as_database_error().and_then(|err| err.code());
            assert_eq!(code.as_deref(), Some("55P03"), "{err}");
            false
        }
    }
}

/// Waits until `passing` waits for a lock that `holder` has. It asks on the holder's connection,
/// because the pool of a test is small.
async fn wait_for_the_pass<T>(
    holder: &mut Transaction<'static, Postgres>,
    passing: &JoinHandle<T>,
) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        // A transaction sees the activity as it was at its first look, unless it asks anew.
        sqlx::query("SELECT pg_stat_clear_snapshot()")
            .execute(&mut **holder)
            .await
            .unwrap();
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() \
             AND pg_backend_pid() = ANY (pg_blocking_pids(pid)))",
        )
        .fetch_one(&mut **holder)
        .await
        .unwrap();
        if waiting {
            return;
        }
        assert!(!passing.is_finished(), "the pass ended without waiting");
        assert!(Instant::now() < deadline, "the pass never waited");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Holds nothing and counts how often it is asked.
#[derive(Default)]
struct Counting(AtomicUsize);

impl LegalHoldGuard<PgConnection> for Counting {
    fn held<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _object_type: &'a str,
        _object_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(std::future::ready(Ok(Vec::new())))
    }
}

const FILE: &str = "SELECT 1 FROM workspace_assets WHERE id = $1 FOR UPDATE NOWAIT";
const ORG_STORAGE: &str = "SELECT 1 FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE NOWAIT";

/// Every upload of an organization waits for its storage row, so a pass may only take it when the
/// versions are already gone.
#[tokio::test]
async fn the_org_storage_row_is_free_until_the_versions_are_deleted() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, asset) = one_to_go(pool).await;
    after_the_delete(pool, "SELECT pg_advisory_xact_lock_shared(4711)").await;
    let mut barrier = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(4711)")
        .execute(&mut *barrier)
        .await
        .unwrap();
    let passing = tokio::spawn({
        let pool = pool.clone();
        async move { pass(&pool, &NoopLegalHoldGuard, Duration::from_secs(30)).await }
    });
    wait_for_the_pass(&mut barrier, &passing).await;

    assert!(!is_free(pool, FILE, asset).await, "the file is locked");
    assert!(
        is_free(pool, ORG_STORAGE, org).await,
        "the pass took the organization's storage row too early"
    );

    barrier.rollback().await.unwrap();
    assert_eq!(passing.await.unwrap().deleted, 1);
    assert!(!reconcile_org(pool, org).await.unwrap().has_drift());
    db.finish().await;
}

/// The pass itself stops waiting at its limit, but only the database can end a statement that
/// still runs, and the file stays locked until it does.
#[tokio::test]
async fn a_statement_that_hangs_gives_the_file_back_soon_after_the_limit() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, asset) = one_to_go(pool).await;
    after_the_delete(pool, "SELECT pg_sleep(60)").await;

    let done = pass(pool, &NoopLegalHoldGuard, Duration::from_secs(1)).await;

    assert_eq!((done.failed, done.deleted), (1, 0));
    let deadline = Instant::now() + Duration::from_secs(10);
    while !is_free(pool, FILE, asset).await {
        assert!(
            Instant::now() < deadline,
            "the file is still locked long after the limit"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_file_versions WHERE asset_id = $1")
            .bind(asset)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(left, 2);
    assert!(!reconcile_org(pool, org).await.unwrap().has_drift());
    db.finish().await;
}

/// A hold is judged under the lock of its file. With no row to lock the answer could change at any
/// moment, so the pass must leave the file alone and not ask.
#[tokio::test]
async fn a_file_purged_in_between_is_left_without_another_hold_question() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, asset) = one_to_go(pool).await;
    let mut purge = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM workspace_assets WHERE id = $1 FOR UPDATE")
        .bind(asset)
        .execute(&mut *purge)
        .await
        .unwrap();
    let hold = Arc::new(Counting::default());
    let passing = tokio::spawn({
        let (pool, hold) = (pool.clone(), hold.clone());
        async move { pass(&pool, hold.as_ref(), Duration::from_secs(30)).await }
    });
    wait_for_the_pass(&mut purge, &passing).await;
    for sql in [
        "UPDATE workspace_assets SET current_file_version_id = NULL WHERE id = $1",
        "DELETE FROM workspace_file_versions WHERE asset_id = $1",
        "DELETE FROM workspace_assets WHERE id = $1",
    ] {
        sqlx::query(sql)
            .bind(asset)
            .execute(&mut *purge)
            .await
            .unwrap();
    }
    purge.commit().await.unwrap();

    let done = passing.await.unwrap();

    assert_eq!(done, FileVersionThinningReport::default());
    assert_eq!(
        hold.0.load(Ordering::SeqCst),
        1,
        "asked once while looking and not again without the row"
    );
    reconcile_org(pool, org).await.unwrap();
    db.finish().await;
}
