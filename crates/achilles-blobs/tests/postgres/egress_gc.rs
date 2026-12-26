//! PostgreSQL integration tests for daily `egress/` garbage collection (`egress_gc`).

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use achilles_blobs::{
    ActiveEgressKeys, EGRESS_GC_INTERVAL, EGRESS_GC_MIN_AGE, EgressGcConfig, EgressGcDeps,
    NoActiveEgressKeys, run_egress_gc_loop, run_egress_gc_once, run_egress_gc_once_with_config,
};
use bytes::Bytes;
use sqlx::{PgConnection, PgPool};
use tokio::sync::{Notify, watch};

use super::*;

fn mp4_sample() -> Vec<u8> {
    let mut bytes = vec![0u8; 128];
    bytes[4..8].copy_from_slice(b"ftyp");
    bytes[8..12].copy_from_slice(b"isom");
    bytes
}

async fn db_now_ms(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn set_blob_age_secs(pool: &PgPool, blob_id: Uuid, age_secs: i64) {
    sqlx::query(
        "UPDATE blobs \
         SET created_at = now() - ($2 * interval '1 second'), \
             uploaded_at = now() - ($2 * interval '1 second') \
         WHERE id = $1",
    )
    .bind(blob_id)
    .bind(age_secs)
    .execute(pool)
    .await
    .unwrap();
}

async fn insert_blob_row_with_key(
    pool: &PgPool,
    org_id: Uuid,
    storage_key: &str,
    age_secs: i64,
) -> Uuid {
    let blob_id = Uuid::now_v7();
    let sample = mp4_sample();
    let sha: [u8; 32] = Sha256::digest(&sample).into();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
          detected_type, uploaded_at, created_at, expires_at) \
         VALUES ($1, $2, $3, $4, 'video/mp4', 'rec.mp4', NULL, 'ready', $5, 'video/mp4', \
                 now() - ($6 * interval '1 second'), now() - ($6 * interval '1 second'), now())",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(sha.as_slice())
    .bind(i64::try_from(sample.len()).unwrap())
    .bind(storage_key)
    .bind(age_secs)
    .execute(pool)
    .await
    .unwrap();
    blob_id
}

async fn create_test_recordings_table(pool: &PgPool) {
    sqlx::query(
        "CREATE TABLE test_recordings ( \
             id uuid PRIMARY KEY, \
             state text NOT NULL, \
             egress_key text NOT NULL \
         )",
    )
    .execute(pool)
    .await
    .unwrap();
}

struct TableActiveEgressKeys;

impl ActiveEgressKeys for TableActiveEgressKeys {
    fn active_keys<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        keys: &'a [String],
    ) -> BoxFuture<'a, Result<HashSet<String>, sqlx::Error>> {
        Box::pin(async move {
            if keys.is_empty() {
                return Ok(HashSet::new());
            }
            let found: Vec<String> = sqlx::query_scalar(
                "SELECT egress_key FROM test_recordings WHERE egress_key = ANY($1)",
            )
            .bind(keys)
            .fetch_all(&mut *conn)
            .await?;
            Ok(found.into_iter().collect())
        })
    }
}

struct PausingActiveEgressKeys {
    pause_next: AtomicBool,
    entered: Arc<Notify>,
    release: Arc<Notify>,
}

impl PausingActiveEgressKeys {
    fn new() -> (Arc<Self>, Arc<Notify>, Arc<Notify>) {
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let me = Arc::new(Self {
            pause_next: AtomicBool::new(true),
            entered: Arc::clone(&entered),
            release: Arc::clone(&release),
        });
        (me, entered, release)
    }
}

impl ActiveEgressKeys for PausingActiveEgressKeys {
    fn active_keys<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        keys: &'a [String],
    ) -> BoxFuture<'a, Result<HashSet<String>, sqlx::Error>> {
        Box::pin(async move {
            let found: Vec<String> = if keys.is_empty() {
                Vec::new()
            } else {
                sqlx::query_scalar(
                    "SELECT egress_key FROM test_recordings WHERE egress_key = ANY($1)",
                )
                .bind(keys)
                .fetch_all(&mut *conn)
                .await?
            };
            // Pause on the batch pre-filter call after reading the DB snapshot so the caller
            // can race a concurrent registration or active-key insert before the locked re-check.
            if self.pause_next.swap(false, Ordering::SeqCst) {
                self.entered.notify_one();
                self.release.notified().await;
            }
            Ok(found.into_iter().collect())
        })
    }
}

struct AdversarialListStore {
    inner: Arc<FakeStore>,
    extra_keys: Vec<ListedObject>,
    override_next_token: Option<String>,
}

impl ObjectStore for AdversarialListStore {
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

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.delete(key)
    }

    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        ObjectStore::put(&*self.inner, key, bytes, content_type)
    }

    fn put_with_content_disposition<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
        content_disposition: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        ObjectStore::put_with_content_disposition(
            &*self.inner,
            key,
            bytes,
            content_type,
            content_disposition,
        )
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        continuation_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
        Box::pin(async move {
            let mut page = self.inner.list_prefix(prefix, continuation_token).await?;
            page.objects.extend(self.extra_keys.clone());
            if let Some(tok) = &self.override_next_token {
                page.next_continuation_token = Some(tok.clone());
            }
            Ok(page)
        })
    }
}

/// Object store whose `list_prefix` never terminates: each page hands back the next token of an
/// endless cycle, so a GC sweep without cycle detection would page forever.
struct CyclingTokenStore {
    inner: Arc<FakeStore>,
    tokens: Mutex<VecDeque<String>>,
    list_calls: AtomicUsize,
}

