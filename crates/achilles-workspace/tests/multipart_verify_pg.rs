#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Completing and verifying uploads in parts against the real quota guard: the ledger still equals
//! a recount after any mix of ends, and a failed thumbnail leaves a running upload its space.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_blobs::{
    BlobCleanupConfig, BlobCleanupDeps, BlobError, BlobService, BoxFuture, Caller, CompletedPart,
    MultipartState, NewMultipartUpload, ObjectStore, StoreError, StoredPart, VerifiedObject,
    VerifierConfig, VerifyStep, run_multipart_expiry_once,
};
use achilles_core::s3_config::S3Config;
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::storage::{PgBlobQuotaGuard, PgUploadReservationReleaser, reconcile_org};
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::PgPool;
use uuid::Uuid;

const LIMIT: u64 = 10_000;
const ETAG: &str = "\"abc123\"";

#[derive(Default)]
struct Bucket {
    /// Key to the size of the one part of its unfinished upload.
    uploads: HashMap<String, u64>,
    objects: HashMap<String, u64>,
    /// Keys whose parts S3 refuses to join.
    refused: HashSet<String>,
}

/// Uploads of one part each, with no bytes: only sizes are kept.
#[derive(Default)]
struct PartStore(Mutex<Bucket>);

impl ObjectStore for PartStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async move { Ok(self.0.lock().unwrap().objects.get(key).copied()) })
    }

    fn copy<'a>(&'a self, _from: &'a str, _to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async move {
            let length = self.0.lock().unwrap().objects.get(key).copied();
            Ok(VerifiedObject {
                length: length.ok_or(StoreError::Missing)?,
                sha256: [7; 32],
                prefix: Vec::new(),
                content_type: None,
                content_disposition: None,
            })
        })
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

    fn list_parts<'a>(
        &'a self,
        key: &'a str,
        _upload_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<StoredPart>, StoreError>> {
        Box::pin(async move {
            let size = self.0.lock().unwrap().uploads.get(key).copied();
            Ok(vec![StoredPart {
                part_number: 1,
                etag: ETAG.to_owned(),
                size: size.ok_or(StoreError::NoSuchUpload)?,
            }])
        })
    }

    fn complete_multipart<'a>(
        &'a self,
        key: &'a str,
        _upload_id: &'a str,
        _parts: &'a [CompletedPart],
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut bucket = self.0.lock().unwrap();
            if bucket.refused.contains(key) {
                return Err(StoreError::InvalidParts);
            }
            let size = bucket.uploads.remove(key);
            let size = size.ok_or(StoreError::NoSuchUpload)?;
            bucket.objects.insert(key.to_owned(), size);
            Ok(())
        })
    }

    fn abort_multipart<'a>(
        &'a self,
        key: &'a str,
        _upload_id: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.0.lock().unwrap().uploads.remove(key);
            Ok(())
        })
    }
}

struct Stage {
    db: TestDb,
    store: Arc<PartStore>,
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
        let store = Arc::new(PartStore::default());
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
                store: store.clone(),
                quota_guard: guard,
            },
            store,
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
}

/// Starts an upload and puts its one part in the store. Answers its id and key.
async fn start_sent(
    service: &BlobService,
    store: &PartStore,
    pool: &PgPool,
    me: &Caller,
    size: i64,
) -> Result<(Uuid, String), BlobError> {
    let file = NewMultipartUpload {
        filename: "Site survey.zip".to_owned(),
        content_type: "application/zip".to_owned(),
        size_bytes: size,
    };
    let id = service.start_multipart(me, file).await?.blob_id;
    let key: String =
        sqlx::query_scalar("SELECT storage_key FROM blob_multipart_uploads WHERE blob_id = $1")
            .bind(id)
            .fetch_one(pool)
            .await?;
    let size = u64::try_from(size).unwrap();
    store.0.lock().unwrap().uploads.insert(key.clone(), size);
    Ok((id, key))
}

fn one_part() -> [CompletedPart; 1] {
    [CompletedPart {
        part_number: 1,
        etag: ETAG.to_owned(),
    }]
}

/// The thumbnail route releases what it reserved when its commit fails. A caller who names a
/// running upload as the thumbnail must not free the space that upload still needs.
#[tokio::test]
async fn a_failed_thumbnail_keeps_the_reservation_of_a_running_upload() {
    let s = Stage::new().await;
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(s.pool().clone()));
    let hooks = WorkspaceHooks::builder()
        .with_storage_quota_bytes(LIMIT)
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .build()
        .unwrap();
    let workspace = WorkspaceService::new(s.pool().clone(), perm, hooks);
    let who = WorkspaceCaller {
        user_id: s.me.user_id,
        org_id: s.org,
        role: OrgRole::Member,
        request_id: None,
    };
    let fail_thumbnail = async |blob: Uuid| {
        let result = workspace
            .commit_thumbnail(&who, Uuid::now_v7(), Uuid::now_v7(), blob)
            .await;
        assert!(result.is_err(), "{result:?}");
    };

    let (id, _) = start_sent(&s.service, &s.store, s.pool(), &s.me, 6_000)
        .await
        .unwrap();
    fail_thumbnail(id).await;
    assert_eq!(s.reserved_bytes().await, 6_000, "while it is open");
    s.service
        .complete_multipart(&s.me, id, &one_part())
        .await
        .unwrap();
    fail_thumbnail(id).await;
    assert_eq!(s.reserved_bytes().await, 6_000, "while it is completing");
    assert_eq!(
        s.count("SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = 'blob.reclaim'")
            .await,
        0
    );
    let over = start_sent(&s.service, &s.store, s.pool(), &s.me, 4_001).await;
    assert!(
        matches!(over, Err(BlobError::StorageLimitReached)),
        "{over:?}"
    );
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

    fn pick<'a, T>(&mut self, from: &'a [T]) -> &'a T {
        &from[usize::try_from(self.below(from.len() as u64)).unwrap()]
    }
}

