//! Fixtures of the thinning modules: files with old versions written by plain SQL, a ledger that
//! agrees with them, and a row lock that stops a pass in front of one file. Written before the
//! build; do not edit to make a test pass.

use std::ops::RangeInclusive;
use std::time::Duration;

use achilles_core::workspace_hooks::{LegalHoldGuard, NoopLegalHoldGuard};
use achilles_workspace::files::{
    FileVersionThinningCursor, FileVersionThinningLimits, FileVersionThinningOutcome,
    FileVersionThinningReport, run_file_version_thinning_once,
};
use achilles_workspace::storage::{RefDelta, apply_ref_deltas, lock_org_storage, reconcile_org};
use serde_json::Value;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use uuid::Uuid;

use crate::support;

/// One Drive file and who owns it.
#[derive(Clone, Copy)]
pub struct DriveFile {
    pub org: Uuid,
    pub owner: Uuid,
    pub asset: Uuid,
}

impl DriveFile {
    /// A file in an organization of its own.
    pub async fn new(pool: &PgPool) -> Self {
        let org = support::org(pool).await;
        let owner = support::member(pool, org).await;
        Self::in_org(pool, org, owner).await
    }

    pub async fn in_org(pool: &PgPool, org: Uuid, owner: Uuid) -> Self {
        let asset = support::file_asset(pool, org, owner).await;
        Self { org, owner, asset }
    }

    /// Another file of the same organization.
    pub async fn beside(&self, pool: &PgPool) -> Self {
        Self::in_org(pool, self.org, self.owner).await
    }

    /// Version `number` on a 200 byte blob of its own, never superseded.
    pub async fn version(&self, pool: &PgPool, number: i32) -> Uuid {
        support::version(pool, self.org, self.asset, number).await
    }

    /// Version `number`, which stopped being the current one `ago`.
    pub async fn old(&self, pool: &PgPool, number: i32, ago: &str) -> Uuid {
        let id = self.version(pool, number).await;
        superseded(pool, id, ago).await;
        id
    }

    /// Version `number`, made the current one.
    pub async fn current(&self, pool: &PgPool, number: i32) -> Uuid {
        let id = self.version(pool, number).await;
        support::point(pool, self.asset, Some(id)).await;
        id
    }

    /// The versions of `numbers`, all superseded `ago`, in one statement.
    pub async fn many(&self, pool: &PgPool, numbers: RangeInclusive<i32>, ago: &str) {
        let count = numbers.clone().count() as u64;
        let done = sqlx::query(
            "WITH new AS ( \
                 SELECT n, gen_random_uuid() AS id, gen_random_uuid() AS blob \
                 FROM generate_series($3::int, $4::int) n \
             ), stored AS ( \
                 INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, \
                     storage_key, detected_type, expires_at, uploaded_at) \
                 SELECT blob, $1, decode(repeat('00', 32), 'hex'), 200, 'image/jpeg', \
                     'photo.jpg', 'ready', 'blobs/' || $1 || '/' || blob, 'image/jpeg', \
                     now() + interval '1 hour', now() \
                 FROM new \
             ) \
             INSERT INTO workspace_file_versions \
                 (id, org_id, asset_id, version_number, blob_id, superseded_at) \
             SELECT id, $1, $2, n, blob, now() - $5::text::interval FROM new",
        )
        .bind(self.org)
        .bind(self.asset)
        .bind(numbers.start())
        .bind(numbers.end())
        .bind(ago)
        .execute(pool)
        .await
        .unwrap();
        assert_eq!(done.rows_affected(), count);
    }

    /// The numbers of the versions that are still there, ascending.
    pub async fn numbers(&self, pool: &PgPool) -> Vec<i32> {
        sqlx::query_scalar(
            "SELECT version_number FROM workspace_file_versions WHERE asset_id = $1 \
             ORDER BY version_number",
        )
        .bind(self.asset)
        .fetch_all(pool)
        .await
        .unwrap()
    }

    pub fn cursor(&self) -> FileVersionThinningCursor {
        FileVersionThinningCursor {
            org_id: self.org,
            asset_id: self.asset,
        }
    }
}

/// Versions 1 and 2 superseded forty days ago, and the current version 3: a pass deletes 1 and 2.
pub async fn two_to_go(pool: &PgPool) -> (DriveFile, [Uuid; 3]) {
    let file = DriveFile::new(pool).await;
    let ids = [
        file.old(pool, 1, "40 days").await,
        file.old(pool, 2, "40 days").await,
        file.current(pool, 3).await,
    ];
    settle(pool, file.org).await;
    (file, ids)
}

/// Sets `superseded_at` to `ago` before now, by the database's clock.
pub async fn superseded(pool: &PgPool, version: Uuid, ago: &str) {
    set_ago(
        pool,
        "UPDATE workspace_file_versions SET superseded_at = now() - $2::text::interval \
         WHERE id = $1",
        version,
        ago,
    )
    .await;
}