impl CyclingTokenStore {
    fn list_calls(&self) -> usize {
        self.list_calls.load(Ordering::SeqCst)
    }
}

impl ObjectStore for CyclingTokenStore {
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

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.delete(key)
    }

    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        ObjectStore::put(&*self.inner, key, bytes, content_type)
    }

    fn put_with_content_disposition<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
        content_disposition: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        ObjectStore::put_with_content_disposition(
            &*self.inner,
            key,
            bytes,
            content_type,
            content_disposition,
        )
    }

    fn list_prefix<'a>(
        &'a self,
        _prefix: &'a str,
        _continuation_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
        Box::pin(async move {
            self.list_calls.fetch_add(1, Ordering::SeqCst);
            let next = {
                let mut queue = self.tokens.lock().unwrap();
                let token = queue.pop_front().unwrap_or_default();
                queue.push_back(token.clone());
                token
            };
            Ok(ListedPage {
                objects: Vec::new(),
                next_continuation_token: Some(next),
            })
        })
    }
}

#[tokio::test]
async fn egress_gc_deletes_old_unused_row_and_orphan_object_and_audits() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let mp4 = mp4_sample();

    let key_with_row = format!("egress/{org_id}/old-with-row.mp4");
    f.store.put(&key_with_row, &mp4, "video/mp4", "old.mp4");
    f.store.set_last_modified_ms(&key_with_row, old_ms);
    let blob = f
        .service
        .register_server_object(org_id, &key_with_row, "old.mp4", "video/mp4", 1024)
        .await
        .unwrap();
    set_blob_age_secs(&f.db.pool, blob.id, 25 * 3_600).await;

    let orphan_key = format!("egress/{org_id}/old-orphan.mp4");
    f.store.put(&orphan_key, &mp4, "video/mp4", "orphan.mp4");
    f.store.set_last_modified_ms(&orphan_key, old_ms);

    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let report = run_egress_gc_once(&deps).await.unwrap();
    assert!(!report.skipped_locked);
    assert_eq!(report.blobs_deleted, 1);
    assert_eq!(report.blobs_kept_referenced, 0);
    assert_eq!(report.objects_scanned, 2);
    assert_eq!(report.objects_deleted, 2);
    assert_eq!(report.pages_scanned, 1);

    let remaining_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
        .bind(blob.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(remaining_rows, 0);
    assert!(f.store.keys().is_empty());

    let (actor_type, reason): (String, Option<String>) = sqlx::query_as(
        "SELECT actor_type, metadata->>'reason' \
         FROM audit_logs \
         WHERE org_id = $1 AND object_type = 'blob' AND object_id = $2 AND action = 'blob.deleted'",
    )
    .bind(org_id)
    .bind(blob.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(actor_type, "system");
    assert_eq!(reason.as_deref(), Some("egress_gc"));

    f.finish().await;
}

#[tokio::test]
async fn egress_gc_keeps_objects_and_rows_younger_than_24h() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let young_age_secs = 23 * 3_600 + 55 * 60;
    let young_ms = now_ms - young_age_secs * 1_000;
    let mp4 = mp4_sample();

    let key_with_row = format!("egress/{org_id}/young-row.mp4");
    f.store.put(&key_with_row, &mp4, "video/mp4", "young.mp4");
    f.store.set_last_modified_ms(&key_with_row, young_ms);
    let blob = f
        .service
        .register_server_object(org_id, &key_with_row, "young.mp4", "video/mp4", 1024)
        .await
        .unwrap();
    set_blob_age_secs(&f.db.pool, blob.id, young_age_secs).await;

    let orphan_key = format!("egress/{org_id}/young-orphan.mp4");
    f.store.put(&orphan_key, &mp4, "video/mp4", "orphan.mp4");
    f.store.set_last_modified_ms(&orphan_key, young_ms);

    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let report = run_egress_gc_once(&deps).await.unwrap();
    assert_eq!(report.blobs_deleted, 0);
    assert_eq!(report.objects_deleted, 0);
    assert_eq!(report.objects_scanned, 2);

    let row_count: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
        .bind(blob.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(row_count, 1);
    assert_eq!(f.store.keys(), vec![orphan_key, key_with_row]);

    f.finish().await;
}

#[tokio::test]
async fn egress_gc_keeps_active_egress_keys_in_any_recording_state() {
    let f = Fixture::new().await;
    create_test_recordings_table(&f.db.pool).await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let mp4 = mp4_sample();

    let states = [
        "starting",
        "recording",
        "stopping",
        "processing",
        "ready",
        "failed",
    ];
    let mut expected_kept = Vec::new();
    for (idx, state) in states.iter().enumerate() {
        let key = format!("egress/{org_id}/state-{state}.mp4");
        f.store.put(&key, &mp4, "video/mp4", "rec.mp4");
        f.store.set_last_modified_ms(&key, old_ms);
        if idx >= 4 {
            let blob = f
                .service
                .register_server_object(org_id, &key, "rec.mp4", "video/mp4", 1024)
                .await
                .unwrap();
            set_blob_age_secs(&f.db.pool, blob.id, 25 * 3_600).await;
        }
        sqlx::query("INSERT INTO test_recordings (id, state, egress_key) VALUES ($1, $2, $3)")
            .bind(Uuid::now_v7())
            .bind(*state)
            .bind(&key)
            .execute(&f.db.pool)
            .await
            .unwrap();
        expected_kept.push(key);
    }
    expected_kept.sort();

    let dead_key = format!("egress/{org_id}/untracked.mp4");
    f.store.put(&dead_key, &mp4, "video/mp4", "dead.mp4");
    f.store.set_last_modified_ms(&dead_key, old_ms);
    let dead_blob = f
        .service
        .register_server_object(org_id, &dead_key, "dead.mp4", "video/mp4", 1024)
        .await
        .unwrap();
    set_blob_age_secs(&f.db.pool, dead_blob.id, 25 * 3_600).await;

    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(TableActiveEgressKeys),
    };
    let report = run_egress_gc_once(&deps).await.unwrap();
    assert_eq!(report.blobs_kept_referenced, 2);
    assert_eq!(report.blobs_deleted, 1);
    assert_eq!(report.objects_deleted, 1);
    assert_eq!(f.store.keys(), expected_kept);

    f.finish().await;
}

