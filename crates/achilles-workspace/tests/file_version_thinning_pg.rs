#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Which locks a file version thinning pass holds, in which order and for how long, and what only
//! shows from inside its deleting transaction. The rest of what it deletes is tested in
//! `file_versions_pg` of achilles-server. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use achilles_blobs::{BlobService, Caller, S3ObjectStore};
use achilles_core::s3_config::S3Config;
use achilles_core::workspace_hooks::{
    BoxFuture, LegalHoldGuard, NoopLegalHoldGuard, StorageHookError,
};
use achilles_perm::PgPermissionService;
use achilles_workspace::WorkspaceError;
use achilles_workspace::files::{
    FileVersionThinningLimits, FileVersionThinningOutcome, FileVersionThinningReport,
    run_file_version_thinning_once,
};
use achilles_workspace::storage::{
    Contributors, PgBlobQuotaGuard, RefDelta, apply_ref_deltas, lock_org_storage, reconcile_org,
};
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

/// Some backend waits for a lock that this connection has.
const BEHIND_ME: &str = "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
     WHERE datname = current_database() AND pg_backend_pid() = ANY (pg_blocking_pids(pid)))";

/// Some backend waits for one that itself waits for a lock that this connection has.
const BEHIND_THE_PASS: &str = "SELECT EXISTS (SELECT 1 FROM pg_stat_activity p \
     JOIN pg_stat_activity q ON p.pid = ANY (pg_blocking_pids(q.pid)) \
     WHERE p.datname = current_database() AND pg_backend_pid() = ANY (pg_blocking_pids(p.pid)))";

/// Waits until `passing` waits for a lock that `holder` has.
async fn wait_for_the_pass<T>(
    holder: &mut Transaction<'static, Postgres>,
    passing: &JoinHandle<T>,
) {
    wait_until(holder, BEHIND_ME, passing).await;
}

/// Waits until `waiting` is true for `holder`, while `task` may not end. It asks on the holder's
/// connection, because the pool of a test is small.
async fn wait_until<T>(
    holder: &mut Transaction<'static, Postgres>,
    waiting: &'static str,
    task: &JoinHandle<T>,
) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        // A transaction sees the activity as it was at its first look, unless it asks anew.
        sqlx::query("SELECT pg_stat_clear_snapshot()")
            .execute(&mut **holder)
            .await
            .unwrap();
        let waits: bool = sqlx::query_scalar(waiting)
            .fetch_one(&mut **holder)
            .await
            .unwrap();
        if waits {
            return;
        }
        assert!(!task.is_finished(), "the task ended without waiting");
        assert!(Instant::now() < deadline, "the task never waited");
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

/// Holds nothing, and runs its SQL when it is asked under the lock of the file, which is the second
/// question, on the pass's own connection. `now()` there is the `now()` the versions are judged by.
struct UnderTheLock {
    sql: &'static str,
    asked: AtomicUsize,
}

impl UnderTheLock {
    fn run(sql: &'static str) -> Self {
        Self {
            sql,
            asked: AtomicUsize::new(0),
        }
    }
}

impl LegalHoldGuard<PgConnection> for UnderTheLock {
    fn held<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        _org_id: Uuid,
        _object_type: &'a str,
        _object_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        Box::pin(async move {
            if self.asked.fetch_add(1, Ordering::SeqCst) == 1 {
                let done = sqlx::query(self.sql).execute(conn).await.unwrap();
                assert_eq!(done.rows_affected(), 1);
            }
            Ok(Vec::new())
        })
    }
}

const FILE: &str = "SELECT 1 FROM workspace_assets WHERE id = $1 FOR UPDATE NOWAIT";
const ORG_STORAGE: &str = "SELECT 1 FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE NOWAIT";

/// Stops whoever runs it until the transaction of [`barrier`] ends.
const STOP: &str = "SELECT pg_advisory_xact_lock_shared(4711)";

async fn barrier(pool: &PgPool) -> Transaction<'static, Postgres> {
    let mut barrier = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(4711)")
        .execute(&mut *barrier)
        .await
        .unwrap();
    barrier
}

/// A pass in a task, with time enough under the lock to be stopped there.
fn passing(
    pool: &PgPool,
    hold: impl LegalHoldGuard<PgConnection> + 'static,
) -> JoinHandle<FileVersionThinningReport> {
    let pool = pool.clone();
    tokio::spawn(async move { pass(&pool, &hold, Duration::from_secs(30)).await })
}

