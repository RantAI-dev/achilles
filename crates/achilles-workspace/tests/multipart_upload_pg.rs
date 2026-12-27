#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Uploads in parts against the real quota guard: the whole size is reserved at the start, the
//! prune keeps it while the upload runs, and the ledger still equals a recount after any mix of
//! starts, aborts and expiry. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;
use std::time::Duration;

use achilles_blobs::{
    BlobCleanupConfig, BlobCleanupDeps, BlobError, BlobService, BoxFuture, Caller, MultipartUpload,
    NewBlob, NewMultipartUpload, ObjectStore, StoreError, VerifiedObject,
    run_multipart_expiry_once,
};
use achilles_core::s3_config::S3Config;
use achilles_perm::PgPermissionService;
use achilles_workspace::storage::{
    PgBlobQuotaGuard, prune_expired_committed, reconcile_org, retry_after_prune,
};
use pg::TestDb;
use sqlx::PgPool;
use uuid::Uuid;

const LIMIT: u64 = 10_000;

/// Starts and aborts uploads; nothing here sends a byte.
struct UploadStore;

impl ObjectStore for UploadStore {
    fn head<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async { Ok(None) })
    }

    fn copy<'a>(&'a self, _from: &'a str, _to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }

    fn read_verified<'a>(
        &'a self,
        _key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }

    fn delete<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }

    fn create_multipart<'a>(
        &'a self,
        _key: &'a str,
        _content_type: &'a str,
        _content_disposition: &'a str,
    ) -> BoxFuture<'a, Result<String, StoreError>> {
        Box::pin(async { Ok(Uuid::now_v7().to_string()) })
    }

    fn abort_multipart<'a>(
        &'a self,
        _key: &'a str,
        _upload_id: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }
}

struct Stage {
    db: TestDb,
    service: Arc<BlobService>,
    deps: BlobCleanupDeps,
    org: Uuid,
    me: Caller,
}

impl Stage {
    async fn new() -> Self {
        let db = TestDb::new().await;
        let pool = db.pool.clone();
        let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Parts Org')")
            .bind(org)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, 'Parts Member', 'test-hash', 'active')",
        )
        .bind(user)
        .execute(&pool)
        .await
        .unwrap();
        let guard = Arc::new(PgBlobQuotaGuard::new(LIMIT, Arc::from(Vec::new())));
        let store = Arc::new(UploadStore);
        let service = BlobService::new(
            pool.clone(),
            Arc::new(PgPermissionService::new(pool.clone())),
            store.clone(),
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
            service: Arc::new(service),
            deps: BlobCleanupDeps {
                pool,
                store,
                quota_guard: guard,
            },
            db,
            org,
            me: Caller {
                org_id: org,
                user_id: user,
                is_guest: false,
                request_id: None,
            },
        }
    }

    fn pool(&self) -> &PgPool {
        &self.db.pool
    }

    async fn count(&self, sql: &'static str) -> i64 {
        sqlx::query_scalar(sql)
            .bind(self.org)
            .fetch_one(self.pool())
            .await
            .unwrap()
    }

    async fn reserved_bytes(&self) -> i64 {
        self.count(
            "SELECT COALESCE((SELECT reserved_bytes FROM workspace_org_storage \
             WHERE org_id = $1), 0)",
        )
        .await
    }

    async fn run(&self, sql: &'static str, id: Uuid) {
        sqlx::query(sql)
            .bind(id)
            .execute(self.pool())
            .await
            .unwrap();
    }
}

fn file(size_bytes: i64) -> NewMultipartUpload {
    NewMultipartUpload {
        filename: "Site survey.zip".to_owned(),
        content_type: "application/zip".to_owned(),
        size_bytes,
    }
}

#[tokio::test]
async fn start_refuses_over_the_quota_and_leaves_no_row() {
    let s = Stage::new().await;
    s.service.start_multipart(&s.me, file(6_000)).await.unwrap();

    let refused = s.service.start_multipart(&s.me, file(4_001)).await;

    assert!(
        matches!(refused, Err(BlobError::StorageLimitReached)),
        "{refused:?}"
    );
    for sql in [
        "SELECT count(*) FROM blobs WHERE org_id = $1",
        "SELECT count(*) FROM blob_multipart_uploads WHERE org_id = $1",
        "SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1",
        "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'blob.created'",
    ] {
        assert_eq!(s.count(sql).await, 1, "{sql}");
    }
    assert_eq!(s.reserved_bytes().await, 6_000);
    s.service.start_multipart(&s.me, file(4_000)).await.unwrap();
    s.db.finish().await;
}