/// A recorder may write a file under a name of its own for each run. The sweep goes by age and
/// owner alone, so such a name has no rule of its own.
#[tokio::test]
async fn egress_gc_sweeps_the_numbered_file_of_a_recording_that_nobody_owns() {
    let f = Fixture::new().await;
    create_test_recordings_table(&f.db.pool).await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let mp4 = mp4_sample();
    let key_of = |recording: Uuid, run: i64| format!("egress/{org_id}/{recording}.f{run:010}.mp4");

    // The recording owns the file of its second run. Its first run left one too.
    let recording = Uuid::now_v7();
    let earlier_run = key_of(recording, 1);
    let owned_by_recording = key_of(recording, 2);
    sqlx::query("INSERT INTO test_recordings (id, state, egress_key) VALUES ($1, 'ready', $2)")
        .bind(recording)
        .bind(&owned_by_recording)
        .execute(&f.db.pool)
        .await
        .unwrap();
    // No recording has these ids any more.
    let of_nobody = key_of(Uuid::now_v7(), 1);
    let young_of_nobody = key_of(Uuid::now_v7(), 1);
    // Only a blob owns this one, and its row is young.
    let owned_by_blob = key_of(Uuid::now_v7(), 1);

    for key in [
        &earlier_run,
        &owned_by_recording,
        &of_nobody,
        &young_of_nobody,
        &owned_by_blob,
    ] {
        f.store.put(key, &mp4, "video/mp4", "recording.mp4");
        f.store.set_last_modified_ms(key, old_ms);
    }
    f.store
        .set_last_modified_ms(&young_of_nobody, now_ms - 23 * 3_600 * 1_000);
    f.service
        .register_server_object(org_id, &owned_by_blob, "recording.mp4", "video/mp4", 1024)
        .await
        .unwrap();

    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(TableActiveEgressKeys),
    };
    let report = run_egress_gc_once(&deps).await.unwrap();
    assert_eq!((report.objects_scanned, report.objects_deleted), (5, 2));
    assert_eq!(report.blobs_deleted, 0);

    let mut kept = vec![owned_by_recording, young_of_nobody, owned_by_blob];
    kept.sort();
    assert_eq!(f.store.keys(), kept);

    f.finish().await;
}

#[tokio::test]
async fn egress_gc_keeps_fk_referenced_blobs_until_unlinked_and_org_cascade_succeeds() {
    let f = Fixture::new().await;
    sqlx::query(
        "CREATE TABLE test_recording_refs ( \
             id uuid PRIMARY KEY, \
             org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, \
             blob_id uuid NOT NULL REFERENCES blobs(id) ON DELETE NO ACTION \
         )",
    )
    .execute(&f.db.pool)
    .await
    .unwrap();

    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let mp4 = mp4_sample();

    let key = format!("egress/{org_id}/fk-held.mp4");
    f.store.put(&key, &mp4, "video/mp4", "fk.mp4");
    f.store.set_last_modified_ms(&key, old_ms);
    let blob = f
        .service
        .register_server_object(org_id, &key, "fk.mp4", "video/mp4", 1024)
        .await
        .unwrap();
    set_blob_age_secs(&f.db.pool, blob.id, 25 * 3_600).await;

    let ref_id = Uuid::now_v7();
    sqlx::query("INSERT INTO test_recording_refs (id, org_id, blob_id) VALUES ($1, $2, $3)")
        .bind(ref_id)
        .bind(org_id)
        .bind(blob.id)
        .execute(&f.db.pool)
        .await
        .unwrap();

    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };

    let pass1 = run_egress_gc_once(&deps).await.unwrap();
    assert_eq!(pass1.blobs_kept_referenced, 1);
    assert_eq!(pass1.blobs_deleted, 0);
    assert_eq!(pass1.objects_deleted, 0);
    assert_eq!(f.store.keys(), vec![key.clone()]);

    sqlx::query("DELETE FROM test_recording_refs WHERE id = $1")
        .bind(ref_id)
        .execute(&f.db.pool)
        .await
        .unwrap();

    let pass2 = run_egress_gc_once(&deps).await.unwrap();
    assert_eq!(pass2.blobs_kept_referenced, 0);
    assert_eq!(pass2.blobs_deleted, 1);
    assert_eq!(pass2.objects_deleted, 1);
    assert!(f.store.keys().is_empty());

    // Org deletion must still cascade cleanly even when `test_recording_refs` holds an
    // `ON DELETE NO ACTION` FK to `blobs(id)` and both cascade from `organizations(id)`.
    let org2 = f.create_org("Org 2").await;
    let key2 = format!("egress/{org2}/org-cascade.mp4");
    f.store.put(&key2, &mp4, "video/mp4", "cascade.mp4");
    let blob2 = f
        .service
        .register_server_object(org2, &key2, "cascade.mp4", "video/mp4", 1024)
        .await
        .unwrap();
    sqlx::query("INSERT INTO test_recording_refs (id, org_id, blob_id) VALUES ($1, $2, $3)")
        .bind(Uuid::now_v7())
        .bind(org2)
        .bind(blob2.id)
        .execute(&f.db.pool)
        .await
        .unwrap();

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(org2)
        .execute(&f.db.pool)
        .await
        .unwrap();

    f.finish().await;
}