/// The pass over all files that must end with an error, and soon.
async fn failed_pass(pool: &PgPool, hold: &dyn LegalHoldGuard<PgConnection>) -> WorkspaceError {
    let limits = FileVersionThinningLimits {
        lock_limit: Duration::from_secs(30),
        ..FileVersionThinningLimits::default()
    };
    let passing = run_file_version_thinning_once(pool, hold, &limits, None);
    tokio::time::timeout(Duration::from_secs(20), passing)
        .await
        .expect("the pass still waits")
        .expect_err("the pass must fail")
}

/// The versions of `asset` that are still there, ascending.
async fn numbers(pool: &PgPool, asset: Uuid) -> Vec<i32> {
    sqlx::query_scalar(
        "SELECT version_number FROM workspace_file_versions WHERE asset_id = $1 \
         ORDER BY version_number",
    )
    .bind(asset)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Every upload of an organization waits for its storage row, so a pass may not hold it while it
/// waits for the answer about a hold.
#[tokio::test]
async fn the_org_storage_row_is_free_while_the_hold_is_asked_under_the_file_lock() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, asset) = one_to_go(pool).await;
    let mut barrier = barrier(pool).await;
    let passing = passing(pool, UnderTheLock::run(STOP));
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

/// A version that was pinned after the pass listed it leaves nothing to delete, so the pass has no
/// number to change and may not queue behind the organization's uploads.
#[tokio::test]
async fn the_org_storage_row_stays_free_when_nothing_is_left_to_delete() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, asset) = one_to_go(pool).await;
    let mut pinning = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM workspace_assets WHERE id = $1 FOR UPDATE")
        .bind(asset)
        .execute(&mut *pinning)
        .await
        .unwrap();
    let mut uploading = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(org)
        .execute(&mut *uploading)
        .await
        .unwrap();
    let passing = passing(pool, NoopLegalHoldGuard);
    wait_for_the_pass(&mut pinning, &passing).await;

    sqlx::query(
        "UPDATE workspace_file_versions SET is_pinned = true \
         WHERE asset_id = $1 AND version_number = 1",
    )
    .bind(asset)
    .execute(&mut *pinning)
    .await
    .unwrap();
    pinning.commit().await.unwrap();

    // The storage row stays held, so a pass that asks for it does not end here.
    let done = tokio::time::timeout(Duration::from_secs(10), passing)
        .await
        .expect("the pass waits for the storage row")
        .unwrap();
    assert_eq!((done.deleted, done.held, done.failed), (0, 0, 0));
    assert_eq!(numbers(pool, asset).await, [1, 2]);
    uploading.rollback().await.unwrap();
    db.finish().await;
}

/// The upload service, with the storage ledger behind it. A cancel of a finished upload never
/// calls the store, so there is none at the address.
fn uploads(pool: &PgPool) -> BlobService {
    let config = S3Config {
        endpoint: "http://127.0.0.1:9".to_owned(),
        public_endpoint: "http://127.0.0.1:9".to_owned(),
        bucket: "harbour".to_owned(),
        region: "us-east-1".to_owned(),
        access_key_id: "test-key".to_owned(),
        secret_access_key: "test-secret".to_owned(),
        timeout: Duration::from_secs(5),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 1_000_000,
    };
    let contributors: Contributors = Arc::from(Vec::new());
    BlobService::new(
        pool.clone(),
        Arc::new(PgPermissionService::new(pool.clone())),
        Arc::new(S3ObjectStore::new(&config).unwrap()),
        config,
    )
    .with_quota_guard(Arc::new(PgBlobQuotaGuard::new(u64::MAX, contributors)))
}

