#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for `achilles-blobs` (`--features pg-tests`).
//! Uses an in-process fake `ObjectStore` and a per-test migrated PostgreSQL database.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_audit::{Actor, ActorType, AuditContext};
use achilles_blobs::{
    BlobError, BlobService, BlobStatus, BoxFuture, Caller, NewBlob, ObjectStore, StoreError,
    VerifiedObject, content_disposition, staging_key,
};
use achilles_core::request_id::RequestId;
use achilles_core::s3_config::S3Config;
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermissionService, PgPermissionService, PgTupleWriter, Relation,
    Subject, SubjectType, Tuple, TupleSubject, Userset,
};
use pg::TestDb;
use sha2_011::{Digest, Sha256};
use tokio::sync::Barrier;
use uuid::Uuid;

#[derive(Clone, Debug)]
struct FakeObject {
    bytes: Vec<u8>,
    content_type: Option<String>,
    content_disposition: Option<String>,
}

#[derive(Default)]
struct FakeState {
    objects: HashMap<String, FakeObject>,
    deletes: Vec<String>,
    head_calls: usize,
    copy_calls: usize,
    read_calls: usize,
    fail_head: Option<StoreError>,
    fail_copy: Option<StoreError>,
    fail_read: Option<StoreError>,
    copy_delay: Duration,
    copy_barrier: Option<Arc<Barrier>>,
}

#[derive(Clone, Default)]
struct FakeStore {
    state: Arc<Mutex<FakeState>>,
}

impl FakeStore {
    fn put(&self, key: &str, bytes: &[u8], content_type: &str, filename: &str) {
        self.state.lock().unwrap().objects.insert(
            key.to_owned(),
            FakeObject {
                bytes: bytes.to_vec(),
                content_type: Some(content_type.to_owned()),
                content_disposition: Some(content_disposition(filename)),
            },
        );
    }

    fn keys(&self) -> Vec<String> {
        let mut keys: Vec<String> = self.state.lock().unwrap().objects.keys().cloned().collect();
        keys.sort();
        keys
    }

    fn deletes(&self) -> Vec<String> {
        self.state.lock().unwrap().deletes.clone()
    }

    fn s3_calls(&self) -> (usize, usize, usize) {
        let g = self.state.lock().unwrap();
        (g.head_calls, g.copy_calls, g.read_calls)
    }
}

impl ObjectStore for FakeStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async move {
            let mut g = self.state.lock().unwrap();
            g.head_calls += 1;
            if let Some(err) = g.fail_head.clone() {
                return Err(err);
            }
            Ok(g.objects.get(key).map(|obj| obj.bytes.len() as u64))
        })
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let (barrier, delay) = {
                let mut g = self.state.lock().unwrap();
                g.copy_calls += 1;
                if let Some(err) = g.fail_copy.clone() {
                    return Err(err);
                }
                (g.copy_barrier.clone(), g.copy_delay)
            };
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            if let Some(b) = barrier {
                b.wait().await;
            }
            let mut g = self.state.lock().unwrap();
            let Some(src) = g.objects.get(from).cloned() else {
                return Err(StoreError::Missing);
            };
            g.objects.insert(to.to_owned(), src);
            Ok(())
        })
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async move {
            let mut g = self.state.lock().unwrap();
            g.read_calls += 1;
            if let Some(err) = g.fail_read.clone() {
                return Err(err);
            }
            let Some(obj) = g.objects.get(key) else {
                return Err(StoreError::Missing);
            };
            let limit = usize::try_from(max_bytes.saturating_add(1)).unwrap_or(usize::MAX);
            let taken = &obj.bytes[..obj.bytes.len().min(limit)];
            let digest: [u8; 32] = Sha256::digest(taken).into();
            Ok(VerifiedObject {
                length: taken.len() as u64,
                sha256: digest,
                content_type: obj.content_type.clone(),
                content_disposition: obj.content_disposition.clone(),
            })
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut g = self.state.lock().unwrap();
            g.deletes.push(key.to_owned());
            g.objects.remove(key);
            Ok(())
        })
    }
}