/// Starts, completes, verifier passes, aborts and expiry run in batches at once.
#[tokio::test]
async fn the_ledger_equals_the_recount_after_a_random_run() {
    let s = Stage::new().await;
    let mut rng = Rng(0x0041_2126);
    let mut uploads: Vec<(Uuid, String)> = Vec::new();

    for _ in 0..30 {
        let mut running = Vec::new();
        for _ in 0..4 {
            let choice = rng.below(8);
            let (service, me) = (s.service.clone(), s.me.clone());
            if choice < 3 || uploads.is_empty() {
                let size = i64::try_from(1 + rng.below(1_500)).unwrap();
                let (store, pool) = (s.store.clone(), s.pool().clone());
                running.push(tokio::spawn(async move {
                    start_sent(&service, &store, &pool, &me, size)
                        .await
                        .map(Some)
                }));
                continue;
            }
            let (id, key) = rng.pick(&uploads).clone();
            match choice {
                3 | 4 => {
                    if rng.below(4) == 0 {
                        s.store.0.lock().unwrap().refused.insert(key);
                    }
                    running.push(tokio::spawn(async move {
                        service
                            .complete_multipart(&me, id, &one_part())
                            .await
                            .map(|_| None)
                    }));
                }
                5 => running.push(tokio::spawn(async move {
                    service
                        .verify_next_upload(VerifierConfig::DEFAULT)
                        .await
                        .map(|_| None)
                })),
                6 => running.push(tokio::spawn(async move {
                    service.abort_multipart(&me, id).await.map(|()| None)
                })),
                _ => {
                    sqlx::query(
                        "UPDATE blob_multipart_uploads \
                         SET expires_at = now() - interval '1 minute' \
                         WHERE blob_id = $1 AND state = 'open'",
                    )
                    .bind(id)
                    .execute(s.pool())
                    .await
                    .unwrap();
                    let deps = s.deps.clone();
                    running.push(tokio::spawn(async move {
                        let report =
                            run_multipart_expiry_once(&deps, BlobCleanupConfig::DEFAULT).await?;
                        assert_eq!(report.failed, 0, "{report:?}");
                        Ok(None)
                    }));
                }
            }
        }
        for op in running {
            match op.await.unwrap() {
                Ok(Some(upload)) => uploads.push(upload),
                // A full quota, and an upload that has already ended, are ordinary here.
                Ok(None)
                | Err(
                    BlobError::StorageLimitReached
                    | BlobError::TooManyUploads
                    | BlobError::Conflict,
                ) => {}
                Err(other) => panic!("unexpected {other:?}"),
            }
        }
    }
    while let Some(step) = s
        .service
        .verify_next_upload(VerifierConfig::DEFAULT)
        .await
        .unwrap()
    {
        assert!(
            !matches!(step, VerifyStep::Retry | VerifyStep::Lost),
            "{step:?}"
        );
    }

    for state in [MultipartState::Ready, MultipartState::Aborted] {
        let seen: i64 =
            sqlx::query_scalar("SELECT count(*) FROM blob_multipart_uploads WHERE state = $1")
                .bind(match state {
                    MultipartState::Ready => "ready",
                    _ => "aborted",
                })
                .fetch_one(s.pool())
                .await
                .unwrap();
        assert!(seen > 0, "the run reached {state:?}");
    }
    assert!(
        s.count(
            "SELECT count(*) FROM blob_multipart_uploads WHERE org_id = $1 AND state = 'failed'"
        )
        .await
            > 0,
        "the run reached failed"
    );
    // What is still open, and what is ready and not yet attached, holds its whole size.
    let held = s
        .count(
            "SELECT COALESCE(SUM(b.size), 0)::bigint FROM blob_multipart_uploads u \
             JOIN blobs b ON b.org_id = u.org_id AND b.id = u.blob_id \
             WHERE u.org_id = $1 AND u.state IN ('open', 'ready')",
        )
        .await;
    assert_eq!(s.reserved_bytes().await, held);
    let outcome = reconcile_org(s.pool(), s.org).await.unwrap();
    assert!(!outcome.has_drift(), "{outcome:?}");
    s.db.finish().await;
}