/// Unpinned `ago` before now.
pub async fn unpinned(pool: &PgPool, version: Uuid, ago: &str) {
    set_ago(
        pool,
        "UPDATE workspace_file_versions \
         SET is_pinned = false, unpinned_at = now() - $2::text::interval WHERE id = $1",
        version,
        ago,
    )
    .await;
}

async fn set_ago(pool: &PgPool, sql: &'static str, version: Uuid, ago: &str) {
    let done = sqlx::query(sql)
        .bind(version)
        .bind(ago)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(done.rows_affected(), 1);
}

pub async fn pinned(pool: &PgPool, version: Uuid) {
    let done = sqlx::query("UPDATE workspace_file_versions SET is_pinned = true WHERE id = $1")
        .bind(version)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(done.rows_affected(), 1);
}

/// A ready blob of `size` bytes.
pub async fn sized_blob(pool: &PgPool, org: Uuid, size: i64) -> Uuid {
    let id = Uuid::now_v7();
    sized_blob_as(pool, org, id, size).await;
    id
}

pub async fn sized_blob_as(pool: &PgPool, org: Uuid, id: Uuid, size: i64) {
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, \
             storage_key, detected_type, expires_at, uploaded_at) \
         VALUES ($1, $2, decode(repeat('00', 32), 'hex'), $3, 'image/jpeg', 'photo.jpg', \
             'ready', $4, 'image/jpeg', now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(size)
    .bind(format!("blobs/{org}/{id}"))
    .execute(pool)
    .await
    .unwrap();
}

/// Gives `version` its bytes and, optionally, its thumbnail.
pub async fn stored(pool: &PgPool, version: Uuid, blob: Uuid, thumbnail: Option<Uuid>) {
    let done = sqlx::query(
        "UPDATE workspace_file_versions SET blob_id = $2, thumbnail_blob_id = $3 WHERE id = $1",
    )
    .bind(version)
    .bind(blob)
    .bind(thumbnail)
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(done.rows_affected(), 1);
}

/// Builds the ledger of `org` from the rows the test wrote.
pub async fn settle(pool: &PgPool, org: Uuid) {
    reconcile_org(pool, org).await.unwrap();
}

/// The ledger and the refs rows are what a recount of the rows gives.
pub async fn assert_no_drift(pool: &PgPool, org: Uuid) {
    let outcome = reconcile_org(pool, org).await.unwrap();
    assert!(!outcome.has_drift(), "{outcome:?}");
}

/// The usual limits, but time enough under the locks for a test that is not about time.
pub fn patient_limits() -> FileVersionThinningLimits {
    FileVersionThinningLimits {
        lock_limit: Duration::from_secs(30),
        ..FileVersionThinningLimits::default()
    }
}

/// One pass with nothing held and [`patient_limits`], which must reach the end.
pub async fn thin(pool: &PgPool) -> FileVersionThinningReport {
    finished(thin_with(pool, &NoopLegalHoldGuard).await)
}

pub async fn thin_with(
    pool: &PgPool,
    hold: &dyn LegalHoldGuard<PgConnection>,
) -> FileVersionThinningOutcome {
    run_file_version_thinning_once(pool, hold, &patient_limits(), None)
        .await
        .unwrap()
}

/// One pass with nothing held, `limits` and a start.
pub async fn pass(
    pool: &PgPool,
    limits: &FileVersionThinningLimits,
    after: Option<FileVersionThinningCursor>,
) -> FileVersionThinningOutcome {
    run_file_version_thinning_once(pool, &NoopLegalHoldGuard, limits, after)
        .await
        .unwrap()
}

pub fn finished(outcome: FileVersionThinningOutcome) -> FileVersionThinningReport {
    match outcome {
        FileVersionThinningOutcome::Finished(report) => report,
        other => panic!("the pass did not finish: {other:?}"),
    }
}

/// A report with nothing held or failed.
pub fn report(files: u64, deleted: u64) -> FileVersionThinningReport {
    FileVersionThinningReport {
        files,
        deleted,
        held: 0,
        failed: 0,
    }
}

/// The blob ids of the `blob.reclaim` jobs of `org`, in the order they were written.
pub async fn reclaim_jobs(pool: &PgPool, org: Uuid) -> Vec<Uuid> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT payload->>'blobId' FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' ORDER BY id",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap();
    ids.iter().map(|id| id.parse().unwrap()).collect()
}

