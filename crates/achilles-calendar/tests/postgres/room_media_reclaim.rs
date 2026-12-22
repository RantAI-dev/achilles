//! A removed room photo or video: its blob row and permission tuples are deleted by the
//! `blob.reclaim` job once nothing references the blob, 24 hours after the last removal, and
//! its S3 object by the post-commit `blob.delete_object` job that reclaim schedules.

use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use achilles_blobs::{
    BLOB_DELETE_OBJECT_JOB, BLOB_RECLAIM_JOB, BoxFuture, ObjectStore, StoreError,
};
use achilles_calendar::{Caller, CreateRoom, MediaPageRequest, RoomMediaService, RoomService};
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use sqlx::PgPool;
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

const IMAGE: &str = "image/png";
const GRACE_SECS: i64 = 86_400;
const PAST_GRACE: i64 = GRACE_SECS + 60;

/// Records each deleted key. `fail_deletes` makes every delete fail with an upstream error.
#[derive(Default)]
struct RecordingStore {
    deleted: Mutex<Vec<String>>,
    fail_deletes: AtomicBool,
}

impl RecordingStore {
    fn deleted_keys(&self) -> Vec<String> {
        self.deleted.lock().unwrap().clone()
    }
}

impl ObjectStore for RecordingStore {
    fn head<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async { Ok(None) })
    }

    fn copy<'a>(&'a self, _from: &'a str, _to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }

    fn read_verified<'a>(
        &'a self,
        _key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<achilles_blobs::VerifiedObject, StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            if self.fail_deletes.load(Ordering::SeqCst) {
                return Err(StoreError::Upstream("injected delete failure".to_owned()));
            }
            self.deleted.lock().unwrap().push(key.to_owned());
            Ok(())
        })
    }
}

fn registry(store: &Arc<RecordingStore>) -> JobRegistry {
    let dyn_store: Arc<dyn ObjectStore> = store.clone();
    achilles_blobs::register_job_handlers(JobRegistry::new(), dyn_store).unwrap()
}

async fn room(pool: &PgPool, owner: &Caller) -> Uuid {
    RoomService::new(pool.clone())
        .create(
            owner,
            CreateRoom {
                name: format!("Reclaim room {}", Uuid::now_v7().simple()),
                floor: None,
                capacity: 8,
                equipment: None,
                color: None,
                is_approval_required: None,
                notes: None,
            },
        )
        .await
        .unwrap()
        .id
}

/// A ready image blob with its object key, as `BlobService::complete` leaves it, and the
/// owner and viewer tuples `BlobService::complete` grants its uploader.
async fn ready_image(pool: &PgPool, org_id: Uuid, uploader: Uuid) -> (Uuid, String) {
    let id = Uuid::now_v7();
    let key = format!("blobs/{org_id}/{id}/final");
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, uploaded_by, \
           status, storage_key, uploaded_at, expires_at, detected_type) \
         VALUES ($1, $2, $3, 2048, $4, 'photo.png', $5, 'ready', $6, now(), \
           now() + interval '1 day', $4)",
    )
    .bind(id)
    .bind(org_id)
    .bind(vec![0u8; 32])
    .bind(IMAGE)
    .bind(uploader)
    .bind(&key)
    .execute(pool)
    .await
    .unwrap();
    for relation in ["owner", "viewer"] {
        sqlx::query(
            "INSERT INTO permission_tuples \
               (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
             VALUES ($1, $2, 'blob', $3, $4, 'user', $5)",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(id)
        .bind(relation)
        .bind(uploader)
        .execute(pool)
        .await
        .unwrap();
    }
    (id, key)
}

async fn attach(pool: &PgPool, owner: &Caller, room_id: Uuid, blob_id: Uuid) -> Uuid {
    RoomMediaService::new(pool.clone())
        .add(owner, room_id, blob_id)
        .await
        .unwrap()
        .id
}