#[tokio::test]
async fn egress_gc_never_touches_non_egress_keys_even_when_list_prefix_leaks_them() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let mp4 = mp4_sample();

    let keep_blobs_key = format!("blobs/{org_id}/{}/a1", Uuid::now_v7());
    let keep_uploads_key = format!("uploads/{org_id}/{}", Uuid::now_v7());
    let keep_other_key = format!("egress_other/{org_id}/other.mp4");
    let delete_egress_key = format!("egress/{org_id}/sweep-me.mp4");

    for k in [
        &keep_blobs_key,
        &keep_uploads_key,
        &keep_other_key,
        &delete_egress_key,
    ] {
        f.store.put(k, &mp4, "video/mp4", "f.mp4");
        f.store.set_last_modified_ms(k, old_ms);
    }

    let b1 = insert_blob_row_with_key(&f.db.pool, org_id, &keep_blobs_key, 25 * 3_600).await;
    let b2 = insert_blob_row_with_key(&f.db.pool, org_id, &keep_uploads_key, 25 * 3_600).await;
    let b3 = insert_blob_row_with_key(&f.db.pool, org_id, &keep_other_key, 25 * 3_600).await;
    let b4 = insert_blob_row_with_key(&f.db.pool, org_id, &delete_egress_key, 25 * 3_600).await;

    let store = Arc::new(AdversarialListStore {
        inner: f.store.clone(),
        extra_keys: vec![
            ListedObject {
                key: keep_blobs_key.clone(),
                last_modified_ms: old_ms,
                size: 128,
            },
            ListedObject {
                key: keep_uploads_key.clone(),
                last_modified_ms: old_ms,
                size: 128,
            },
            ListedObject {
                key: keep_other_key.clone(),
                last_modified_ms: old_ms,
                size: 128,
            },
        ],
        override_next_token: None,
    });

    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store,
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let report = run_egress_gc_once(&deps).await.unwrap();
    assert_eq!(report.blobs_deleted, 1);
    assert_eq!(report.objects_deleted, 1);

    let remaining_blobs: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM blobs WHERE id = ANY($1) ORDER BY id")
            .bind([b1, b2, b3, b4])
            .fetch_all(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(remaining_blobs.len(), 3);
    assert!(!remaining_blobs.contains(&b4));

    let mut expected_s3 = vec![keep_blobs_key, keep_uploads_key, keep_other_key];
    expected_s3.sort();
    assert_eq!(f.store.keys(), expected_s3);

    f.finish().await;
}

#[tokio::test]
async fn egress_gc_pages_over_1000_objects_and_rejects_bad_continuation_tokens() {
    let f = Fixture::new().await;
    create_test_recordings_table(&f.db.pool).await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let young_ms = now_ms - 10 * 60 * 1_000;
    let mp4 = mp4_sample();

    f.store.set_list_page_size(Some(500));

    let mut young_key = String::new();
    let mut active_key = String::new();
    for i in 0..1250_usize {
        let key = format!("egress/{org_id}/item-{i:04}.mp4");
        f.store.put(&key, &mp4, "video/mp4", "item.mp4");
        if i == 600 {
            f.store.set_last_modified_ms(&key, young_ms);
            young_key = key;
        } else if i == 1100 {
            f.store.set_last_modified_ms(&key, old_ms);
            sqlx::query(
                "INSERT INTO test_recordings (id, state, egress_key) VALUES ($1, 'ready', $2)",
            )
            .bind(Uuid::now_v7())
            .bind(&key)
            .execute(&f.db.pool)
            .await
            .unwrap();
            active_key = key;
        } else {
            f.store.set_last_modified_ms(&key, old_ms);
        }
    }

    // Also exercise Step 1 keyset pagination across multiple batches.
    for i in 0..5_usize {
        let key = format!("egress/{org_id}/paged-row-{i}.mp4");
        insert_blob_row_with_key(&f.db.pool, org_id, &key, 25 * 3_600).await;
    }

    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(TableActiveEgressKeys),
    };
    let report = run_egress_gc_once_with_config(
        &deps,
        EgressGcConfig {
            blob_batch_limit: 2,
            ..EgressGcConfig::DEFAULT
        },
    )
    .await
    .unwrap();
    assert_eq!(report.blobs_deleted, 5);
    assert!(report.pages_scanned >= 3);
    assert_eq!(report.pages_scanned, 3);
    assert_eq!(report.objects_scanned, 1250);
    assert_eq!(report.objects_deleted, 1248);

    let mut expected_kept = vec![young_key, active_key];
    expected_kept.sort();
    assert_eq!(f.store.keys(), expected_kept);

    // Repeated continuation token must fail with Upstream rather than looping forever.
    f.store.set_list_page_size(None);
    let dup_store = Arc::new(AdversarialListStore {
        inner: f.store.clone(),
        extra_keys: Vec::new(),
        override_next_token: Some("same-token".to_owned()),
    });
    let dup_deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: dup_store,
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let err = run_egress_gc_once(&dup_deps).await.unwrap_err();
    assert!(matches!(err, BlobError::Upstream(_)), "got {err:?}");

    // Empty continuation token must also be rejected.
    let empty_store = Arc::new(AdversarialListStore {
        inner: f.store.clone(),
        extra_keys: Vec::new(),
        override_next_token: Some(String::new()),
    });
    let empty_deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: empty_store,
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let err = run_egress_gc_once(&empty_deps).await.unwrap_err();
    assert!(matches!(err, BlobError::Upstream(_)), "got {err:?}");

    f.finish().await;
}

