#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for `achilles-blobs` (`--features pg-tests`).
//! Uses an in-process fake `ObjectStore` and a per-test migrated PostgreSQL database.

#[path = "postgres/cancel_ready.rs"]
mod cancel_ready;
#[path = "postgres/commit_outcome.rs"]
mod commit_outcome;
#[path = "postgres/create_ready.rs"]
mod create_ready;
#[path = "postgres/create_ready_lock_timeout.rs"]
mod create_ready_lock_timeout;
#[path = "postgres/download_audit.rs"]
mod download_audit;
#[path = "postgres/egress_gc.rs"]
mod egress_gc;
#[path = "postgres/exports.rs"]
mod exports;
#[path = "postgres/guards.rs"]
mod guards;
#[path = "postgres/mime_guard.rs"]
mod mime_guard;
#[path = "postgres/multipart.rs"]
mod multipart;
#[path = "postgres/multipart_complete.rs"]
mod multipart_complete;
#[path = "postgres/multipart_migrations.rs"]
mod multipart_migrations;
#[path = "postgres/multipart_service.rs"]
mod multipart_service;
#[path = "postgres/multipart_stage.rs"]
mod multipart_stage;
#[path = "postgres/multipart_tables.rs"]
mod multipart_tables;
#[path = "postgres/multipart_verify.rs"]
mod multipart_verify;
#[path = "postgres/orphan_keys.rs"]
mod orphan_keys;
#[path = "postgres/pending_cleanup.rs"]
mod pending_cleanup;
#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "support/r2_mock.rs"]
mod r2_mock;
#[path = "postgres/reclaim_post_commit.rs"]
mod reclaim_post_commit;
#[path = "postgres/server_object.rs"]
mod server_object;
#[path = "postgres/unknown_uploads.rs"]
mod unknown_uploads;
#[path = "support/unready.rs"]
mod unready;
#[path = "postgres/unready_blobs.rs"]
mod unready_blobs;

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use achilles_audit::{Actor, ActorType, AuditContext};
use achilles_blobs::{
    BlobError, BlobService, BlobStatus, BoxFuture, Caller, ContentDisposition, EXPORT_PUT_LIMIT,
    ExportGcDeps, ListedObject, ListedPage, MAX_SERVER_OBJECT_BYTES, NewBlob, NewServerObject,
    ObjectStore, S3ObjectStore, StoreError, VerifiedObject, content_disposition,
    content_disposition_for, export_key, run_export_gc_loop, run_export_gc_once, staging_key,
};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_core::s3_config::S3Config;
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermissionService, PgPermissionService, PgTupleWriter, Relation,
    Subject, SubjectType, Tuple, TupleSubject, Userset,
};
use percent_encoding::percent_decode_str;
use pg::TestDb;
use sha2_011::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Barrier;
use tokio::task::JoinHandle;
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
    fail_delete: Option<StoreError>,
    fail_put: Option<StoreError>,
    copy_delay: Duration,
    copy_barrier: Option<Arc<Barrier>>,
    read_pause: Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
    list_pause: Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
    list_page_size: Option<usize>,
    list_calls: usize,
    last_modified_ms: HashMap<String, i64>,
    simulated_lengths: HashMap<String, u64>,
    /// Inserted as a row during the next `put`, so a racing writer's row is in place first.
    put_race: Option<RaceRow>,
}

#[derive(Clone)]
struct RaceRow {
    pool: sqlx::PgPool,
    org_id: Uuid,
    id: Uuid,
    user_id: Uuid,
    filename: &'static str,
    bytes: &'static [u8],
    /// A pending row instead of a ready one.
    pending: bool,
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

    fn arm_put_race(&self, race: RaceRow) {
        self.state.lock().unwrap().put_race = Some(race);
    }

    fn arm_read_pause(&self) -> (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>) {
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        self.state.lock().unwrap().read_pause = Some((Arc::clone(&entered), Arc::clone(&release)));
        (entered, release)
    }

    fn arm_list_pause(&self) -> (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>) {
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        self.state.lock().unwrap().list_pause = Some((Arc::clone(&entered), Arc::clone(&release)));
        (entered, release)
    }

    fn set_list_page_size(&self, page_size: Option<usize>) {
        self.state.lock().unwrap().list_page_size = page_size;
    }