struct Fixture {
    db: TestDb,
    perm: Arc<PgPermissionService>,
    store: Arc<FakeStore>,
    service: BlobService,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_timeout(Duration::from_secs(30)).await
    }

    async fn with_timeout(timeout: Duration) -> Self {
        let db = TestDb::new().await;
        let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
        let store = Arc::new(FakeStore::default());
        let service = BlobService::new(
            db.pool.clone(),
            perm.clone(),
            store.clone(),
            S3Config {
                endpoint: "http://s3.internal:8333".to_owned(),
                public_endpoint: "https://blobs.example.test".to_owned(),
                bucket: "achilles-test".to_owned(),
                region: "us-east-1".to_owned(),
                access_key_id: "test-key".to_owned(),
                secret_access_key: "test-secret".to_owned(),
                timeout,
                upload_ttl: Duration::from_secs(900),
                download_ttl: Duration::from_secs(300),
                max_size_bytes: 26_214_400,
            },
        );
        Self {
            db,
            perm,
            store,
            service,
        }
    }

    async fn create_org(&self, name: &str) -> Uuid {
        let org_id = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
            .bind(org_id)
            .bind(name)
            .execute(&self.db.pool)
            .await
            .unwrap();
        org_id
    }

    async fn create_user(&self, org_id: Uuid, role: &str) -> Uuid {
        let user_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) VALUES ($1, 'Test User', '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
        )
        .bind(user_id)
        .execute(&self.db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(org_id)
            .bind(user_id)
            .bind(role)
            .execute(&self.db.pool)
            .await
            .unwrap();
        user_id
    }

    async fn finish(self) {
        self.db.finish().await;
    }
}

fn caller(org_id: Uuid, user_id: Uuid, is_guest: bool) -> Caller {
    Caller {
        org_id,
        user_id,
        is_guest,
        request_id: Some(RequestId::from_header(Some("req-blob-pg-test"))),
    }
}

fn new_blob(filename: &str, content_type: &str, bytes: &[u8]) -> NewBlob {
    NewBlob {
        filename: filename.to_owned(),
        content_type: content_type.to_owned(),
        size_bytes: i64::try_from(bytes.len()).unwrap(),
        sha256: hex::encode(Sha256::digest(bytes)),
    }
}