#[tokio::test]
async fn a_start_refused_for_space_can_be_tried_again_after_a_prune() {
    let s = Stage::new().await;
    let single = s
        .service
        .create_with_quota(
            &s.me,
            NewBlob {
                filename: "old.bin".to_owned(),
                content_type: "application/octet-stream".to_owned(),
                size_bytes: 6_000,
                sha256: "a".repeat(64),
            },
        )
        .await
        .unwrap()
        .blob
        .id;
    s.run(
        "UPDATE workspace_upload_reservations SET expires_at = now() - interval '1 minute' \
         WHERE blob_id = $1",
        single,
    )
    .await;

    let upload: MultipartUpload =
        retry_after_prune(s.pool(), s.org, "test.multipart.start", || {
            s.service.start_multipart(&s.me, file(6_000))
        })
        .await
        .unwrap();

    assert_eq!(upload.size_bytes, 6_000);
    assert_eq!(
        s.count("SELECT count(*) FROM blob_multipart_uploads WHERE org_id = $1")
            .await,
        1
    );
    assert_eq!(s.reserved_bytes().await, 6_000);
    s.db.finish().await;
}

#[tokio::test]
async fn prune_keeps_the_reservation_of_a_running_upload_past_an_hour() {
    let s = Stage::new().await;
    let id = s
        .service
        .start_multipart(&s.me, file(5_000))
        .await
        .unwrap()
        .blob_id;
    // As after an outage longer than the hour an `extend` gives.
    s.run(
        "UPDATE workspace_upload_reservations SET expires_at = now() - interval '61 minutes' \
         WHERE blob_id = $1",
        id,
    )
    .await;

    let pruned = prune_expired_committed(s.pool(), s.org).await.unwrap();

    assert_eq!(pruned.released_bytes, 0);
    assert_eq!(s.reserved_bytes().await, 5_000);
    s.service.abort_multipart(&s.me, id).await.unwrap();
    assert_eq!(s.reserved_bytes().await, 0);
    assert!(!reconcile_org(s.pool(), s.org).await.unwrap().has_drift());
    s.db.finish().await;
}

/// splitmix64: the same run for the same seed on every machine.
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        (z ^ (z >> 31)) % n
    }
}

#[tokio::test]
async fn the_ledger_equals_the_recount_after_a_random_run_of_start_abort_and_expiry() {
    let s = Stage::new().await;
    let mut rng = Rng(0x0041_2112);
    let mut ids: Vec<Uuid> = Vec::new();
    let mut refused = 0;

    for _ in 0..25 {
        let mut running = Vec::new();
        for _ in 0..4 {
            let choice = rng.below(4);
            if choice < 2 || ids.is_empty() {
                let size = i64::try_from(1 + rng.below(3_000)).unwrap();
                let (service, me) = (s.service.clone(), s.me.clone());
                running.push(tokio::spawn(async move {
                    service.start_multipart(&me, file(size)).await.map(Some)
                }));
                continue;
            }
            let id = ids[usize::try_from(rng.below(ids.len() as u64)).unwrap()];
            if choice == 2 {
                let (service, me) = (s.service.clone(), s.me.clone());
                running.push(tokio::spawn(async move {
                    service.abort_multipart(&me, id).await.map(|()| None)
                }));
            } else {
                s.run(
                    "UPDATE blob_multipart_uploads SET expires_at = now() - interval '1 minute' \
                     WHERE blob_id = $1 AND state = 'open'",
                    id,
                )
                .await;
                let deps = s.deps.clone();
                running.push(tokio::spawn(async move {
                    run_multipart_expiry_once(&deps, BlobCleanupConfig::DEFAULT)
                        .await
                        .map(|report| {
                            assert_eq!(report.failed, 0, "{report:?}");
                            None
                        })
                }));
            }
        }
        for op in running {
            match op.await.unwrap() {
                Ok(Some(upload)) => ids.push(upload.blob_id),
                Ok(None) => {}
                Err(BlobError::StorageLimitReached | BlobError::TooManyUploads) => refused += 1,
                Err(other) => panic!("unexpected {other:?}"),
            }
        }
    }

    let open = s
        .count(
            "SELECT COALESCE(SUM(b.size), 0)::bigint FROM blob_multipart_uploads u \
             JOIN blobs b ON b.org_id = u.org_id AND b.id = u.blob_id \
             WHERE u.org_id = $1 AND u.state = 'open'",
        )
        .await;
    assert!(refused > 0, "the run met the limit");
    assert!(
        s.count(
            "SELECT count(*) FROM blob_multipart_uploads WHERE org_id = $1 AND state = 'aborted'"
        )
        .await
            > 0
    );
    assert_eq!(s.reserved_bytes().await, open);
    let outcome = reconcile_org(s.pool(), s.org).await.unwrap();
    assert!(!outcome.has_drift(), "{outcome:?}");
    s.db.finish().await;
}
