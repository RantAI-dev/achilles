#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The lock order of a permanent purge of document A against a `blob.reclaim` of a blob A uses.
//! PostgreSQL must never end one of them with `40P01`. The scripted round stops the reclaim
//! while it holds the blob row, queues the purge behind it, and lets it go on. A duplicate of a
//! document with pictures waits behind the same reclaim at its picture rows and copies only
//! those still there. The snapshot rows are written with SQL. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "support/purge_race.rs"]
mod purge_race;

use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_blobs::{
    BLOB_DELETE_OBJECT_JOB, BLOB_RECLAIM_JOB, BlobDeleteObjectHandler, BlobError, BlobQuotaGuard,
    BlobReclaimHandler, BoxFuture, schedule_blob_reclaim,
};
use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::StorageQuotaContributor;
use achilles_crdt::{CrdtDuplicateHook, CrdtPurgeHook};
use achilles_db::jobs::{
    DueJob, JobContext, JobRegistry, ScheduledJobHandler, run_due_jobs_for_org,
};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::storage::{Contributors, PgBlobQuotaGuard, PgUploadReservationReleaser};
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use purge_race::{MemStore, member, org, server_pool, wait_until_waiting};
use sqlx::postgres::PgConnectOptions;
use sqlx::{Connection, PgConnection, PgPool};
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use uuid::Uuid;

const BLOB_SIZE: i64 = 4_096;
/// Names the backends of the racing pool, so the deadlock count waits for them to exit.
const APPLICATION: &str = "purge-lock-order";
/// No side of a scripted round may take longer, so a hang fails instead of stalling the run.
const STEP_LIMIT: Duration = Duration::from_secs(30);
const RACE_TIME: Duration = Duration::from_secs(6);

/// Where a reclaim stops: it holds its blob row `FOR UPDATE` and has removed the blob's image
/// registrations, and has not deleted the row yet.
#[derive(Default)]
struct Gate {
    reached: Notify,
    open: Notify,
}

/// The product's quota guard, stopping at `gate` after it dropped the registrations.
struct PausingGuard {
    inner: PgBlobQuotaGuard,
    gate: Arc<Gate>,
}

impl BlobQuotaGuard for PausingGuard {
    fn reserve<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
        size_bytes: i64,
        ttl: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        self.inner.reserve(conn, org_id, blob_id, size_bytes, ttl)
    }

    fn release<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        self.inner.release(conn, org_id, blob_id)
    }

    fn extend<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        self.inner.extend(conn, org_id, blob_id)
    }

    fn has_reservation<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<bool, BlobError>> {
        self.inner.has_reservation(conn, org_id, blob_id)
    }

    fn drop_registrations<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            self.inner
                .drop_registrations(&mut *conn, org_id, blob_id)
                .await?;
            self.gate.reached.notify_one();
            self.gate.open.notified().await;
            Ok(())
        })
    }
}

fn quota_guard() -> PgBlobQuotaGuard {
    let contributors: Contributors =
        Arc::from(Vec::<Arc<dyn StorageQuotaContributor<PgConnection>>>::new());
    PgBlobQuotaGuard::new(u64::MAX, contributors)
}

struct World {
    db: TestDb,
    pool: PgPool,
    svc: WorkspaceService,
    objects: MemStore,
    org_id: Uuid,
    me: WorkspaceCaller,
}

async fn world() -> World {
    let db = TestDb::new().await;
    let pool = server_pool(&db, APPLICATION).await;
    let hooks = WorkspaceHooks::builder()
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_purge_hook(Arc::new(CrdtPurgeHook))
        .with_duplicate_hook(Arc::new(CrdtDuplicateHook::default()))
        .build()
        .unwrap();
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let svc = WorkspaceService::new(pool.clone(), perm, hooks);
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, OrgRole::Owner).await;
    let me = WorkspaceCaller {
        user_id: owner,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    };
    World {
        db,
        pool,
        svc,
        objects: MemStore::default(),
        org_id,
        me,
    }
}

