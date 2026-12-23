//! What a test reads back from the tables, and the connection the races hold their locks on.

use std::time::{Duration, Instant};

use achilles_blobs::{BLOB_RECLAIM_JOB, BlobReclaimHandler};
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_server::storage_boot::quota_contributors;
use achilles_workspace::storage::PgBlobQuotaGuard;
use serde_json::Value;
use sqlx::{Connection, PgConnection};
use std::sync::Arc;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::world::World;

/// One version row, in the order of its number.
#[derive(Debug, PartialEq, Eq, sqlx::FromRow)]
pub struct Row {
    pub id: Uuid,
    pub version_number: i32,
    pub blob_id: Uuid,
    pub thumbnail_blob_id: Option<Uuid>,
    pub created_by: Option<Uuid>,
}

impl World {
    pub async fn versions(&self, asset: Uuid) -> Vec<Row> {
        sqlx::query_as(
            "SELECT id, version_number, blob_id, thumbnail_blob_id, created_by \
             FROM workspace_file_versions WHERE asset_id = $1 ORDER BY version_number",
        )
        .bind(asset)
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    /// The number of the version the file points at.
    pub async fn current(&self, asset: Uuid) -> i32 {
        sqlx::query_scalar(
            "SELECT v.version_number FROM workspace_assets a \
             JOIN workspace_file_versions v ON v.id = a.current_file_version_id WHERE a.id = $1",
        )
        .bind(asset)
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    /// `(active, trashed, reserved)` bytes of the organization.
    pub async fn ledger(&self) -> (i64, i64, i64) {
        sqlx::query_as(
            "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
             FROM workspace_org_storage WHERE org_id = $1",
        )
        .bind(self.org)
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    /// The `(live, trashed)` reference counts of a blob, `None` without a refs row.
    pub async fn refs(&self, blob: Uuid) -> Option<(i64, i64)> {
        sqlx::query_as(
            "SELECT live_ref_count::bigint, trashed_ref_count::bigint \
             FROM workspace_blob_refs WHERE blob_id = $1",
        )
        .bind(blob)
        .fetch_optional(&self.pool)
        .await
        .unwrap()
    }

    pub async fn count(&self, sql: &'static str, id: Uuid) -> i64 {
        sqlx::query_scalar(sql)
            .bind(id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    pub async fn reservations(&self, blob: Uuid) -> i64 {
        let sql = "SELECT count(*) FROM workspace_upload_reservations WHERE blob_id = $1";
        self.count(sql, blob).await
    }

    pub async fn blob_rows(&self, blob: Uuid) -> i64 {
        let sql = "SELECT count(*) FROM blobs WHERE id = $1";
        self.count(sql, blob).await
    }

    pub async fn reclaim_jobs(&self, blob: Uuid) -> i64 {
        let sql = "SELECT count(*) FROM scheduled_jobs \
                   WHERE kind = 'blob.reclaim' AND payload->>'blobId' = $1::text";
        self.count(sql, blob).await
    }

    /// The actor and metadata of every `workspace.file_version_created` row of one file.
    pub async fn version_audit(&self, asset: Uuid) -> Vec<(Option<Uuid>, Value)> {
        sqlx::query_as(
            "SELECT actor_id, metadata FROM audit_logs \
             WHERE action = 'workspace.file_version_created' AND object_type = 'asset' \
             AND object_id = $1 ORDER BY created_at, id",
        )
        .bind(asset)
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    /// Runs the reclaim jobs of the organization as if their day had passed.
    pub async fn run_reclaims(&self) {
        let guard = Arc::new(PgBlobQuotaGuard::new(self.limit, quota_contributors()));
        let handler = BlobReclaimHandler::new().with_quota_guard(guard);
        let registry = JobRegistry::new().register(Arc::new(handler)).unwrap();
        let kind = Some(BLOB_RECLAIM_JOB);
        let report = run_due_jobs_for_org(&self.pool, &registry, self.org, kind, 90_000, 20)
            .await
            .unwrap();
        assert_eq!((report.failed, report.retried), (0, 0));
    }

    /// A second connection that holds the rows `sql` locks until [`release`].
    pub async fn holding(&self, sql: &'static str, id: Uuid) -> PgConnection {
        let options = (*self.pool.connect_options()).clone();
        let mut conn = PgConnection::connect_with(&options).await.unwrap();
        sqlx::query("BEGIN").execute(&mut conn).await.unwrap();
        let held = sqlx::query(sql)
            .bind(id)
            .fetch_all(&mut conn)
            .await
            .unwrap();
        assert_eq!(held.len(), 1, "nothing to hold: {sql}");
        conn
    }

    pub async fn holding_asset(&self, asset: Uuid) -> PgConnection {
        let sql = "SELECT id FROM workspace_assets WHERE id = $1 FOR UPDATE";
        self.holding(sql, asset).await
    }

    pub async fn holding_storage(&self) -> PgConnection {
        let sql = "SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE";
        self.holding(sql, self.org).await
    }

    /// Returns once `waiters` backends of this database wait for a lock, so the next request
    /// queues behind them. `task`, the newest of them, must not finish without waiting.
    pub async fn queued<T>(&self, waiters: i64, task: &JoinHandle<T>) {
        let sql = "SELECT count(DISTINCT l.pid) FROM pg_locks l \
                   JOIN pg_stat_activity a ON a.pid = l.pid \
                   WHERE NOT l.granted AND a.datname = current_database()";
        // Under the request's 5 s lock wait, so a late release is a failure here and not a 503.
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let waiting: i64 = sqlx::query_scalar(sql).fetch_one(&self.pool).await.unwrap();
            if waiting >= waiters {
                return;
            }
            assert!(!task.is_finished(), "finished without waiting for a lock");
            assert!(Instant::now() < deadline, "{waiting} of {waiters} waiting");
            tokio::task::yield_now().await;
        }
    }
}

pub async fn release(mut holder: PgConnection) {
    sqlx::query("COMMIT").execute(&mut holder).await.unwrap();
}