async fn media_in_room(pool: &PgPool, owner: &Caller, room_id: Uuid) -> Vec<Uuid> {
    RoomMediaService::new(pool.clone())
        .list(
            owner,
            room_id,
            MediaPageRequest {
                limit: 50,
                after: None,
            },
        )
        .await
        .unwrap()
        .data
        .into_iter()
        .map(|m| m.id)
        .collect()
}

async fn remove(pool: &PgPool, owner: &Caller, room_id: Uuid, media_id: Uuid) {
    RoomMediaService::new(pool.clone())
        .remove(owner, room_id, media_id)
        .await
        .unwrap();
}

async fn run(pool: &PgPool, registry: &JobRegistry, org_id: Uuid, advance_secs: i64) {
    run_due_jobs_for_org(pool, registry, org_id, None, advance_secs, 100)
        .await
        .unwrap();
}

async fn blob_exists(pool: &PgPool, blob_id: Uuid) -> bool {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM blobs WHERE id = $1)")
        .bind(blob_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn tuple_count(pool: &PgPool, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples WHERE object_type = 'blob' AND object_id = $1",
    )
    .bind(blob_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// `(status, attempts)` of the reclaim jobs naming `blob_id`, oldest first.
async fn reclaim_jobs(pool: &PgPool, org_id: Uuid, blob_id: Uuid) -> Vec<(String, i32)> {
    sqlx::query_as(
        "SELECT status, attempts FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND payload->>'blobId' = $3 \
         ORDER BY run_at, id",
    )
    .bind(org_id)
    .bind(BLOB_RECLAIM_JOB)
    .bind(blob_id.to_string())
    .fetch_all(pool)
    .await
    .unwrap()
}

/// `(status, attempts)` of the `blob.delete_object` jobs naming `key`, oldest first.
async fn delete_object_jobs(pool: &PgPool, org_id: Uuid, key: &str) -> Vec<(String, i32)> {
    sqlx::query_as(
        "SELECT status, attempts FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND payload->>'storageKey' = $3 \
         ORDER BY run_at, id",
    )
    .bind(org_id)
    .bind(BLOB_DELETE_OBJECT_JOB)
    .bind(key)
    .fetch_all(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn remove_schedules_one_reclaim_job_due_after_the_grace_period() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let (blob_id, _key) = ready_image(&db.pool, org_id, owner.user_id).await;
    let media_id = attach(&db.pool, &owner, room_id, blob_id).await;

    remove(&db.pool, &owner, room_id, media_id).await;

    let due_in_a_minute: bool = sqlx::query_scalar(
        "SELECT count(*) = 1 FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND status = 'pending' \
           AND payload->>'blobId' = $3 AND dedupe_key IS NULL \
           AND abs(extract(epoch FROM (run_at - now())) - $4) < 60",
    )
    .bind(org_id)
    .bind(BLOB_RECLAIM_JOB)
    .bind(blob_id.to_string())
    .bind(GRACE_SECS as f64)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(due_in_a_minute);

    db.finish().await;
}

#[tokio::test]
async fn nothing_runs_before_the_grace_period_ends() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let (blob_id, _key) = ready_image(&db.pool, org_id, owner.user_id).await;
    let media_id = attach(&db.pool, &owner, room_id, blob_id).await;
    remove(&db.pool, &owner, room_id, media_id).await;
    let store = Arc::new(RecordingStore::default());
    let registry = registry(&store);

    run(&db.pool, &registry, org_id, 23 * 3600).await;

    assert!(blob_exists(&db.pool, blob_id).await);
    assert!(store.deleted_keys().is_empty());
    db.finish().await;
}

#[tokio::test]
async fn past_the_grace_period_the_blob_object_tuples_and_audit_are_deleted() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let (blob_id, key) = ready_image(&db.pool, org_id, owner.user_id).await;
    let media_id = attach(&db.pool, &owner, room_id, blob_id).await;
    remove(&db.pool, &owner, room_id, media_id).await;
    let store = Arc::new(RecordingStore::default());
    let registry = registry(&store);

    run(&db.pool, &registry, org_id, PAST_GRACE).await;

    assert!(!blob_exists(&db.pool, blob_id).await);
    assert_eq!(store.deleted_keys(), vec![key]);
    assert_eq!(tuple_count(&db.pool, blob_id).await, 0);
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs \
         WHERE org_id = $1 AND action = 'blob.deleted' AND actor_type = 'system' \
           AND object_type = 'blob' AND object_id = $2 AND outcome = 'succeeded' \
           AND metadata = '{\"reason\": \"unreferenced\"}'::jsonb",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(audits, 1);
    db.finish().await;
}

#[tokio::test]
async fn a_blob_still_attached_to_another_room_is_kept_and_its_job_completes() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner).await;
    let room_b = room(&db.pool, &owner).await;
    let (blob_id, _key) = ready_image(&db.pool, org_id, owner.user_id).await;
    let in_a = attach(&db.pool, &owner, room_a, blob_id).await;
    attach(&db.pool, &owner, room_b, blob_id).await;
    remove(&db.pool, &owner, room_a, in_a).await;
    let store = Arc::new(RecordingStore::default());
    let registry = registry(&store);

    run(&db.pool, &registry, org_id, PAST_GRACE).await;

    assert!(blob_exists(&db.pool, blob_id).await);
    assert!(store.deleted_keys().is_empty());
    assert_eq!(
        reclaim_jobs(&db.pool, org_id, blob_id).await,
        vec![("completed".to_owned(), 0)]
    );
    db.finish().await;
}