impl World {
    /// A ready picture the caller uploaded, with its object in the store.
    async fn blob(&self) -> Uuid {
        let blob = Uuid::now_v7();
        let key = format!("blobs/{}/{blob}", self.org_id);
        self.objects.put(&key, b"object-bytes");
        sqlx::query(
            "INSERT INTO blobs (id, org_id, uploaded_by, sha256, size, content_type, \
             detected_type, filename, status, storage_key, expires_at, uploaded_at) \
             VALUES ($1, $2, $3, $4, $5, 'image/png', 'image/png', 'picture.png', 'ready', $6, \
             now() + interval '1 hour', now())",
        )
        .bind(blob)
        .bind(self.org_id)
        .bind(self.me.user_id)
        .bind(vec![0_u8; 32])
        .bind(BLOB_SIZE)
        .bind(&key)
        .execute(&self.pool)
        .await
        .unwrap();
        blob
    }

    async fn document(&self, title: &str) -> Uuid {
        self.asset(AssetKind::Doc, title).await
    }

    async fn asset(&self, kind: AssetKind, title: &str) -> Uuid {
        self.svc
            .create_asset(
                &self.me,
                CreateAssetInput {
                    kind,
                    title: title.to_owned(),
                    space_id: None,
                },
            )
            .await
            .unwrap()
            .id
    }