#[tokio::test]
async fn create_writes_row_tuples_and_audit_atomically() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org A").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let data = b"hello world";

    let created = f
        .service
        .create(&me, new_blob("  notes.txt ", "Text/Plain", data))
        .await
        .unwrap();
    assert_eq!(created.blob.status, BlobStatus::Pending);
    assert_eq!(created.blob.filename, "notes.txt");
    assert_eq!(created.blob.content_type, "text/plain");
    assert_eq!(created.blob.size_bytes, 11);
    assert!(created.blob.uploaded_at.is_none());
    assert_eq!(created.upload.expires_at, created.blob.expires_at);
    assert!(created.upload.url.starts_with(&format!(
        "https://blobs.example.test/achilles-test/uploads/{org_id}/{}",
        created.blob.id
    )));
    assert_eq!(created.upload.headers.len(), 3);
    assert_eq!(created.upload.headers[0].0, "Content-Type");
    assert_eq!(created.upload.headers[1].0, "Content-Disposition");
    assert_eq!(created.upload.headers[2].0, "x-amz-checksum-sha256");

    let blob_count: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
        .bind(created.blob.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(blob_count, 1);

    let owner = Subject::new(SubjectType::User, user_id).unwrap();
    let blob_ref = ObjectRef::new(ObjectType::new("blob").unwrap(), created.blob.id).unwrap();
    assert!(
        f.perm
            .check(
                OrgId::new(org_id).unwrap(),
                &owner,
                &Relation::new("owner").unwrap(),
                &blob_ref
            )
            .await
            .unwrap()
    );
    assert!(
        f.perm
            .check(
                OrgId::new(org_id).unwrap(),
                &owner,
                &Relation::new("viewer").unwrap(),
                &blob_ref
            )
            .await
            .unwrap()
    );

    let audits: Vec<String> =
        sqlx::query_scalar("SELECT action FROM audit_logs WHERE object_id = $1 ORDER BY action")
            .bind(created.blob.id)
            .fetch_all(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(
        audits,
        vec!["blob.created", "permission.granted", "permission.granted"]
    );
    f.finish().await;
}

#[tokio::test]
async fn cross_org_access_and_ungranted_users_are_rejected() {
    let f = Fixture::new().await;
    let org_a = f.create_org("Org A").await;
    let org_b = f.create_org("Org B").await;
    let owner_a = f.create_user(org_a, "member").await;
    let peer_a = f.create_user(org_a, "owner").await;
    let stranger_b = f.create_user(org_b, "owner").await;

    let data = b"secret bytes";
    let created = f
        .service
        .create(
            &caller(org_a, owner_a, false),
            new_blob("doc.pdf", "application/pdf", data),
        )
        .await
        .unwrap();

    // Cross-org id is NotFound on every method.
    let foreign = caller(org_b, stranger_b, false);
    assert!(matches!(
        f.service.get(&foreign, created.blob.id).await,
        Err(BlobError::NotFound)
    ));
    assert!(matches!(
        f.service.complete(&foreign, created.blob.id).await,
        Err(BlobError::NotFound)
    ));
    assert!(matches!(
        f.service.download(&foreign, created.blob.id).await,
        Err(BlobError::NotFound)
    ));

    // Same-org user without tuples (even org owner) is Denied.
    let ungranted = caller(org_a, peer_a, false);
    assert!(matches!(
        f.service.get(&ungranted, created.blob.id).await,
        Err(BlobError::Denied)
    ));
    assert!(matches!(
        f.service.complete(&ungranted, created.blob.id).await,
        Err(BlobError::Denied)
    ));
    assert!(matches!(
        f.service.download(&ungranted, created.blob.id).await,
        Err(BlobError::Denied)
    ));

    f.finish().await;
}

#[tokio::test]
async fn guest_isolation_and_direct_grant() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let owner_id = f.create_user(org_id, "member").await;
    let member_id = f.create_user(org_id, "member").await;
    let guest_id = f.create_user(org_id, "guest").await;

    let data = b"guest test";
    let owner = caller(org_id, owner_id, false);
    let created = f
        .service
        .create(&owner, new_blob("file.txt", "text/plain", data))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, created.blob.id),
        data,
        "text/plain",
        "file.txt",
    );
    f.service.complete(&owner, created.blob.id).await.unwrap();

    // Put both member and guest in channel C, and grant blob viewer to channel:C#member.
    let channel_id = Uuid::now_v7();
    let channel = ObjectRef::new(ObjectType::new("channel").unwrap(), channel_id).unwrap();
    let blob_ref = ObjectRef::new(ObjectType::new("blob").unwrap(), created.blob.id).unwrap();
    let member_rel = Relation::new("member").unwrap();
    let viewer_rel = Relation::new("viewer").unwrap();
    let ctx = AuditContext {
        actor: Actor::new(ActorType::User, owner_id).unwrap(),
        request_id: None,
    };
    let mut tx = f.db.pool.begin().await.unwrap();
    PgTupleWriter::write(
        &mut tx,
        OrgId::new(org_id).unwrap(),
        &ctx,
        &[
            Tuple {
                object: channel.clone(),
                relation: member_rel.clone(),
                subject: TupleSubject::Subject(Subject::new(SubjectType::User, member_id).unwrap()),
            },
            Tuple {
                object: channel.clone(),
                relation: member_rel.clone(),
                subject: TupleSubject::Subject(Subject::new(SubjectType::Guest, guest_id).unwrap()),
            },
            Tuple {
                object: blob_ref.clone(),
                relation: viewer_rel.clone(),
                subject: TupleSubject::Userset(Userset {
                    object: channel,
                    relation: member_rel,
                }),
            },
        ],
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    assert!(
        f.service
            .get(&caller(org_id, member_id, false), created.blob.id)
            .await
            .is_ok()
    );
    let guest_caller = caller(org_id, guest_id, true);
    assert!(matches!(
        f.service.get(&guest_caller, created.blob.id).await,
        Err(BlobError::Denied)
    ));
    assert!(matches!(
        f.service.download(&guest_caller, created.blob.id).await,
        Err(BlobError::Denied)
    ));

    // Direct viewer tuple allows guest to read and download, not complete.
    let mut tx = f.db.pool.begin().await.unwrap();
    PgTupleWriter::write(
        &mut tx,
        OrgId::new(org_id).unwrap(),
        &ctx,
        &[Tuple {
            object: blob_ref,
            relation: viewer_rel,
            subject: TupleSubject::Subject(Subject::new(SubjectType::Guest, guest_id).unwrap()),
        }],
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    assert!(f.service.get(&guest_caller, created.blob.id).await.is_ok());
    assert!(
        f.service
            .download(&guest_caller, created.blob.id)
            .await
            .is_ok()
    );
    assert!(matches!(
        f.service.complete(&guest_caller, created.blob.id).await,
        Err(BlobError::Denied)
    ));

    // Guest can also create and own its own blob.
    let guest_created = f
        .service
        .create(&guest_caller, new_blob("g.txt", "text/plain", data))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, guest_created.blob.id),
        data,
        "text/plain",
        "g.txt",
    );
    let ready = f
        .service
        .complete(&guest_caller, guest_created.blob.id)
        .await
        .unwrap();
    assert_eq!(ready.status, BlobStatus::Ready);

    f.finish().await;
}