#[tokio::test]
async fn a_blob_attached_again_to_the_same_room_within_the_grace_is_kept() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let (blob_id, _key) = ready_image(&db.pool, org_id, owner.user_id).await;
    let first = attach(&db.pool, &owner, room_id, blob_id).await;
    remove(&db.pool, &owner, room_id, first).await;
    attach(&db.pool, &owner, room_id, blob_id).await;
    let store = Arc::new(RecordingStore::default());
    let registry = registry(&store);

    run(&db.pool, &registry, org_id, PAST_GRACE).await;

    assert!(blob_exists(&db.pool, blob_id).await);
    assert!(store.deleted_keys().is_empty());
    assert_eq!(media_in_room(&db.pool, &owner, room_id).await.len(), 1);
    // Kept by the foreign key on the first run, not by a failed attempt waiting for a retry.
    assert_eq!(
        reclaim_jobs(&db.pool, org_id, blob_id).await,
        vec![("completed".to_owned(), 0)]
    );
    db.finish().await;
}

#[tokio::test]
async fn a_failed_object_delete_is_retried_after_commit_and_the_retry_finishes_it() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let (blob_id, key) = ready_image(&db.pool, org_id, owner.user_id).await;
    let media_id = attach(&db.pool, &owner, room_id, blob_id).await;
    remove(&db.pool, &owner, room_id, media_id).await;
    let store = Arc::new(RecordingStore::default());
    let registry = registry(&store);

    store.fail_deletes.store(true, Ordering::SeqCst);
    run(&db.pool, &registry, org_id, PAST_GRACE).await;

    // The reclaim committed: row and tuples are gone, the object is still there, and the
    // post-commit delete is pending its retry.
    assert!(!blob_exists(&db.pool, blob_id).await);
    assert_eq!(tuple_count(&db.pool, blob_id).await, 0);
    assert!(store.deleted_keys().is_empty());
    assert_eq!(
        reclaim_jobs(&db.pool, org_id, blob_id).await,
        vec![("completed".to_owned(), 0)]
    );
    assert_eq!(
        delete_object_jobs(&db.pool, org_id, &key).await,
        vec![("pending".to_owned(), 1)]
    );

    // The retry is due one backoff after the first run's advanced clock, so this run advances
    // past that clock too.
    store.fail_deletes.store(false, Ordering::SeqCst);
    run(&db.pool, &registry, org_id, 2 * PAST_GRACE).await;

    assert!(!blob_exists(&db.pool, blob_id).await);
    assert_eq!(store.deleted_keys(), vec![key.clone()]);
    assert_eq!(
        reclaim_jobs(&db.pool, org_id, blob_id).await,
        vec![("completed".to_owned(), 0)]
    );
    assert_eq!(
        delete_object_jobs(&db.pool, org_id, &key).await,
        vec![("completed".to_owned(), 1)]
    );
    db.finish().await;
}