    fn set_last_modified_ms(&self, key: &str, ms: i64) {
        self.state
            .lock()
            .unwrap()
            .last_modified_ms
            .insert(key.to_owned(), ms);
    }

    fn list_calls(&self) -> usize {
        self.state.lock().unwrap().list_calls
    }

    fn set_simulated_length(&self, key: &str, length: u64) {
        self.state
            .lock()
            .unwrap()
            .simulated_lengths
            .insert(key.to_owned(), length);
    }

    fn object(&self, key: &str) -> Option<FakeObject> {
        self.state.lock().unwrap().objects.get(key).cloned()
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

impl FakeStore {
    async fn put_object(
        &self,
        key: &str,
        bytes: bytes::Bytes,
        content_type: &str,
        content_disposition: Option<String>,
    ) -> Result<(), StoreError> {
        {
            let race = {
                let mut g = self.state.lock().unwrap();
                g.objects.insert(
                    key.to_owned(),
                    FakeObject {
                        bytes: bytes.to_vec(),
                        content_type: Some(content_type.to_owned()),
                        content_disposition,
                    },
                );
                g.put_race.take()
            };
            if let Some(race) = race {
                sqlx::query(
                    "INSERT INTO blobs \
                     (id, org_id, sha256, size, content_type, filename, uploaded_by, status, \
                      storage_key, detected_type, uploaded_at, expires_at) \
                     VALUES ($1, $2, $3, $4, 'image/png', $5, $6, \
                      CASE WHEN $7 THEN 'pending' ELSE 'ready' END, \
                      CASE WHEN $7 THEN NULL ELSE 'race/key' END, 'image/png', \
                      CASE WHEN $7 THEN NULL ELSE now() END, now() + interval '1 hour')",
                )
                .bind(race.id)
                .bind(race.org_id)
                .bind(Sha256::digest(race.bytes).as_slice())
                .bind(i64::try_from(race.bytes.len()).unwrap())
                .bind(race.filename)
                .bind(race.user_id)
                .bind(race.pending)
                .execute(&race.pool)
                .await
                .expect("insert the racing row");
            }
        }
        match self.state.lock().unwrap().fail_put.clone() {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }
}

impl ObjectStore for FakeStore {
    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: bytes::Bytes,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(self.put_object(key, bytes, content_type, None))
    }

    fn put_with_content_disposition<'a>(
        &'a self,
        key: &'a str,
        bytes: bytes::Bytes,
        content_type: &'a str,
        content_disposition: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(self.put_object(
            key,
            bytes,
            content_type,
            content_disposition.map(ToOwned::to_owned),
        ))
    }

    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async move {
            let mut g = self.state.lock().unwrap();
            g.head_calls += 1;
            if let Some(err) = g.fail_head.clone() {
                return Err(err);
            }
            Ok(g.objects.get(key).map(|obj| {
                g.simulated_lengths
                    .get(key)
                    .copied()
                    .unwrap_or(obj.bytes.len() as u64)
            }))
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
            let copied = {
                let mut g = self.state.lock().unwrap();
                match g.objects.get(from).cloned() {
                    Some(src) => {
                        g.objects.insert(to.to_owned(), src);
                        Ok(())
                    }
                    None => Err(StoreError::Missing),
                }
            };
            // After the copy, not before: every caller's final key exists before any of them can
            // reach UPDATE, so the loser always has its own key to clean up.
            if let Some(b) = barrier {
                b.wait().await;
            }
            copied
        })
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async move {
            let pause = {
                let mut g = self.state.lock().unwrap();
                g.read_calls += 1;
                g.read_pause.take()
            };
            if let Some((entered, release)) = pause {
                entered.notify_one();
                release.notified().await;
            }
            let g = self.state.lock().unwrap();
            if let Some(err) = g.fail_read.clone() {
                return Err(err);
            }
            let Some(obj) = g.objects.get(key) else {
                return Err(StoreError::Missing);
            };
            let simulated = g.simulated_lengths.get(key).copied();
            let cap_u64 = max_bytes.saturating_add(1);
            let limit = usize::try_from(cap_u64).unwrap_or(usize::MAX);
            let taken = &obj.bytes[..obj.bytes.len().min(limit)];
            let digest: [u8; 32] = Sha256::digest(taken).into();
            let length = match simulated {
                Some(sim_len) => sim_len.min(cap_u64),
                None => taken.len() as u64,
            };
            Ok(VerifiedObject {
                length,
                sha256: digest,
                prefix: taken[..taken.len().min(achilles_blobs::sniff::SNIFF_PREFIX_BYTES)]
                    .to_vec(),
                content_type: obj.content_type.clone(),
                content_disposition: obj.content_disposition.clone(),
            })
        })
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        continuation_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
        Box::pin(async move {
            let pause = {
                let mut g = self.state.lock().unwrap();
                g.list_calls += 1;
                g.list_pause.take()
            };
            if let Some((entered, release)) = pause {
                entered.notify_one();
                release.notified().await;
            }
            let g = self.state.lock().unwrap();
            let mut objects: Vec<ListedObject> = g
                .objects
                .iter()
                .filter(|(k, _)| k.starts_with(prefix))
                .map(|(k, v)| ListedObject {
                    key: k.clone(),
                    last_modified_ms: g.last_modified_ms.get(k).copied().unwrap_or(0),
                    size: g
                        .simulated_lengths
                        .get(k)
                        .copied()
                        .unwrap_or(v.bytes.len() as u64),
                })
                .collect();
            objects.sort_by(|a, b| a.key.cmp(&b.key));
            let (objects, next_continuation_token) = match g.list_page_size {
                Some(page_size) if page_size > 0 => {
                    let filtered: Vec<ListedObject> = match continuation_token {
                        Some(after_key) => objects
                            .into_iter()
                            .filter(|o| o.key.as_str() > after_key)
                            .collect(),
                        None => objects,
                    };
                    let has_more = filtered.len() > page_size;
                    let page: Vec<ListedObject> = filtered.into_iter().take(page_size).collect();
                    let next = if has_more {
                        page.last().map(|o| o.key.clone())
                    } else {
                        None
                    };
                    (page, next)
                }
                _ => (objects, None),
            };
            Ok(ListedPage {
                objects,
                next_continuation_token,
            })
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut g = self.state.lock().unwrap();
            g.deletes.push(key.to_owned());
            if let Some(err) = g.fail_delete.clone() {
                return Err(err);
            }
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
        Self::with_config(timeout, 26_214_400).await
    }

    async fn with_max_size_bytes(max_size_bytes: u64) -> Self {
        Self::with_config(Duration::from_secs(30), max_size_bytes).await
    }

    async fn with_config(timeout: Duration, max_size_bytes: u64) -> Self {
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
                max_size_bytes,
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

    // The nil id is a valid UUID that no row can have: NotFound, never an internal error.
    let owner = caller(org_a, owner_a, false);
    assert!(matches!(
        f.service.get(&owner, Uuid::nil()).await,
        Err(BlobError::NotFound)
    ));
    assert!(matches!(
        f.service.complete(&owner, Uuid::nil()).await,
        Err(BlobError::NotFound)
    ));
    assert!(matches!(
        f.service.download(&owner, Uuid::nil()).await,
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

    // Both completes copy before either goes on, so each has its own final key before UPDATE and
    // the loser always deletes one. Without this the winner can delete staging first, and the loser
    // then returns the winner's row with no key of its own: also correct, but not what this checks.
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

#[derive(Clone, Debug)]
struct RecordedS3Request {
    method: String,
    path: String,
}

enum MockS3Action {
    Raw(Vec<u8>),
    Hang,
}

struct MockS3 {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<RecordedS3Request>>>,
    handle: JoinHandle<()>,
}

impl MockS3 {
    async fn start(actions: Vec<MockS3Action>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let queue = Arc::new(Mutex::new(VecDeque::from(actions)));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let reqs_bg = Arc::clone(&requests);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let Some(req) = read_s3_request(&mut sock).await else {
                    continue;
                };
                reqs_bg.lock().unwrap().push(req);

                let action = queue.lock().unwrap().pop_front();
                match action {
                    Some(MockS3Action::Raw(bytes)) => {
                        let _ = sock.write_all(&bytes).await;
                        let _ = sock.flush().await;
                        let _ = sock.shutdown().await;
                    }
                    Some(MockS3Action::Hang) => {
                        tokio::time::sleep(Duration::from_secs(10)).await;
                        let _ = sock.shutdown().await;
                    }
                    None => {
                        let _ = sock
                            .write_all(
                                b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        let _ = sock.shutdown().await;
                    }
                }
            }
        });

        Self {
            addr,
            requests,
            handle,
        }
    }

    fn endpoint(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn requests(&self) -> Vec<RecordedS3Request> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for MockS3 {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn read_s3_request(sock: &mut TcpStream) -> Option<RecordedS3Request> {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 1024];
    loop {
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.len() > 64 * 1024 {
            return None;
        }
    }
    let end = buf.windows(4).position(|w| w == b"\r\n\r\n")?;
    let raw = std::str::from_utf8(&buf[..end]).ok()?;
    let request_line = raw.split("\r\n").next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let path = parts.next()?.to_owned();
    Some(RecordedS3Request { method, path })
}

fn s3_raw(status: &str, headers: &[(&str, &str)], body: &[u8]) -> MockS3Action {
    let mut out = format!("HTTP/1.1 {status}\r\nConnection: close\r\n").into_bytes();
    let mut has_len = false;
    for &(name, value) in headers {
        if name.eq_ignore_ascii_case("content-length") {
            has_len = true;
        }
        out.extend_from_slice(format!("{name}: {value}\r\n").as_bytes());
    }
    if !has_len {
        out.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(body);
    MockS3Action::Raw(out)
}

async fn real_s3_fixture(endpoint: String, timeout: Duration) -> Fixture {
    let db = TestDb::new().await;
    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let store_placeholder = Arc::new(FakeStore::default());
    let cfg = S3Config {
        endpoint,
        public_endpoint: "https://blobs.example.test".to_owned(),
        bucket: "achilles-test".to_owned(),
        region: "us-east-1".to_owned(),
        access_key_id: "test-key".to_owned(),
        secret_access_key: "test-secret".to_owned(),
        timeout,
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    };
    let s3 = Arc::new(S3ObjectStore::new(&cfg).unwrap());
    let service = BlobService::new(db.pool.clone(), perm.clone(), s3, cfg);
    Fixture {
        db,
        perm,
        store: store_placeholder,
        service,
    }
}

fn parse_query_params(url: &str) -> (&str, BTreeMap<String, String>) {
    let (base, query) = url.split_once('?').expect("presigned URL has query");
    let mut map = BTreeMap::new();
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').expect("query pair has =");
        let key = percent_decode_str(k).decode_utf8().unwrap().into_owned();
        let val = percent_decode_str(v).decode_utf8().unwrap().into_owned();
        assert!(map.insert(key, val).is_none(), "duplicate query parameter");
    }
    (base, map)
}

#[tokio::test]
async fn real_s3_create_signs_public_url_without_calling_mock() {
    let mock = MockS3::start(vec![]).await;
    let f = real_s3_fixture(mock.endpoint(), Duration::from_millis(500)).await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let created = f
        .service
        .create(&me, new_blob("notes.txt", "text/plain", b"hello"))
        .await
        .unwrap();
    let expected_prefix = format!(
        "https://blobs.example.test/achilles-test/uploads/{org_id}/{}?",
        created.blob.id
    );
    assert!(
        created.upload.url.starts_with(&expected_prefix),
        "{}",
        created.upload.url
    );

    let (_, params) = parse_query_params(&created.upload.url);
    let signed_headers = params
        .get("X-Amz-SignedHeaders")
        .expect("X-Amz-SignedHeaders present");
    assert!(
        signed_headers.split(';').any(|h| h == "host"),
        "{signed_headers}"
    );
    assert!(
        mock.requests().is_empty(),
        "create must not call S3: {:?}",
        mock.requests()
    );

    f.finish().await;
}

#[tokio::test]
async fn real_s3_complete_head_500_maps_to_502_and_keeps_pending_without_audit() {
    let mock = MockS3::start(vec![s3_raw(
        "500 Internal Server Error",
        &[("X-Mock-Leak", "MOCK_UPSTREAM_SECRET_TEXT")],
        b"MOCK_UPSTREAM_BODY_TEXT",
    )])
    .await;
    let f = real_s3_fixture(mock.endpoint(), Duration::from_millis(500)).await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let created = f
        .service
        .create(&me, new_blob("fail.txt", "text/plain", b"payload"))
        .await
        .unwrap();

    let err = f.service.complete(&me, created.blob.id).await.unwrap_err();
    assert!(matches!(err, BlobError::Upstream(_)), "{err:?}");

    let api_err = ApiError::from(err);
    assert_eq!(api_err.status(), 502);
    assert_eq!(api_err.code(), ErrorCode::UpstreamFailed);
    let public = api_err.public_message();
    assert_eq!(public, ErrorCode::UpstreamFailed.message());
    assert!(!public.contains("MOCK_UPSTREAM_BODY_TEXT"), "{public}");
    assert!(!public.contains("MOCK_UPSTREAM_SECRET_TEXT"), "{public}");
    assert!(!public.contains("500"), "{public}");

    let status: String = sqlx::query_scalar("SELECT status FROM blobs WHERE id = $1")
        .bind(created.blob.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(status, "pending");

    let uploaded_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE object_id = $1 AND action = 'blob.uploaded'",
    )
    .bind(created.blob.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(uploaded_audits, 0);

    f.finish().await;
}

#[tokio::test]
async fn real_s3_complete_hang_times_out_with_504_and_keeps_pending() {
    let mock = MockS3::start(vec![MockS3Action::Hang]).await;
    let timeout = Duration::from_millis(500);
    let f = real_s3_fixture(mock.endpoint(), timeout).await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let created = f
        .service
        .create(&me, new_blob("hang.txt", "text/plain", b"payload"))
        .await
        .unwrap();

    let started = Instant::now();
    let err = f.service.complete(&me, created.blob.id).await.unwrap_err();
    let elapsed = started.elapsed();
    assert!(matches!(err, BlobError::Timeout), "{err:?}");
    assert!(
        elapsed >= Duration::from_millis(450) && elapsed < timeout + Duration::from_secs(2),
        "elapsed {elapsed:?} outside expected range for timeout {timeout:?}"
    );

    let api_err = ApiError::from(err);
    assert_eq!(api_err.status(), 504);
    assert_eq!(api_err.code(), ErrorCode::Timeout);
    assert_eq!(api_err.public_message(), ErrorCode::Timeout.message());

    let status: String = sqlx::query_scalar("SELECT status FROM blobs WHERE id = $1")
        .bind(created.blob.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(status, "pending");

    f.finish().await;
}

#[tokio::test]
async fn real_s3_complete_sha256_mismatch_conflicts_and_deletes_final_key() {
    let data = b"expected content";
    let wrong_data = b"WRONG____CONTENT";
    assert_eq!(data.len(), wrong_data.len());
    let disposition = content_disposition("verify.txt");

    let mock = MockS3::start(vec![
        s3_raw("200 OK", &[("Content-Length", "16")], b""),
        s3_raw("200 OK", &[], b""),
        s3_raw(
            "200 OK",
            &[
                ("Content-Type", "text/plain"),
                ("Content-Disposition", &disposition),
            ],
            wrong_data,
        ),
        s3_raw("204 No Content", &[], b""),
    ])
    .await;
    let f = real_s3_fixture(mock.endpoint(), Duration::from_millis(500)).await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let created = f
        .service
        .create(&me, new_blob("verify.txt", "text/plain", data))
        .await
        .unwrap();

    let err = f.service.complete(&me, created.blob.id).await.unwrap_err();
    assert!(matches!(err, BlobError::Conflict), "{err:?}");

    let reqs = mock.requests();
    assert_eq!(reqs.len(), 4, "{reqs:?}");
    assert_eq!(reqs[0].method, "HEAD");
    assert_eq!(reqs[1].method, "PUT");
    assert_eq!(reqs[2].method, "GET");
    assert_eq!(reqs[3].method, "DELETE");
    let expected_final_prefix = format!("/achilles-test/blobs/{org_id}/{}/", created.blob.id);
    assert!(reqs[1].path.starts_with(&expected_final_prefix), "{reqs:?}");
    assert_eq!(
        reqs[3].path, reqs[1].path,
        "best-effort DELETE must target the copied final key"
    );

    let status: String = sqlx::query_scalar("SELECT status FROM blobs WHERE id = $1")
        .bind(created.blob.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(status, "pending");

    f.finish().await;
}

#[tokio::test]
async fn real_s3_complete_and_download_mints_public_url_with_response_overrides() {
    let data = b"hello download";
    let filename = "résumé (1).txt";
    let disposition = content_disposition(filename);

    let mock = MockS3::start(vec![
        s3_raw("200 OK", &[("Content-Length", "14")], b""),
        s3_raw("200 OK", &[], b""),
        s3_raw(
            "200 OK",
            &[
                ("Content-Type", "text/plain"),
                ("Content-Disposition", &disposition),
            ],
            data,
        ),
        s3_raw("204 No Content", &[], b""),
    ])
    .await;
    let f = real_s3_fixture(mock.endpoint(), Duration::from_millis(500)).await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let created = f
        .service
        .create(&me, new_blob(filename, "text/plain", data))
        .await
        .unwrap();

    let ready = f.service.complete(&me, created.blob.id).await.unwrap();
    assert_eq!(ready.status, BlobStatus::Ready);

    let reqs_after_complete = mock.requests();
    assert_eq!(reqs_after_complete.len(), 4, "{reqs_after_complete:?}");

    let dl = f.service.download(&me, created.blob.id).await.unwrap();
    let expected_prefix = format!(
        "https://blobs.example.test/achilles-test/blobs/{org_id}/{}/",
        created.blob.id
    );
    assert!(
        dl.download.url.starts_with(&expected_prefix),
        "{}",
        dl.download.url
    );

    let (_, params) = parse_query_params(&dl.download.url);
    // The bytes carry no preview type, so the download signs octet-stream, not text/plain.
    assert_eq!(
        params.get("response-content-type").map(String::as_str),
        Some("application/octet-stream")
    );
    assert_eq!(
        params
            .get("response-content-disposition")
            .map(String::as_str),
        Some(disposition.as_str())
    );
    assert_eq!(
        params.get("response-cache-control").map(String::as_str),
        Some("private, no-store")
    );
    assert_eq!(
        mock.requests().len(),
        4,
        "download must not issue S3 requests"
    );

    f.finish().await;
}

#[tokio::test]
async fn cancel_deletes_row_tuples_audits_and_cleans_staging_best_effort() {
    let f = Fixture::new().await;
    let org_a = f.create_org("OrgA").await;
    let org_b = f.create_org("OrgB").await;
    let member = f.create_user(org_a, "member").await;
    let peer = f.create_user(org_a, "admin").await;
    let guest = f.create_user(org_a, "guest").await;
    let stranger = f.create_user(org_b, "owner").await;

    let c_member = caller(org_a, member, false);
    let c_peer = caller(org_a, peer, false);
    let c_guest = caller(org_a, guest, true);
    let c_stranger = caller(org_b, stranger, false);

    // 1. Member and guest can cancel their own pending blobs; staging object is deleted.
    for who in [&c_member, &c_guest] {
        let data = b"pending bytes";
        let created = f
            .service
            .create(who, new_blob("draft.txt", "text/plain", data))
            .await
            .unwrap();
        let key = staging_key(org_a, created.blob.id);
        f.store.put(&key, data, "text/plain", "draft.txt");

        f.service.cancel(who, created.blob.id).await.unwrap();

        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM blobs WHERE id = $1")
                .bind(created.blob.id)
                .fetch_one(&f.db.pool)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM permission_tuples WHERE object_type = 'blob' AND object_id = $1"
            )
            .bind(created.blob.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap(),
            0
        );
        let actions: Vec<String> = sqlx::query_scalar(
            "SELECT action FROM audit_logs WHERE object_id = $1 AND action = 'blob.cancelled'",
        )
        .bind(created.blob.id)
        .fetch_all(&f.db.pool)
        .await
        .unwrap();
        assert_eq!(actions, vec!["blob.cancelled".to_owned()]);
        assert!(f.store.deletes().contains(&key));
        assert!(matches!(
            f.service.get(who, created.blob.id).await,
            Err(BlobError::NotFound)
        ));
        assert!(matches!(
            f.service.complete(who, created.blob.id).await,
            Err(BlobError::NotFound)
        ));
    }

    // 2. Expired pending blob still cancels with Ok(()).
    let expired = f
        .service
        .create(&c_member, new_blob("old.txt", "text/plain", b"old"))
        .await
        .unwrap();
    sqlx::query("UPDATE blobs SET expires_at = now() - interval '1 hour' WHERE id = $1")
        .bind(expired.blob.id)
        .execute(&f.db.pool)
        .await
        .unwrap();
    f.service.cancel(&c_member, expired.blob.id).await.unwrap();

    // 3. Same org without owner (even with viewer) is 403; another org and unknown/nil id are 404.
    let guarded = f
        .service
        .create(&c_member, new_blob("guarded.txt", "text/plain", b"guard"))
        .await
        .unwrap();
    let mut tx = f.db.pool.begin().await.unwrap();
    PgTupleWriter::write(
        &mut tx,
        OrgId::new(org_a).unwrap(),
        &AuditContext {
            actor: Actor::new(ActorType::User, member).unwrap(),
            request_id: None,
        },
        &[Tuple {
            object: ObjectRef::new(ObjectType::new("blob").unwrap(), guarded.blob.id).unwrap(),
            relation: Relation::new("viewer").unwrap(),
            subject: TupleSubject::Subject(Subject::new(SubjectType::User, peer).unwrap()),
        }],
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    assert!(matches!(
        f.service.cancel(&c_peer, guarded.blob.id).await,
        Err(BlobError::Denied)
    ));
    assert!(matches!(
        f.service.cancel(&c_stranger, guarded.blob.id).await,
        Err(BlobError::NotFound)
    ));
    assert!(matches!(
        f.service.cancel(&c_member, Uuid::nil()).await,
        Err(BlobError::NotFound)
    ));

    // 4. Ready unattached blob cancels (W4-41) and its row stays for blob.reclaim.
    let ready_bytes = b"ready";
    let ready = f
        .service
        .create(&c_member, new_blob("ready.txt", "text/plain", ready_bytes))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_a, ready.blob.id),
        ready_bytes,
        "text/plain",
        "ready.txt",
    );
    f.service.complete(&c_member, ready.blob.id).await.unwrap();
    f.service.cancel(&c_member, ready.blob.id).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM blobs WHERE id = $1 AND status = 'ready'"
        )
        .bind(ready.blob.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap(),
        1,
        "a cancelled ready blob keeps its row until blob.reclaim runs"
    );

    // 5. Store delete failure is logged and ignored after DB commit.
    let store_err_blob = f
        .service
        .create(&c_member, new_blob("s3err.txt", "text/plain", b"s3err"))
        .await
        .unwrap();
    f.store.state.lock().unwrap().fail_delete = Some(StoreError::Upstream("s3 down".to_owned()));
    f.service
        .cancel(&c_member, store_err_blob.blob.id)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM blobs WHERE id = $1")
            .bind(store_err_blob.blob.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap(),
        0
    );

    f.finish().await;
}

#[tokio::test]
async fn complete_stores_the_sniffed_type_and_get_owned_is_owner_only() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let owner = f.create_user(org_id, "member").await;
    let colleague = f.create_user(org_id, "member").await;
    let other_org = f.create_org("Other").await;
    let stranger = f.create_user(other_org, "member").await;
    let me = caller(org_id, owner, false);

    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    let unknown = b"\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09";
    let created = f
        .service
        .create(&me, new_blob("photo.png", "image/png", png))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, created.blob.id),
        png,
        "image/png",
        "photo.png",
    );
    f.service.complete(&me, created.blob.id).await.unwrap();

    let owned = f.service.get_owned(&me, created.blob.id).await.unwrap();
    assert_eq!(owned.detected_type.as_deref(), Some("image/png"));
    assert_eq!(owned.blob.status, BlobStatus::Ready);

    let fake = f
        .service
        .create(&me, new_blob("fake.png", "image/png", unknown))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, fake.blob.id),
        unknown,
        "image/png",
        "fake.png",
    );
    f.service.complete(&me, fake.blob.id).await.unwrap();
    let not_media = f.service.get_owned(&me, fake.blob.id).await.unwrap();
    assert_eq!(not_media.detected_type, None);

    // A colleague who did not upload the blob, and a user of another org, both get NotFound.
    let colleague_call = caller(org_id, colleague, false);
    assert!(matches!(
        f.service.get_owned(&colleague_call, created.blob.id).await,
        Err(BlobError::NotFound)
    ));
    let stranger_call = caller(other_org, stranger, false);
    assert!(matches!(
        f.service.get_owned(&stranger_call, created.blob.id).await,
        Err(BlobError::NotFound)
    ));
    assert!(matches!(
        f.service.get_owned(&me, Uuid::nil()).await,
        Err(BlobError::NotFound)
    ));

    f.finish().await;
}