#[tokio::test]
async fn egress_gc_skips_when_advisory_lock_held_and_releases_afterwards() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let key = format!("egress/{org_id}/locked-sweep.mp4");
    f.store.put(&key, &mp4_sample(), "video/mp4", "locked.mp4");
    f.store.set_last_modified_ms(&key, old_ms);

    let (entered, release) = f.store.arm_list_pause();
    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };

    let deps1 = deps.clone();
    let handle1 = tokio::spawn(async move { run_egress_gc_once(&deps1).await });
    entered.notified().await;

    let report2 = run_egress_gc_once(&deps).await.unwrap();
    assert!(report2.skipped_locked);
    assert_eq!(report2.pages_scanned, 0);
    assert_eq!(report2.objects_scanned, 0);
    assert_eq!(report2.objects_deleted, 0);
    assert_eq!(report2.blobs_deleted, 0);
    assert_eq!(f.store.list_calls(), 1);

    release.notify_one();
    let report1 = handle1.await.unwrap().unwrap();
    assert!(!report1.skipped_locked);
    assert_eq!(report1.objects_deleted, 1);

    let report3 = run_egress_gc_once(&deps).await.unwrap();
    assert!(!report3.skipped_locked);
    assert_eq!(report3.objects_scanned, 0);

    f.finish().await;
}

#[tokio::test]
async fn egress_gc_keeps_object_registered_or_activated_while_gc_runs() {
    // Case A: object registered into `blobs` while GC is between batch pre-filter and locked delete.
    {
        let f = Fixture::new().await;
        create_test_recordings_table(&f.db.pool).await;
        let org_id = f.create_org("Org").await;
        let now_ms = db_now_ms(&f.db.pool).await;
        let old_ms = now_ms - 25 * 3_600 * 1_000;
        let key = format!("egress/{org_id}/race-register.mp4");
        f.store.put(&key, &mp4_sample(), "video/mp4", "race.mp4");
        f.store.set_last_modified_ms(&key, old_ms);

        let (active_keys, entered, release) = PausingActiveEgressKeys::new();
        let deps = EgressGcDeps {
            pool: f.db.pool.clone(),
            store: f.store.clone(),
            active_keys,
        };

        let gc_task = tokio::spawn(async move { run_egress_gc_once(&deps).await });
        entered.notified().await;

        let blob = f
            .service
            .register_server_object(org_id, &key, "race.mp4", "video/mp4", 1024)
            .await
            .unwrap();
        release.notify_one();

        let report = gc_task.await.unwrap().unwrap();
        assert_eq!(report.objects_deleted, 0);
        assert_eq!(f.store.keys(), vec![key]);
        let row_count: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
            .bind(blob.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
        assert_eq!(row_count, 1);

        f.finish().await;
    }

    // Case B: key inserted into ActiveEgressKeys while GC is between batch pre-filter and locked delete.
    {
        let f = Fixture::new().await;
        create_test_recordings_table(&f.db.pool).await;
        let org_id = f.create_org("Org").await;
        let now_ms = db_now_ms(&f.db.pool).await;
        let old_ms = now_ms - 25 * 3_600 * 1_000;
        let key = format!("egress/{org_id}/race-activate.mp4");
        f.store.put(&key, &mp4_sample(), "video/mp4", "race.mp4");
        f.store.set_last_modified_ms(&key, old_ms);

        let (active_keys, entered, release) = PausingActiveEgressKeys::new();
        let deps = EgressGcDeps {
            pool: f.db.pool.clone(),
            store: f.store.clone(),
            active_keys,
        };

        let gc_task = tokio::spawn(async move { run_egress_gc_once(&deps).await });
        entered.notified().await;

        sqlx::query(
            "INSERT INTO test_recordings (id, state, egress_key) VALUES ($1, 'starting', $2)",
        )
        .bind(Uuid::now_v7())
        .bind(&key)
        .execute(&f.db.pool)
        .await
        .unwrap();
        release.notify_one();

        let report = gc_task.await.unwrap().unwrap();
        assert_eq!(report.objects_deleted, 0);
        assert_eq!(f.store.keys(), vec![key]);

        f.finish().await;
    }
}

#[tokio::test]
async fn egress_gc_loop_runs_and_shuts_down_promptly_and_tolerates_delete_error() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let key = format!("egress/{org_id}/loop-orphan.mp4");
    f.store.put(&key, &mp4_sample(), "video/mp4", "loop.mp4");
    f.store.set_last_modified_ms(&key, old_ms);

    // Verify S3 delete errors are logged and do not abort the GC pass.
    f.store.state.lock().unwrap().fail_delete = Some(StoreError::Upstream("s3 503".to_owned()));
    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let err_report = run_egress_gc_once(&deps).await.unwrap();
    assert_eq!(err_report.objects_scanned, 1);
    assert_eq!(err_report.objects_deleted, 0);
    assert_eq!(f.store.keys(), vec![key.clone()]);

    // Clear the injected failure and verify run_egress_gc_loop cleans it up and exits promptly.
    f.store.state.lock().unwrap().fail_delete = None;
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handle = tokio::spawn(run_egress_gc_loop(deps, EGRESS_GC_INTERVAL, shutdown_rx));

    // Wait briefly until the initial pass deletes the object, then signal shutdown.
    for _ in 0..50 {
        if f.store.keys().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(f.store.keys().is_empty());

    let _ = EGRESS_GC_MIN_AGE;
    shutdown_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("egress gc loop should exit promptly on shutdown")
        .unwrap();

    f.finish().await;
}

#[tokio::test]
async fn insert_server_object_in_tx_refuses_object_deleted_by_gc_between_verify_and_insert() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let mp4 = mp4_sample();
    let key = format!("egress/{org_id}/gc-raced.mp4");
    f.store.put(&key, &mp4, "video/mp4", "raced.mp4");
    f.store.set_last_modified_ms(&key, old_ms);

    let verified = f
        .service
        .verify_server_object(&key, "video/mp4", 1024)
        .await
        .unwrap();

    // GC runs between the verify and the insert: the >24h object has no blobs row and no active
    // recording, so egress_gc deletes it from S3.
    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let report = run_egress_gc_once(&deps).await.unwrap();
    assert_eq!(report.objects_deleted, 1);
    assert!(f.store.keys().is_empty());

    // The insert must never create a dangling `ready` row pointing at the deleted object.
    let mut tx = f.db.pool.begin().await.unwrap();
    let err = f
        .service
        .insert_server_object_in_tx(
            &mut tx,
            NewServerObject {
                org_id,
                storage_key: &key,
                filename: "raced.mp4",
                content_type: "video/mp4",
                detected_type: "video/mp4",
                size_bytes: verified.size_bytes,
                sha256: verified.sha256,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, BlobError::NotFound), "{err:?}");
    tx.rollback().await.unwrap();

    let row_count: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE org_id = $1")
        .bind(org_id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(row_count, 0);

    f.finish().await;
}

#[tokio::test]
async fn egress_gc_fails_promptly_on_cycling_continuation_tokens_and_releases_lock() {
    let f = Fixture::new().await;
    let cycling_store = Arc::new(CyclingTokenStore {
        inner: f.store.clone(),
        tokens: Mutex::new(VecDeque::from(["token-a".to_owned(), "token-b".to_owned()])),
        list_calls: AtomicUsize::new(0),
    });
    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: cycling_store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };

    // token-a -> token-b -> token-a: the repeated token must end the pass after two pages
    // instead of paging forever under the global advisory lock.
    let err = tokio::time::timeout(Duration::from_secs(5), run_egress_gc_once(&deps))
        .await
        .expect("cycling continuation tokens must fail promptly, not loop forever")
        .unwrap_err();
    assert!(matches!(err, BlobError::Upstream(_)), "{err:?}");
    assert_eq!(cycling_store.list_calls(), 3);

    // The failed pass released the global advisory lock: a following GC call runs, not skips.
    let plain_deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let report = run_egress_gc_once(&plain_deps).await.unwrap();
    assert!(!report.skipped_locked);
    assert_eq!(report.objects_scanned, 0);

    f.finish().await;
}