/// The live and trashed counts of a blob, `None` when it has no refs row.
pub async fn refs(pool: &PgPool, org: Uuid, blob: Uuid) -> Option<(i32, i32)> {
    sqlx::query_as(
        "SELECT live_ref_count, trashed_ref_count FROM workspace_blob_refs \
         WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .fetch_optional(pool)
    .await
    .unwrap()
}

/// `active_blob_bytes` and `trashed_blob_bytes`.
pub async fn ledger(pool: &PgPool, org: Uuid) -> (i64, i64) {
    sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes FROM workspace_org_storage \
         WHERE org_id = $1",
    )
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The thinning audit rows of `org` as `(file, metadata)`, oldest first.
pub async fn audits(pool: &PgPool, org: Uuid) -> Vec<(Uuid, Value)> {
    sqlx::query_as(
        "SELECT object_id, metadata FROM audit_logs \
         WHERE org_id = $1 AND action = 'workspace.file_versions_thinned' ORDER BY id",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Takes the references of `versions` out of the ledger, or moves them to Trash, as the server's
/// own writers do, on the caller's transaction.
pub async fn move_refs(
    conn: &mut PgConnection,
    org: Uuid,
    versions: &[Uuid],
    live: i32,
    trashed: i32,
) {
    lock_org_storage(&mut *conn, org).await.unwrap();
    let blobs: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT b.id, b.size FROM workspace_file_versions v \
         JOIN blobs b ON b.org_id = v.org_id \
             AND (b.id = v.blob_id OR b.id = v.thumbnail_blob_id) \
         WHERE v.id = ANY ($1)",
    )
    .bind(versions)
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let deltas: Vec<RefDelta> = blobs
        .into_iter()
        .map(|(blob_id, size_bytes)| RefDelta {
            blob_id,
            size_bytes,
            live,
            trashed,
        })
        .collect();
    apply_ref_deltas(conn, org, &deltas).await.unwrap();
}

async fn versions_of(conn: &mut PgConnection, file: DriveFile) -> Vec<Uuid> {
    sqlx::query_scalar("SELECT id FROM workspace_file_versions WHERE asset_id = $1")
        .bind(file.asset)
        .fetch_all(conn)
        .await
        .unwrap()
}

/// Moves `file` to Trash. The caller holds the asset row.
pub async fn trash(conn: &mut PgConnection, file: DriveFile) {
    let done = sqlx::query(
        "UPDATE workspace_assets \
         SET trashed_at = now(), purge_at = now() + interval '30 days', updated_at = now() \
         WHERE id = $1 AND trashed_at IS NULL",
    )
    .bind(file.asset)
    .execute(&mut *conn)
    .await
    .unwrap();
    assert_eq!(done.rows_affected(), 1);
    let ids = versions_of(conn, file).await;
    move_refs(conn, file.org, &ids, -1, 1).await;
}

/// Takes `file` out of Trash. The caller holds the asset row.
pub async fn restore(conn: &mut PgConnection, file: DriveFile) {
    let done = sqlx::query(
        "UPDATE workspace_assets SET trashed_at = NULL, purge_at = NULL, updated_at = now() \
         WHERE id = $1 AND trashed_at IS NOT NULL",
    )
    .bind(file.asset)
    .execute(&mut *conn)
    .await
    .unwrap();
    assert_eq!(done.rows_affected(), 1);
    let ids = versions_of(conn, file).await;
    move_refs(conn, file.org, &ids, 1, -1).await;
}

pub async fn join<T>(handle: JoinHandle<T>) -> T {
    tokio::time::timeout(Duration::from_secs(60), handle)
        .await
        .expect("the task ends")
        .expect("the task does not panic")
}

/// A transaction that holds the row of `file`, and its backend.
pub async fn hold_row(pool: &PgPool, file: DriveFile) -> (Transaction<'static, Postgres>, i32) {
    let mut holder = pool.begin().await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    sqlx::query("SELECT 1 FROM workspace_assets WHERE id = $1 FOR UPDATE")
        .bind(file.asset)
        .execute(&mut *holder)
        .await
        .unwrap();
    (holder, pid)
}

/// Waits until a backend waits for a lock that `pid` holds. `running` must not end first.
pub async fn wait_until_blocked_by<T>(
    pool: &PgPool,
    pid: i32,
    running: &mut Option<JoinHandle<T>>,
) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
             WHERE datname = current_database() AND $1 = ANY (pg_blocking_pids(pid)))",
        )
        .bind(pid)
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting {
            return;
        }
        if running.as_ref().is_some_and(JoinHandle::is_finished) {
            // A panic inside the task is reported as such.
            join(running.take().unwrap()).await;
            panic!("the task ended without waiting for the lock");
        }
        assert!(Instant::now() < deadline, "nothing waited for the lock");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// A pass that has chosen what to delete and waits for the row of a file, which the test holds.
pub struct Stopped {
    holder: Transaction<'static, Postgres>,
    passing: JoinHandle<FileVersionThinningOutcome>,
}

impl Stopped {
    /// Starts a pass while the row of `file` is held, and comes back once the pass waits for it.
    pub async fn before(pool: &PgPool, file: DriveFile) -> Self {
        let (holder, pid) = hold_row(pool, file).await;
        let mut passing = Some(tokio::spawn({
            let pool = pool.clone();
            async move { thin_with(&pool, &NoopLegalHoldGuard).await }
        }));
        wait_until_blocked_by(pool, pid, &mut passing).await;
        Self {
            holder,
            passing: passing.unwrap(),
        }
    }

    /// The transaction that holds the row: what it writes commits before the pass gets the row.
    pub fn conn(&mut self) -> &mut PgConnection {
        &mut self.holder
    }

    /// Commits the change and takes the report of the pass.
    pub async fn go(self) -> FileVersionThinningReport {
        self.holder.commit().await.unwrap();
        finished(join(self.passing).await)
    }
}