#[tokio::test]
async fn complete_success_and_concurrent_completes_emit_one_audit_and_clean_loser_key() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let data = b"concurrent payload";

    let created = f
        .service
        .create(&me, new_blob("race.bin", "application/octet-stream", data))
        .await
        .unwrap();
    let stage = staging_key(org_id, created.blob.id);
    f.store
        .put(&stage, data, "application/octet-stream", "race.bin");

    // Synchronize both completes after COPY so both create their own final key before UPDATE.
    f.store.state.lock().unwrap().copy_barrier = Some(Arc::new(Barrier::new(2)));

    let (res_a, res_b) = tokio::join!(
        f.service.complete(&me, created.blob.id),
        f.service.complete(&me, created.blob.id)
    );
    let blob_a = res_a.unwrap();
    let blob_b = res_b.unwrap();
    assert_eq!(blob_a.status, BlobStatus::Ready);
    assert_eq!(blob_a, blob_b);

    let uploaded_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE object_id = $1 AND action = 'blob.uploaded'",
    )
    .bind(created.blob.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(uploaded_audits, 1);

    let db_storage_key: String = sqlx::query_scalar("SELECT storage_key FROM blobs WHERE id = $1")
        .bind(created.blob.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert!(db_storage_key.starts_with(&format!("blobs/{org_id}/{}/", created.blob.id)));
    assert_eq!(f.store.keys(), vec![db_storage_key.clone()]);

    // Staging was deleted and the loser's final key was deleted as well.
    let deletes = f.store.deletes();
    assert!(deletes.contains(&stage), "{deletes:?}");
    assert_eq!(deletes.len(), 2, "staging + loser final key: {deletes:?}");

    // Completing an already-ready blob returns it with zero S3 calls and zero extra audits.
    let calls_before = f.store.s3_calls();
    let again = f.service.complete(&me, created.blob.id).await.unwrap();
    assert_eq!(again, blob_a);
    assert_eq!(f.store.s3_calls(), calls_before);

    // Download issues URL and writes blob.download_issued.
    let dl = f.service.download(&me, created.blob.id).await.unwrap();
    assert!(dl.download.url.contains(&db_storage_key));
    let dl_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE object_id = $1 AND action = 'blob.download_issued'",
    )
    .bind(created.blob.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(dl_audits, 1);

    f.finish().await;
}

#[tokio::test]
async fn expired_pending_and_mismatches_return_conflict_and_stay_pending() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    // Download while pending is Conflict.
    let data = b"expected bytes";
    let created = f
        .service
        .create(&me, new_blob("test.txt", "text/plain", data))
        .await
        .unwrap();
    assert!(matches!(
        f.service.download(&me, created.blob.id).await,
        Err(BlobError::Conflict)
    ));

    // Size mismatch on HEAD -> Conflict, stays pending.
    let stage = staging_key(org_id, created.blob.id);
    f.store.put(&stage, b"short", "text/plain", "test.txt");
    assert!(matches!(
        f.service.complete(&me, created.blob.id).await,
        Err(BlobError::Conflict)
    ));

    // Hash mismatch (same length) -> Conflict, final key deleted, stays pending.
    f.store
        .put(&stage, b"WRONG___BYTES!", "text/plain", "test.txt");
    assert!(matches!(
        f.service.complete(&me, created.blob.id).await,
        Err(BlobError::Conflict)
    ));
    assert_eq!(f.store.keys(), vec![stage.clone()]);

    // Content-Type mismatch -> Conflict, final key deleted, stays pending.
    f.store.put(&stage, data, "application/pdf", "test.txt");
    assert!(matches!(
        f.service.complete(&me, created.blob.id).await,
        Err(BlobError::Conflict)
    ));
    assert_eq!(f.store.keys(), vec![stage.clone()]);

    // Expired pending -> Conflict even when valid object is in place.
    f.store.put(&stage, data, "text/plain", "test.txt");
    sqlx::query("UPDATE blobs SET expires_at = now() - interval '1 second' WHERE id = $1")
        .bind(created.blob.id)
        .execute(&f.db.pool)
        .await
        .unwrap();
    assert!(matches!(
        f.service.complete(&me, created.blob.id).await,
        Err(BlobError::Conflict)
    ));

    let status: String = sqlx::query_scalar("SELECT status FROM blobs WHERE id = $1")
        .bind(created.blob.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(status, "pending");

    f.finish().await;
}

#[tokio::test]
async fn timeout_returns_timeout_and_skips_best_effort_delete() {
    let f = Fixture::with_timeout(Duration::from_millis(50)).await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let data = b"slow copy";

    let created = f
        .service
        .create(&me, new_blob("slow.txt", "text/plain", data))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, created.blob.id),
        data,
        "text/plain",
        "slow.txt",
    );
    f.store.state.lock().unwrap().copy_delay = Duration::from_millis(200);

    let err = f.service.complete(&me, created.blob.id).await.unwrap_err();
    assert!(matches!(err, BlobError::Timeout), "{err:?}");
    assert!(f.store.deletes().is_empty());

    f.finish().await;
}