#[tokio::test]
async fn egress_gc_loop_shutdown_interrupts_a_paused_pass_and_releases_the_lock() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let key = format!("egress/{org_id}/shutdown-race.mp4");
    f.store.put(&key, &mp4_sample(), "video/mp4", "race.mp4");
    f.store.set_last_modified_ms(&key, old_ms);

    let (entered, release) = f.store.arm_list_pause();
    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let loop_deps = deps.clone();
    let handle = tokio::spawn(run_egress_gc_loop(
        loop_deps,
        EGRESS_GC_INTERVAL,
        shutdown_rx,
    ));

    // The loop's first pass pauses mid-list_prefix, after acquiring the global advisory lock.
    entered.notified().await;
    assert_eq!(f.store.list_calls(), 1);

    shutdown_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("shutdown must interrupt the paused pass and stop the loop promptly")
        .unwrap();
    release.notify_one();

    // Dropping the cancelled pass closed its detached lock connection, so PostgreSQL releases
    // the global advisory lock; retry briefly while the socket EOF registers server-side.
    let mut report = None;
    for _ in 0..50 {
        let attempt = run_egress_gc_once(&deps).await.unwrap();
        if !attempt.skipped_locked {
            report = Some(attempt);
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let report = report.expect("a following GC call must reacquire the advisory lock");
    assert_eq!(report.objects_deleted, 1);
    assert!(f.store.keys().is_empty());

    f.finish().await;
}

#[tokio::test]
async fn egress_gc_skips_only_the_key_whose_registration_lock_is_held() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let mp4 = mp4_sample();

    let key1 = format!("egress/{org_id}/held-by-register.mp4");
    let key2 = format!("egress/{org_id}/free-to-delete.mp4");
    f.store.put(&key1, &mp4, "video/mp4", "held.mp4");
    f.store.put(&key2, &mp4, "video/mp4", "free.mp4");
    f.store.set_last_modified_ms(&key1, old_ms);
    f.store.set_last_modified_ms(&key2, old_ms);

    // A concurrent registration transaction holds the per-key advisory lock for key1.
    let mut holder = f.db.pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("achilles_egress_key:{key1}"))
        .execute(&mut *holder)
        .await
        .unwrap();

    let deps = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let started = Instant::now();
    let report = run_egress_gc_once(&deps).await.unwrap();
    // The try-lock skips key1 instantly instead of blocking for the 5 s lock_timeout.
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "gc pass must not block on the held key lock: {:?}",
        started.elapsed()
    );
    assert_eq!(report.objects_deleted, 1);
    assert_eq!(f.store.keys(), vec![key1.clone()]);

    holder.rollback().await.unwrap();

    // With the registration lock released, the next pass deletes the skipped key.
    let report = run_egress_gc_once(&deps).await.unwrap();
    assert_eq!(report.objects_deleted, 1);
    assert!(f.store.keys().is_empty());

    f.finish().await;
}