/// Makes the owner of `asset` the uploader of the blob of its version 1, and returns both.
async fn uploaded_by_the_owner(pool: &PgPool, org: Uuid, asset: Uuid) -> (Caller, Uuid) {
    let (blob, user): (Uuid, Uuid) = sqlx::query_as(
        "UPDATE blobs b SET uploaded_by = a.owner_id \
         FROM workspace_file_versions v JOIN workspace_assets a ON a.id = v.asset_id \
         WHERE v.asset_id = $1 AND v.version_number = 1 AND b.id = v.blob_id \
         RETURNING b.id, a.owner_id",
    )
    .bind(asset)
    .fetch_one(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO permission_tuples \
             (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
         VALUES (gen_random_uuid(), $1, 'blob', $2, 'owner', 'user', $3)",
    )
    .bind(org)
    .bind(blob)
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let caller = Caller {
        org_id: org,
        user_id: user,
        is_guest: false,
        request_id: None,
    };
    (caller, blob)
}

/// A cancel holds the organization's storage row while its trial delete of the blob waits for the
/// version rows that refer to it. A pass that asks for the storage row only after its delete
/// closes the circle, and PostgreSQL ends one of the two.
#[tokio::test]
async fn a_cancel_of_an_old_versions_upload_during_the_delete_waits_and_both_end_well() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, asset) = one_to_go(pool).await;
    let (caller, blob) = uploaded_by_the_owner(pool, org, asset).await;
    let uploads = uploads(pool);
    after_the_delete(pool, STOP).await;
    let mut barrier = barrier(pool).await;
    let passing = passing(pool, NoopLegalHoldGuard);
    wait_for_the_pass(&mut barrier, &passing).await;
    let cancelling = tokio::spawn(async move { uploads.cancel(&caller, blob).await });
    wait_until(&mut barrier, BEHIND_THE_PASS, &cancelling).await;

    barrier.rollback().await.unwrap();
    let (done, cancelled) = (passing.await.unwrap(), cancelling.await.unwrap());

    assert_eq!(
        (done.failed, done.deleted),
        (0, 1),
        "the pass, next to a cancel that gave {cancelled:?}"
    );
    cancelled.unwrap();
    assert_eq!(numbers(pool, asset).await, [2]);
    let reclaims: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2",
    )
    .bind(org)
    .bind(blob.to_string())
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(reclaims, 1, "the cancel finds the reclaim of the pass");
    assert!(!reconcile_org(pool, org).await.unwrap().has_drift());
    db.finish().await;
}

/// Version 1 is far past the rule when the pass finds it, and `sql` moves it to the edge.
async fn goes_at_the_edge(sql: &'static str) {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, asset) = one_to_go(pool).await;

    let done = pass(pool, &UnderTheLock::run(sql), Duration::from_secs(30)).await;

    assert_eq!((done.failed, done.deleted), (0, 1));
    assert_eq!(numbers(pool, asset).await, [2]);
    assert!(!reconcile_org(pool, org).await.unwrap().has_drift());
    db.finish().await;
}

#[tokio::test]
async fn a_version_superseded_exactly_30_days_ago_goes() {
    goes_at_the_edge(
        "UPDATE workspace_file_versions SET superseded_at = now() - interval '30 days' \
         WHERE version_number = 1",
    )
    .await;
}

#[tokio::test]
async fn a_version_unpinned_exactly_24_hours_ago_goes() {
    goes_at_the_edge(
        "UPDATE workspace_file_versions SET unpinned_at = now() - interval '24 hours' \
         WHERE version_number = 1",
    )
    .await;
}

/// The counts of every blob of `org`, and its active and trashed bytes.
async fn ledger(conn: &mut PgConnection, org: Uuid) -> (Vec<(Uuid, i32, i32)>, (i64, i64)) {
    let refs = sqlx::query_as(
        "SELECT blob_id, live_ref_count, trashed_ref_count FROM workspace_blob_refs \
         WHERE org_id = $1 ORDER BY blob_id",
    )
    .bind(org)
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let bytes = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(org)
    .fetch_one(conn)
    .await
    .unwrap();
    (refs, bytes)
}

/// The live file keeps a live count on the blob, so the ledger would accept that the pass takes
/// one away. Only the look at Trash under the lock keeps the versions.
#[tokio::test]
async fn a_trashed_file_keeps_an_old_version_whose_blob_a_live_file_uses() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, asset) = one_to_go(pool).await;
    sqlx::raw_sql(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
             SELECT gen_random_uuid(), org_id, 'file', 'floor-plan-copy.jpg', owner_id \
             FROM workspace_assets; \
         INSERT INTO workspace_file_versions (id, org_id, asset_id, version_number, blob_id) \
             SELECT gen_random_uuid(), c.org_id, c.id, 1, v.blob_id \
             FROM workspace_assets c, workspace_file_versions v \
             WHERE c.title = 'floor-plan-copy.jpg' AND v.version_number = 1; \
         UPDATE workspace_assets a SET current_file_version_id = v.id \
             FROM workspace_file_versions v \
             WHERE v.asset_id = a.id AND a.title = 'floor-plan-copy.jpg'",
    )
    .execute(pool)
    .await
    .unwrap();
    reconcile_org(pool, org).await.unwrap();
    let mut trash = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM workspace_assets WHERE id = $1 FOR UPDATE")
        .bind(asset)
        .execute(&mut *trash)
        .await
        .unwrap();
    let passing = passing(pool, NoopLegalHoldGuard);
    wait_for_the_pass(&mut trash, &passing).await;
    sqlx::query(
        "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' \
         WHERE id = $1",
    )
    .bind(asset)
    .execute(&mut *trash)
    .await
    .unwrap();
    lock_org_storage(&mut trash, org).await.unwrap();
    let blobs: Vec<Uuid> =
        sqlx::query_scalar("SELECT blob_id FROM workspace_file_versions WHERE asset_id = $1")
            .bind(asset)
            .fetch_all(&mut *trash)
            .await
            .unwrap();
    let deltas = blobs.into_iter().map(|blob_id| RefDelta {
        blob_id,
        size_bytes: 200,
        live: -1,
        trashed: 1,
    });
    apply_ref_deltas(&mut trash, org, &deltas.collect::<Vec<_>>())
        .await
        .unwrap();
    let before = ledger(&mut trash, org).await;
    trash.commit().await.unwrap();

    assert_eq!(passing.await.unwrap(), FileVersionThinningReport::default());

    assert_eq!(numbers(pool, asset).await, [1, 2]);
    let mut conn = pool.acquire().await.unwrap();
    assert_eq!(ledger(&mut conn, org).await, before);
    drop(conn);
    assert!(!reconcile_org(pool, org).await.unwrap().has_drift());
    db.finish().await;
}