    /// Writes the snapshot, head and pins of `asset` with SQL, as a compaction that pinned
    /// every blob of `blobs` would leave them.
    async fn seed_snapshot(&self, asset: Uuid, blobs: &[Uuid]) {
        let payload = b"snapshot bytes".to_vec();
        let snapshot = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO crdt_snapshots (id, org_id, asset_id, generation, compacted_seq, kind, name, \
             size_bytes, sha256, compression, storage_backend, storage_key) \
             VALUES ($1, $2, $3, 1, 1, 'working', NULL, $4, $5, 'zstd', 'pg', NULL)",
        )
        .bind(snapshot)
        .bind(self.org_id)
        .bind(asset)
        .bind(payload.len() as i64)
        .bind(vec![7_u8; 32])
        .execute(&self.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO crdt_snapshot_payloads (id, org_id, asset_id, snapshot_id, payload) \
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(self.org_id)
        .bind(asset)
        .bind(snapshot)
        .bind(&payload)
        .execute(&self.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO crdt_heads (id, org_id, asset_id, generation, last_seq, compacted_seq, \
             current_snapshot_id, pending_count, pending_bytes, pending_since, dirty_since, \
             last_update_at, last_checkpoint_at, pins_incomplete, compaction_failures, \
             next_compaction_at, last_compacted_at) \
             VALUES ($1, $2, $3, 1, 1, 1, $4, 0, 0, NULL, NULL, now(), NULL, false, 0, NULL, NULL)",
        )
        .bind(Uuid::now_v7())
        .bind(self.org_id)
        .bind(asset)
        .bind(snapshot)
        .execute(&self.pool)
        .await
        .unwrap();
        for blob in blobs {
            sqlx::query(
                "INSERT INTO crdt_snapshot_blob_pins (id, org_id, asset_id, snapshot_id, blob_id) \
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(Uuid::now_v7())
            .bind(self.org_id)
            .bind(asset)
            .bind(snapshot)
            .bind(*blob)
            .execute(&self.pool)
            .await
            .unwrap();
        }
    }

    /// Document A, in Trash, pinning `blobs`; with `register`, each is also a picture on it.
    async fn doomed(&self, blobs: &[Uuid], register: bool) -> Uuid {
        let asset = self.document("Quarterly plan").await;
        self.seed_snapshot(asset, blobs).await;
        if register {
            for blob in blobs {
                sqlx::query(
                    "INSERT INTO workspace_asset_images \
                     (org_id, asset_id, blob_id, width, height, added_by) \
                     VALUES ($1, $2, $3, 32, 32, $4)",
                )
                .bind(self.org_id)
                .bind(asset)
                .bind(*blob)
                .bind(self.me.user_id)
                .execute(&self.pool)
                .await
                .unwrap();
            }
        }
        self.svc.trash_asset(&self.me, asset).await.unwrap();
        asset
    }

    /// One picture registration on `asset`, with the size a paste on a document leaves.
    async fn register(&self, asset: Uuid, blob: Uuid, width: i32, height: i32) {
        sqlx::query(
            "INSERT INTO workspace_asset_images \
             (org_id, asset_id, blob_id, width, height, added_by) \
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(self.org_id)
        .bind(asset)
        .bind(blob)
        .bind(width)
        .bind(height)
        .bind(self.me.user_id)
        .execute(&self.pool)
        .await
        .unwrap();
    }

    /// The due `blob.reclaim` of `blob`, scheduled as the product schedules it.
    async fn due_reclaim(&self, blob: Uuid) -> DueJob {
        let mut tx = self.pool.begin().await.unwrap();
        schedule_blob_reclaim(&mut tx, self.org_id, blob)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        self.latest_reclaim(blob).await
    }

    /// The pending reclaim of `blob` that waits the longest, which owns the grace period.
    async fn latest_reclaim(&self, blob: Uuid) -> DueJob {
        let id: Uuid = sqlx::query_scalar(
            "SELECT id FROM scheduled_jobs \
             WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2 \
             ORDER BY run_at DESC, id DESC LIMIT 1",
        )
        .bind(self.org_id)
        .bind(blob.to_string())
        .fetch_one(&self.pool)
        .await
        .unwrap();
        DueJob {
            id,
            org_id: self.org_id,
            kind: BLOB_RECLAIM_JOB.to_owned(),
            dedupe_key: None,
            payload: serde_json::json!({ "blobId": blob }),
            run_at_ms: 0,
            attempts: 0,
        }
    }

    /// Runs `job` in its own transaction, as the job runner does.
    fn reclaim(
        &self,
        job: DueJob,
        guard: Arc<dyn BlobQuotaGuard>,
    ) -> JoinHandle<Result<(), String>> {
        let pool = self.pool.clone();
        tokio::spawn(async move {
            let handler = BlobReclaimHandler::new().with_quota_guard(guard);
            let mut tx = pool.begin().await.map_err(|err| format!("{err:?}"))?;
            match handler.run(&mut tx, &job, &JobContext { now_ms: 0 }).await {
                Ok(()) => tx.commit().await.map_err(|err| format!("{err:?}")),
                Err(err) => Err(format!("{err:?}")),
            }
        })
    }

    fn purge(&self, asset: Uuid) -> JoinHandle<Result<(), String>> {
        let (svc, me) = (self.svc.clone(), self.me.clone());
        tokio::spawn(async move {
            svc.purge_asset(&me, asset)
                .await
                .map_err(|err| format!("{err:?}"))
        })
    }

    async fn count(&self, sql: &'static str, id: Uuid) -> i64 {
        sqlx::query_scalar(sql)
            .bind(id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn assert_nothing_left_of(&self, asset: Uuid) {
        for sql in [
            "SELECT count(*) FROM workspace_assets WHERE id = $1",
            "SELECT count(*) FROM workspace_asset_images WHERE asset_id = $1",
            "SELECT count(*) FROM crdt_heads WHERE asset_id = $1",
            "SELECT count(*) FROM crdt_updates WHERE asset_id = $1",
            "SELECT count(*) FROM crdt_snapshots WHERE asset_id = $1",
            "SELECT count(*) FROM crdt_snapshot_payloads WHERE asset_id = $1",
            "SELECT count(*) FROM crdt_snapshot_blob_pins WHERE asset_id = $1",
        ] {
            assert_eq!(self.count(sql, asset).await, 0, "{sql}");
        }
    }

    /// The picture registrations of `asset` as `(blob, width, height)`, in blob id order.
    async fn registrations(&self, asset: Uuid) -> Vec<(Uuid, i32, i32)> {
        sqlx::query_as(
            "SELECT blob_id, width, height FROM workspace_asset_images \
             WHERE org_id = $1 AND asset_id = $2 ORDER BY blob_id",
        )
        .bind(self.org_id)
        .bind(asset)
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    async fn blob_exists(&self, blob: Uuid) -> bool {
        self.count("SELECT count(*) FROM blobs WHERE id = $1", blob)
            .await
            == 1
    }

    async fn assert_counters_sound(&self) {
        let (active, trashed, reserved): (i64, i64, i64) = sqlx::query_as(
            "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
             FROM workspace_org_storage WHERE org_id = $1",
        )
        .bind(self.org_id)
        .fetch_one(&self.pool)
        .await
        .unwrap();
        assert!(active >= 0, "active_blob_bytes is negative: {active}");
        assert!(trashed >= 0, "trashed_blob_bytes is negative: {trashed}");
        let booked = self
            .count(
                "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM workspace_upload_reservations \
                 WHERE org_id = $1",
                self.org_id,
            )
            .await;
        assert_eq!(reserved, booked, "reserved_bytes and the booked leases");
    }

    /// Ends the racing pool and reads how many deadlocks PostgreSQL raised in this database. A
    /// retry hides a `40P01` from the caller, never from this counter. A backend hands its
    /// count over when it exits.
    async fn deadlocks(&self) -> i64 {
        self.pool.close().await;
        let url = std::env::var("TEST_DATABASE_URL").unwrap();
        let options = PgConnectOptions::from_str(&url)
            .unwrap()
            .database(self.db.db_name());
        let mut conn = PgConnection::connect_with(&options).await.unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        loop {
            let running: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity \
                 WHERE datname = current_database() AND application_name = $1",
            )
            .bind(APPLICATION)
            .fetch_one(&mut conn)
            .await
            .unwrap();
            if running == 0 {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "{running} backend(s) of the racing pool did not exit"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let count: i64 = sqlx::query_scalar(
            "SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()",
        )
        .fetch_one(&mut conn)
        .await
        .unwrap();
        conn.close().await.unwrap();
        count
    }
}

async fn finished<T>(task: JoinHandle<T>) -> T {
    tokio::time::timeout(STEP_LIMIT, task)
        .await
        .expect("a side of the race hangs")
        .unwrap()
}

/// Polls until a backend of this database waits on a lock another backend holds, so the
/// contender is provably queued before the holder releases. Fails after 15 s.
async fn wait_until_blocked(pool: &PgPool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    loop {
        let blocked: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity a \
             WHERE datname = current_database() AND pid <> pg_backend_pid() \
               AND wait_event_type = 'Lock' AND cardinality(pg_blocking_pids(a.pid)) > 0",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if blocked >= 1 {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "no backend waited on a held lock; saw {blocked}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// The two-way circle. A has a picture that it also pins. The reclaim has removed the picture's
/// registration and then looks at the pins, while the purge removes the pins and then, through
/// the asset row, the registrations.
#[tokio::test]
async fn a_reclaim_of_a_registered_picture_beside_a_purge_does_not_deadlock() {
    let world = world().await;
    let picture = world.blob().await;
    let doomed = world.doomed(&[picture], true).await;
    let job = world.due_reclaim(picture).await;

    let gate = Arc::new(Gate::default());
    let reclaiming = world.reclaim(
        job,
        Arc::new(PausingGuard {
            inner: quota_guard(),
            gate: Arc::clone(&gate),
        }),
    );
    tokio::time::timeout(STEP_LIMIT, gate.reached.notified())
        .await
        .expect("the reclaim reaches the gate");
    let purging = world.purge(doomed);
    wait_until_waiting(&world.pool, 1).await;
    gate.open.notify_one();

    let purged = finished(purging).await;
    let reclaimed = finished(reclaiming).await;
    if purged.is_ok() {
        world.assert_nothing_left_of(doomed).await;
        assert!(
            world.blob_exists(picture).await,
            "the pin kept the blob from the reclaim that ran beside the purge"
        );
        // The purge scheduled a reclaim of its own, and nothing references the blob now.
        let next = world.latest_reclaim(picture).await;
        finished(world.reclaim(next, Arc::new(quota_guard())))
            .await
            .unwrap();
        assert!(!world.blob_exists(picture).await, "the blob is left");
        let delete = JobRegistry::new()
            .register(Arc::new(BlobDeleteObjectHandler::new(Arc::new(
                world.objects.clone(),
            ))))
            .unwrap();
        run_due_jobs_for_org(
            &world.pool,
            &delete,
            world.org_id,
            Some(BLOB_DELETE_OBJECT_JOB),
            0,
            10,
        )
        .await
        .unwrap();
        assert!(
            !world
                .objects
                .has(&format!("blobs/{}/{picture}", world.org_id)),
            "the object is left"
        );
    }
    world.assert_counters_sound().await;

    let deadlocks = world.deadlocks().await;
    assert_eq!(
        (purged, reclaimed, deadlocks),
        (Ok(()), Ok(()), 0),
        "(purge, reclaim, deadlocks): no side may be ended with 40P01"
    );
    world.db.finish().await;
}

/// No script: rounds of purges and reclaims of the shared blobs at once, with the start of
/// the purge moved from round to round.
#[tokio::test]
async fn unscripted_purges_and_reclaims_never_deadlock() {
    let world = world().await;
    let started = std::time::Instant::now();
    let mut failures = Vec::new();
    let mut rounds = 0_u64;
    while rounds < 120 && started.elapsed() < RACE_TIME && failures.is_empty() {
        let mut shared = Vec::new();
        for _ in 0..4 {
            shared.push(world.blob().await);
        }
        let doomed = world.doomed(&shared, true).await;
        let mut jobs = Vec::new();
        for blob in &shared {
            jobs.push(world.due_reclaim(*blob).await);
        }

        let mut reclaiming = Vec::new();
        let purge_after = rounds % 5;
        let mut purging = None;
        for (index, job) in (0_u64..).zip(jobs) {
            if index == purge_after {
                purging = Some(world.purge(doomed));
            }
            reclaiming.push(world.reclaim(job, Arc::new(quota_guard())));
            tokio::time::sleep(Duration::from_millis(rounds % 3)).await;
        }
        let purging = purging.unwrap_or_else(|| world.purge(doomed));

        if let Err(err) = finished(purging).await {
            failures.push(format!("round {rounds}: purge: {err}"));
        }
        for reclaim in reclaiming {
            if let Err(err) = finished(reclaim).await {
                failures.push(format!("round {rounds}: reclaim: {err}"));
            }
        }
        world.assert_counters_sound().await;
        rounds += 1;
    }
    let missing: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM crdt_snapshot_blob_pins p \
         LEFT JOIN blobs b ON b.org_id = p.org_id AND b.id = p.blob_id WHERE b.id IS NULL",
    )
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(missing, 0, "a pinned blob is missing");

    let deadlocks = world.deadlocks().await;
    eprintln!("{rounds} rounds in {:?}", started.elapsed());
    assert_eq!(
        (failures, deadlocks),
        (Vec::new(), 0),
        "(failed sides, deadlocks) after {rounds} rounds: no side may be ended with 40P01"
    );
    world.db.finish().await;
}

/// A duplicate started while a reclaim holds a picture blob row and has dropped its
/// registrations waits at the picture rows. When the reclaim commits, the copy leaves that
/// picture out and keeps the other registration with its width and height.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_duplicate_waits_for_the_reclaim_of_a_picture_and_leaves_it_out() {
    let world = world().await;
    let reclaimed = world.blob().await;
    let kept = world.blob().await;
    let source = world.document("Pictures").await;
    world.register(source, reclaimed, 11, 22).await;
    world.register(source, kept, 33, 44).await;
    let job = world.due_reclaim(reclaimed).await;

    let gate = Arc::new(Gate::default());
    let reclaiming = world.reclaim(
        job,
        Arc::new(PausingGuard {
            inner: quota_guard(),
            gate: Arc::clone(&gate),
        }),
    );
    tokio::time::timeout(STEP_LIMIT, gate.reached.notified())
        .await
        .expect("the reclaim reaches the gate");

    let duplicating = tokio::spawn({
        let (svc, me) = (world.svc.clone(), world.me.clone());
        async move { svc.duplicate_asset(&me, source, None).await }
    });
    wait_until_blocked(&world.pool).await;
    gate.open.notify_one();

    let copy = finished(duplicating).await.expect("the duplicate copies");
    finished(reclaiming).await.unwrap();

    assert_eq!(world.registrations(copy.id).await, vec![(kept, 33, 44)]);
    assert_eq!(world.registrations(source).await, vec![(kept, 33, 44)]);
    assert!(
        !world.blob_exists(reclaimed).await,
        "the reclaimed blob is gone"
    );
    assert!(world.blob_exists(kept).await, "the kept blob stays");
    world.db.finish().await;
}

/// Without a reclaim, a duplicate of a Doc or a Slide copies every picture registration of its
/// source with the width and height it had there.
#[tokio::test]
async fn a_duplicate_copies_both_picture_registrations_with_their_sizes() {
    let world = world().await;
    for kind in [AssetKind::Doc, AssetKind::Slide] {
        let first = world.blob().await;
        let second = world.blob().await;
        let source = world.asset(kind, "Pictures").await;
        world.register(source, first, 10, 20).await;
        world.register(source, second, 30, 40).await;

        let copy = world
            .svc
            .duplicate_asset(&world.me, source, None)
            .await
            .expect("the duplicate copies");

        let mut expected = vec![(first, 10, 20), (second, 30, 40)];
        expected.sort();
        assert_eq!(world.registrations(copy.id).await, expected, "{kind:?}");
        assert_eq!(world.registrations(source).await, expected, "{kind:?}");
    }
    world.db.finish().await;
}