/// How the proxy stalls a session that sends the trigger SQL.
#[derive(Clone, Copy)]
enum StallMode {
    /// Forward nothing of the request that carries the trigger: the statement never reaches the
    /// server, so it never returns a reply.
    DropRequest,
    /// Forward the request and hold back every reply from its Execute batch on: the server
    /// runs the statement (and takes the lock), but the client never sees the answer.
    HoldReply,
}

/// Starts a TCP proxy in front of PostgreSQL at `host:port` and returns the port it listens on.
/// Each client connection is forwarded until it sends the `stall_on` SQL, searched across read
/// boundaries by keeping the tail of the previous read. From then on the proxy stalls the
/// session per `mode`: a stalled session whose statement never returns. A close from the client
/// still closes the upstream socket, as a kernel would, so the server ends the session and frees
/// its advisory lock. This mirrors the proxy in `achilles-workspace/tests/storage_retry.rs`;
/// that helper is private to that test target, and sharing it means extracting cross-crate test
/// support for fifty lines.
async fn start_stalling_proxy(
    host: String,
    port: u16,
    stall_on: &'static [u8],
    mode: StallMode,
) -> u16 {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (client, _) = listener.accept().await.unwrap();
            let host = host.clone();
            tokio::spawn(async move {
                let Ok(server) = TcpStream::connect((host.as_str(), port)).await else {
                    return;
                };
                let (mut client_read, mut client_write) = client.into_split();
                let (mut server_read, mut server_write) = server.into_split();
                // Set before the trigger request is forwarded, so the reply it produces can
                // never be forwarded either. Parking (not closing) keeps the client socket
                // open: the client must stall, not see an EOF.
                let hold_reply = Arc::new(AtomicBool::new(false));
                let to_client = {
                    let hold_reply = Arc::clone(&hold_reply);
                    tokio::spawn(async move {
                        let mut buf = vec![0_u8; 16 * 1024];
                        loop {
                            match server_read.read(&mut buf).await {
                                Ok(0) | Err(_) => break,
                                Ok(n) => {
                                    if hold_reply.load(Ordering::SeqCst) {
                                        std::future::pending::<()>().await;
                                    }
                                    if client_write.write_all(&buf[..n]).await.is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                    })
                };
                let mut stalled = false;
                // The last bytes forwarded, so a trigger split over two reads still matches.
                let mut tail: Vec<u8> = Vec::new();
                // Unparsed client bytes for HoldReply, which watches whole messages: holding
                // the reply to Parse only stalls the prepare round trip, and the statement
                // never executes. The reply held must be the Execute batch's.
                let mut pending: Vec<u8> = Vec::new();
                let mut started = false;
                let mut parse_seen = false;
                let mut buf = vec![0_u8; 16 * 1024];
                loop {
                    match client_read.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let chunk = &buf[..n];
                            match mode {
                                StallMode::DropRequest => {
                                    let mut seen = tail.clone();
                                    seen.extend_from_slice(chunk);
                                    let found = !stalled
                                        && seen.windows(stall_on.len()).any(|w| w == stall_on);
                                    if found {
                                        stalled = true;
                                    }
                                    if stalled {
                                        continue;
                                    }
                                    if server_write.write_all(chunk).await.is_err() {
                                        break;
                                    }
                                    let keep = stall_on.len() - 1;
                                    let from = seen.len().saturating_sub(keep);
                                    tail = seen[from..].to_vec();
                                }
                                StallMode::HoldReply => {
                                    pending.extend_from_slice(chunk);
                                    loop {
                                        if !started {
                                            if pending.len() < 8 {
                                                break;
                                            }
                                            let code = i32::from_be_bytes(
                                                pending[4..8].try_into().unwrap(),
                                            );
                                            // An SSLRequest is followed by a Startup message,
                                            // which has no type byte either; only the Startup
                                            // ends this phase.
                                            let (total, is_startup) = if code == 80877103 {
                                                (8, false)
                                            } else {
                                                (
                                                    i32::from_be_bytes(
                                                        pending[0..4].try_into().unwrap(),
                                                    )
                                                        as usize,
                                                    true,
                                                )
                                            };
                                            if pending.len() < total {
                                                break;
                                            }
                                            pending.drain(..total);
                                            started = is_startup;
                                            continue;
                                        }
                                        if pending.len() < 5 {
                                            break;
                                        }
                                        let len =
                                            i32::from_be_bytes(pending[1..5].try_into().unwrap());
                                        if !(4..=100_000_000).contains(&len) {
                                            pending.clear();
                                            break;
                                        }
                                        let total = 1 + len as usize;
                                        if pending.len() < total {
                                            break;
                                        }
                                        let ty = pending[0];
                                        if ty == b'P'
                                            && pending[..total]
                                                .windows(stall_on.len())
                                                .any(|w| w == stall_on)
                                        {
                                            parse_seen = true;
                                        }
                                        if ty == b'E' && parse_seen {
                                            hold_reply.store(true, Ordering::SeqCst);
                                        }
                                        pending.drain(..total);
                                    }
                                    if server_write.write_all(chunk).await.is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
                // The client closed its side: close the upstream socket too, as a kernel would.
                drop(server_write);
                to_client.abort();
            });
        }
    });
    local
}

/// The advisory locks held in `pool`'s database, counted in `pg_locks`.
async fn advisory_locks_held(pool: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted \
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

/// A pool whose connections run through a proxy that stalls the session sending `stall_on`.
/// `application_name`, when given, tags every session the pool opens in `pg_stat_activity`.
async fn proxied_pool(
    f: &Fixture,
    stall_on: &'static [u8],
    mode: StallMode,
    application_name: Option<&str>,
) -> PgPool {
    use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
    use std::str::FromStr;
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let mut opts = PgConnectOptions::from_str(&url).unwrap();
    if let Some(name) = application_name {
        opts = opts.application_name(name);
    }
    let port =
        start_stalling_proxy(opts.get_host().to_owned(), opts.get_port(), stall_on, mode).await;
    PgPoolOptions::new()
        .max_connections(4)
        .connect_with(opts.host("127.0.0.1").port(port).database(f.db.db_name()))
        .await
        .unwrap()
}

/// Waits until no advisory lock is held in `pool`'s database, or fails after five seconds.
async fn assert_lock_free(pool: &PgPool) {
    let mut held = advisory_locks_held(pool).await;
    let deadline = Instant::now() + Duration::from_secs(5);
    while held > 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
        held = advisory_locks_held(pool).await;
    }
    assert_eq!(held, 0, "the advisory lock is still held");
}

/// A sweep whose lock session stalls on the release returns within the release limit with its
/// result, frees the lock once the session closes, and leaves the next sweep free to take it.
#[tokio::test]
async fn egress_gc_lock_release_returns_when_the_session_stalls() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let now_ms = db_now_ms(&f.db.pool).await;
    let old_ms = now_ms - 25 * 3_600 * 1_000;
    let key = format!("egress/{org_id}/stalled-release.mp4");
    f.store.put(&key, &mp4_sample(), "video/mp4", "stalled.mp4");
    f.store.set_last_modified_ms(&key, old_ms);
    let proxied = proxied_pool(&f, b"pg_advisory_unlock", StallMode::DropRequest, None).await;
    let deps = EgressGcDeps {
        pool: proxied.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };

    // Without a release limit the sweep never returns, and this outer limit fails the test.
    let started = Instant::now();
    let first = tokio::time::timeout(Duration::from_secs(20), run_egress_gc_once(&deps))
        .await
        .expect("the sweep did not return within 20 s: the lock release has no time limit");
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_secs(4),
        "the release did not stall ({elapsed:?}), so this test proves nothing"
    );
    // The release limit is 5 s. The bound leaves 7 s for the rest of the sweep on a busy runner,
    // and is still far below the 20 s outer limit that proves the hang.
    assert!(
        elapsed < Duration::from_secs(12),
        "the release took {elapsed:?}, more than the 5 s release limit and a 7 s margin"
    );
    let report = first.unwrap();
    assert!(!report.skipped_locked, "the first sweep was skipped");
    assert_eq!(
        report.objects_deleted, 1,
        "the sweep result is returned although only the release failed"
    );

    // The proxy closed the stalled session, so PostgreSQL frees the lock shortly after.
    assert_lock_free(&f.db.pool).await;

    let direct = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let second = run_egress_gc_once(&direct).await.unwrap();
    assert!(
        !second.skipped_locked,
        "the second sweep was skipped: the lock leaked"
    );
    assert_eq!(second.objects_scanned, 0);

    proxied.close().await;
    f.finish().await;
}

/// Sessions in this database tagged `application_name` in `pg_stat_activity`.
async fn tagged_sessions(pool: &PgPool, application_name: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM pg_stat_activity WHERE application_name = $1")
        .bind(application_name)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The harder stall: the proxy forwards the try-lock, PostgreSQL takes the lock, and only the
/// reply is held back. The sweep still fails within the limit as a timeout, dropping the
/// session frees the lock, no session from the pool survives it, and the next sweep takes the
/// lock.
#[tokio::test]
async fn egress_gc_lock_acquire_returns_when_the_session_stalls() {
    let f = Fixture::new().await;
    let proxied = proxied_pool(
        &f,
        b"pg_try_advisory_lock",
        StallMode::HoldReply,
        Some("egress_gc_stall"),
    )
    .await;
    let deps = EgressGcDeps {
        pool: proxied.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };

    let started = Instant::now();
    let task = tokio::spawn(async move { run_egress_gc_once(&deps).await });

    // The lock is taken server-side while its reply is held: this sweep is stalled mid-acquire,
    // not merely slow to start.
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut held = advisory_locks_held(&f.db.pool).await;
    while held == 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
        held = advisory_locks_held(&f.db.pool).await;
    }
    assert_eq!(
        held, 1,
        "PostgreSQL never took the lock, so the held reply proves nothing"
    );

    // Without an acquire limit the sweep never returns, and this outer limit fails the test.
    let first = tokio::time::timeout(Duration::from_secs(20), task)
        .await
        .expect("the sweep did not return within 20 s: the lock query has no time limit")
        .unwrap();
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_secs(4),
        "the lock query did not stall ({elapsed:?}), so this test proves nothing"
    );
    assert!(
        elapsed < Duration::from_secs(12),
        "the lock query took {elapsed:?}, more than the 5 s limit and a 7 s margin"
    );
    assert!(
        matches!(first.unwrap_err(), BlobError::Timeout),
        "a stalled lock query fails the pass as a timeout"
    );

    // Dropping the timed-out session ends it server-side: the lock is free, and once the pool
    // closes no tagged session survives in the database.
    assert_lock_free(&f.db.pool).await;
    proxied.close().await;
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut sessions = tagged_sessions(&f.db.pool, "egress_gc_stall").await;
    while sessions > 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
        sessions = tagged_sessions(&f.db.pool, "egress_gc_stall").await;
    }
    assert_eq!(
        sessions, 0,
        "the pool still holds a session from the stalled sweep"
    );

    let direct = EgressGcDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        active_keys: Arc::new(NoActiveEgressKeys),
    };
    let second = run_egress_gc_once(&direct).await.unwrap();
    assert!(
        !second.skipped_locked,
        "the second sweep was skipped: the lock leaked"
    );

    f.finish().await;
}