#[tokio::test]
async fn the_grace_period_counts_from_the_last_removal() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_a = room(&db.pool, &owner).await;
    let room_b = room(&db.pool, &owner).await;
    let (blob_id, key) = ready_image(&db.pool, org_id, owner.user_id).await;
    let in_a = attach(&db.pool, &owner, room_a, blob_id).await;
    let in_b = attach(&db.pool, &owner, room_b, blob_id).await;
    remove(&db.pool, &owner, room_a, in_a).await;
    // The first removal happened an hour before the second: move its job's run time back an
    // hour, so the two removals are an hour apart on the database clock.
    sqlx::query(
        "UPDATE scheduled_jobs SET run_at = run_at - interval '1 hour' \
         WHERE org_id = $1 AND kind = $2 AND payload->>'blobId' = $3",
    )
    .bind(org_id)
    .bind(BLOB_RECLAIM_JOB)
    .bind(blob_id.to_string())
    .execute(&db.pool)
    .await
    .unwrap();
    remove(&db.pool, &owner, room_b, in_b).await;
    let store = Arc::new(RecordingStore::default());
    let registry = registry(&store);

    // 24 hours after the first removal, the blob still exists.
    run(&db.pool, &registry, org_id, GRACE_SECS - 3600 + 60).await;
    assert!(blob_exists(&db.pool, blob_id).await);
    assert!(store.deleted_keys().is_empty());

    // 24 hours after the second removal, it is gone.
    run(&db.pool, &registry, org_id, PAST_GRACE).await;
    assert!(!blob_exists(&db.pool, blob_id).await);
    assert_eq!(store.deleted_keys(), vec![key]);
    db.finish().await;
}

#[tokio::test]
async fn deleting_the_org_removes_its_media_blobs_and_reclaim_jobs() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let (kept_blob, _k1) = ready_image(&db.pool, org_id, owner.user_id).await;
    let (removed_blob, _k2) = ready_image(&db.pool, org_id, owner.user_id).await;
    attach(&db.pool, &owner, room_id, kept_blob).await;
    let removed = attach(&db.pool, &owner, room_id, removed_blob).await;
    remove(&db.pool, &owner, room_id, removed).await;

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(org_id)
        .execute(&db.pool)
        .await
        .unwrap();

    for table in ["blobs", "meeting_room_media", "scheduled_jobs"] {
        let rows: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT count(*) FROM {table} WHERE org_id = $1"
        )))
        .bind(org_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(rows, 0, "{table} still has rows of the deleted org");
    }
    db.finish().await;
}

#[tokio::test]
async fn removing_a_photo_with_a_thumbnail_deletes_both_blobs() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let (photo, photo_key) = ready_image(&db.pool, org_id, owner.user_id).await;
    let (thumbnail, thumbnail_key) = ready_image(&db.pool, org_id, owner.user_id).await;
    let media_id = RoomMediaService::new(db.pool.clone())
        .add_with_thumbnail(&owner, room_id, photo, Some(thumbnail))
        .await
        .unwrap()
        .id;
    remove(&db.pool, &owner, room_id, media_id).await;
    let store = Arc::new(RecordingStore::default());
    let registry = registry(&store);

    run(&db.pool, &registry, org_id, PAST_GRACE).await;

    assert!(!blob_exists(&db.pool, photo).await);
    assert!(!blob_exists(&db.pool, thumbnail).await);
    let mut deleted = store.deleted_keys();
    deleted.sort();
    let mut expected = vec![photo_key, thumbnail_key];
    expected.sort();
    assert_eq!(deleted, expected);
    db.finish().await;
}