/// A migration can hold the table for long. A pass that waits for it keeps the pass lock, and then
/// no server gets its turn.
#[tokio::test]
async fn a_pass_that_cannot_list_the_files_gives_up_and_frees_its_lock() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (_, asset) = one_to_go(pool).await;
    let mut migration = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE workspace_file_versions IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *migration)
        .await
        .unwrap();

    let err = failed_pass(pool, &NoopLegalHoldGuard).await;

    let WorkspaceError::Database(err) = err else {
        panic!("not an error of the database: {err}");
    };
    let code = err.as_database_error().and_then(|err| err.code());
    assert_eq!(code.as_deref(), Some("55P03"), "{err}");
    let free: bool = sqlx::query_scalar(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('achilles_file_version_thinning', 0))",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(free, "the pass lock is still taken");
    migration.rollback().await.unwrap();
    assert_eq!(numbers(pool, asset).await, [1, 2]);
    db.finish().await;
}

/// Fifty more files beside the one of [`one_to_go`], each with an old version 1, a version 2 that
/// is still young enough to stay, and the current version 3. All use one blob.
async fn fifty_more(pool: &PgPool, org: Uuid) {
    sqlx::raw_sql(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
             SELECT gen_random_uuid(), org_id, 'file', 'site-photo-' || n || '.jpg', owner_id \
             FROM workspace_assets, generate_series(1, 50) n; \
         INSERT INTO workspace_file_versions \
                 (id, org_id, asset_id, version_number, blob_id, superseded_at) \
             SELECT gen_random_uuid(), a.org_id, a.id, n, b.blob_id, \
                 CASE n WHEN 1 THEN now() - interval '40 days' \
                        WHEN 2 THEN now() - interval '1 day' END \
             FROM workspace_assets a, generate_series(1, 3) n, \
                 (SELECT blob_id FROM workspace_file_versions WHERE version_number = 2) b \
             WHERE a.title LIKE 'site-photo-%'; \
         UPDATE workspace_assets a SET current_file_version_id = v.id \
             FROM workspace_file_versions v \
             WHERE v.asset_id = a.id AND v.version_number = 3",
    )
    .execute(pool)
    .await
    .unwrap();
    reconcile_org(pool, org).await.unwrap();
}

/// PostgreSQL frees the pass lock with its connection, so from then on another server may run a
/// pass too. This one ends before its next page of fifty files.
#[tokio::test]
async fn a_pass_that_loses_its_lock_ends_before_the_next_page() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, _) = one_to_go(pool).await;
    fifty_more(pool, org).await;
    let files: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM workspace_assets ORDER BY id")
        .fetch_all(pool)
        .await
        .unwrap();
    assert_eq!(files.len(), 51);
    let mut expected = Vec::new();
    for asset in &files {
        expected.push(numbers(pool, *asset).await);
    }
    for of_the_first_page in &mut expected[..50] {
        assert_eq!(of_the_first_page.remove(0), 1);
    }
    // While the first file is thinned. It waits until the connection is gone.
    let hold = UnderTheLock::run(
        "SELECT pg_terminate_backend(pid, 10000) FROM pg_locks \
         WHERE locktype = 'advisory' AND granted \
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    );

    failed_pass(pool, &hold).await;

    let mut left = Vec::new();
    for asset in &files {
        left.push(numbers(pool, *asset).await);
    }
    assert_eq!(left, expected);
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
    assert_eq!(numbers(pool, asset).await, [1, 2]);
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
