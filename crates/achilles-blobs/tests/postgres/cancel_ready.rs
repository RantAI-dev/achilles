//! Cancelling a `ready` blob nobody references (W4-41): the uploader gets `Ok`, the row and its
//! tuples stay, the final object is not deleted in the request, `blob.reclaim` is scheduled, and a
//! repeat cancel is `Ok` again. While any reference kind exists the answer is `Conflict` and nothing
//! is released or scheduled. Reference kinds are the NO ACTION foreign keys `blob.reclaim` relies on:
//! Drive versions and thumbnails, the refs ledger, CRDT pins, chat attachments (voice included),
//! room media and thumbnails, and recordings.

use std::sync::Arc;

use achilles_blobs::{
    BLOB_RECLAIM_JOB, BlobQuotaGuard, BlobService, register_job_handlers_with_quota_guard,
    schedule_blob_reclaim,
};
use achilles_core::s3_config::S3Config;
use achilles_db::jobs::{DueJob, JobContext, JobRegistry, ScheduledJobHandler, run_due_job};
use serde_json::json;
use sqlx::PgConnection;

use super::*;

/// Records releases; the real ledger arithmetic is proven in the server suite with the Pg guard.
#[derive(Clone, Default)]
struct CountingGuard {
    releases: Arc<Mutex<Vec<Uuid>>>,
}

impl BlobQuotaGuard for CountingGuard {
    fn reserve<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
        _size_bytes: i64,
        _ttl: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn release<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            self.releases.lock().unwrap().push(blob_id);
            Ok(())
        })
    }

    fn extend<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }
}

fn guarded_service(f: &Fixture, guard: CountingGuard) -> BlobService {
    BlobService::new(
        f.db.pool.clone(),
        f.perm.clone(),
        f.store.clone(),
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
    .with_quota_guard(Arc::new(guard))
}

async fn make_ready(f: &Fixture, service: &BlobService, who: &Caller, name: &str) -> Uuid {
    let data = format!("ready-bytes-{name}").into_bytes();
    let created = service
        .create(who, new_blob(name, "text/plain", &data))
        .await
        .unwrap();
    f.store.put(
        &staging_key(who.org_id, created.blob.id),
        &data,
        "text/plain",
        name,
    );
    service.complete(who, created.blob.id).await.unwrap();
    created.blob.id
}

async fn reclaim_jobs(f: &Fixture, org_id: Uuid, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2",
    )
    .bind(org_id)
    .bind(blob_id.to_string())
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

async fn cancelled_audits(f: &Fixture, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE object_id = $1 AND action = 'blob.cancelled'",
    )
    .bind(blob_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

async fn blob_status(f: &Fixture, org_id: Uuid, blob_id: Uuid) -> Option<String> {
    sqlx::query_scalar("SELECT status FROM blobs WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(blob_id)
        .fetch_optional(&f.db.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn ready_unattached_cancel_releases_once_keeps_row_and_object_and_is_idempotent() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let guard = CountingGuard::default();
    let service = guarded_service(&f, guard.clone());

    let id = make_ready(&f, &service, &me, "orphan.txt").await;
    let deletes_before = f.store.deletes().len();

    service.cancel(&me, id).await.unwrap();

    assert_eq!(guard.releases.lock().unwrap().clone(), vec![id]);
    assert_eq!(blob_status(&f, org_id, id).await.as_deref(), Some("ready"));
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM permission_tuples WHERE object_type = 'blob' AND object_id = $1",
        )
        .bind(id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap(),
        2,
        "tuples stay: the row is reclaimed later, not deleted in the request"
    );
    assert_eq!(
        f.store.deletes().len(),
        deletes_before,
        "the final object is never deleted inside the cancel request"
    );
    assert_eq!(reclaim_jobs(&f, org_id, id).await, 1);
    assert_eq!(cancelled_audits(&f, id).await, 1);
    assert!(matches!(service.get(&me, id).await, Ok(blob) if blob.id == id));

    // A second cancel is the same success.
    service.cancel(&me, id).await.unwrap();
    assert_eq!(blob_status(&f, org_id, id).await.as_deref(), Some("ready"));
    assert_eq!(f.store.deletes().len(), deletes_before);
    assert_eq!(reclaim_jobs(&f, org_id, id).await, 1);
    assert_eq!(cancelled_audits(&f, id).await, 1);
    f.finish().await;
}

/// A repeat cancel writes nothing while its reclaim already waits: three cancels (a Chat-style
/// blob, never any reservation) leave exactly one pending job and one audit row.
#[tokio::test]
async fn ready_cancel_three_times_writes_one_job_and_one_audit() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let service = guarded_service(&f, CountingGuard::default());

    let id = make_ready(&f, &service, &me, "chat-orphan.txt").await;
    for _ in 0..3 {
        service.cancel(&me, id).await.unwrap();
    }
    assert_eq!(reclaim_jobs(&f, org_id, id).await, 1);
    assert_eq!(cancelled_audits(&f, id).await, 1);
    f.finish().await;
}

/// A reclaim another path scheduled (prune, room media removal) is the waiting job a cancel
/// repeats against: the cancel still answers success and writes no job and no audit row.
#[tokio::test]
async fn ready_cancel_after_other_path_scheduled_reclaim_writes_nothing() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let service = guarded_service(&f, CountingGuard::default());

    let id = make_ready(&f, &service, &me, "pruned.txt").await;
    let mut conn = f.db.pool.acquire().await.unwrap();
    schedule_blob_reclaim(&mut conn, org_id, id).await.unwrap();
    drop(conn);

    service.cancel(&me, id).await.unwrap();
    service.cancel(&me, id).await.unwrap();
    assert_eq!(reclaim_jobs(&f, org_id, id).await, 1);
    assert_eq!(cancelled_audits(&f, id).await, 0);
    f.finish().await;
}

/// Two cancels at the same moment, 20 rounds on fresh blobs: the blob row lock orders them, so
/// exactly one job and one audit row land.
#[tokio::test]
async fn two_concurrent_ready_cancels_write_one_job_and_one_audit() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let guard = CountingGuard::default();
    let first_service = Arc::new(guarded_service(&f, guard.clone()));
    let second_service = Arc::new(guarded_service(&f, guard));

    for round in 0..20 {
        let id = make_ready(&f, &first_service, &me, &format!("race{round}.txt")).await;
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let spawn_cancel = |service: Arc<BlobService>, barrier: Arc<tokio::sync::Barrier>| {
            let me = me.clone();
            tokio::spawn(async move {
                barrier.wait().await;
                service.cancel(&me, id).await
            })
        };
        let first = spawn_cancel(first_service.clone(), barrier.clone());
        let second = spawn_cancel(second_service.clone(), barrier);
        first.await.unwrap().unwrap();
        second.await.unwrap().unwrap();
        assert_eq!(reclaim_jobs(&f, org_id, id).await, 1, "round {round}");
        assert_eq!(cancelled_audits(&f, id).await, 1, "round {round}");
    }
    f.finish().await;
}

#[tokio::test]
async fn ready_cancel_answers_today_for_other_people() {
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

    let id = make_ready(&f, &f.service, &c_member, "mine.txt").await;
    assert!(matches!(
        f.service.cancel(&c_peer, id).await,
        Err(BlobError::Denied)
    ));
    assert!(matches!(
        f.service.cancel(&c_stranger, id).await,
        Err(BlobError::NotFound)
    ));
    assert!(matches!(
        f.service.cancel(&c_member, Uuid::nil()).await,
        Err(BlobError::NotFound)
    ));

    let guest_blob = make_ready(&f, &f.service, &c_guest, "guest.txt").await;
    f.service.cancel(&c_guest, guest_blob).await.unwrap();
    f.finish().await;
}

/// Inserts one Drive asset row owned by `user_id` and returns its id.
async fn insert_asset(f: &Fixture, org_id: Uuid, owner_id: Uuid, kind: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, $3, 'Asset', $4)",
    )
    .bind(id)
    .bind(org_id)
    .bind(kind)
    .bind(owner_id)
    .execute(&f.db.pool)
    .await
    .unwrap();
    id
}

/// Asserts `cancel` conflicts while the reference `blob_id` has exists, then succeeds after
/// `cleanup` removes it. `cleanup` runs the SQL that deletes the referencing rows.
async fn assert_conflict_until_cleaned(
    f: &Fixture,
    service: &BlobService,
    me: &Caller,
    org_id: Uuid,
    blob_id: Uuid,
    cleanup: String,
) {
    assert!(
        matches!(service.cancel(me, blob_id).await, Err(BlobError::Conflict)),
        "cancel must conflict while the blob is referenced"
    );
    assert_eq!(reclaim_jobs(f, org_id, blob_id).await, 0);
    assert_eq!(cancelled_audits(f, blob_id).await, 0);
    assert_eq!(
        blob_status(f, org_id, blob_id).await.as_deref(),
        Some("ready")
    );
    sqlx::raw_sql(sqlx::AssertSqlSafe(cleanup))
        .execute(&f.db.pool)
        .await
        .unwrap();
    service.cancel(me, blob_id).await.unwrap();
}

#[tokio::test]
async fn ready_cancel_conflicts_while_any_reference_kind_exists() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "owner").await;
    let me = caller(org_id, user_id, false);
    let service = &f.service;

    // Drive refcount ledger row.
    let blob = make_ready(&f, service, &me, "refs.txt").await;
    sqlx::query(
        "INSERT INTO workspace_blob_refs (org_id, blob_id, size_bytes, live_ref_count, trashed_ref_count) \
         VALUES ($1, $2, 10, 1, 0)",
    )
    .bind(org_id)
    .bind(blob)
    .execute(&f.db.pool)
    .await
    .unwrap();
    assert_conflict_until_cleaned(
        &f,
        service,
        &me,
        org_id,
        blob,
        format!("DELETE FROM workspace_blob_refs WHERE blob_id = '{blob}'"),
    )
    .await;

    // Drive file version bytes, then a Drive thumbnail (the thumbnail blob is a different blob).
    let asset = insert_asset(&f, org_id, user_id, "file").await;
    let version_blob = make_ready(&f, service, &me, "version.txt").await;
    let thumb_blob = make_ready(&f, service, &me, "thumb.txt").await;
    let version_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, thumbnail_blob_id, created_by) \
         VALUES ($1, $2, $3, 1, $4, $5, $6)",
    )
    .bind(version_id)
    .bind(org_id)
    .bind(asset)
    .bind(version_blob)
    .bind(thumb_blob)
    .bind(user_id)
    .execute(&f.db.pool)
    .await
    .unwrap();
    let cleanup = format!(
        "DELETE FROM workspace_file_versions WHERE id = '{version_id}'; \
         DELETE FROM workspace_assets WHERE id = '{asset}'"
    );
    assert_conflict_until_cleaned(&f, service, &me, org_id, version_blob, cleanup.clone()).await;

    let thumb_asset = insert_asset(&f, org_id, user_id, "file").await;
    let main_blob = make_ready(&f, service, &me, "main.txt").await;
    let thumb2 = make_ready(&f, service, &me, "thumb2.txt").await;
    let version2 = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, thumbnail_blob_id, created_by) \
         VALUES ($1, $2, $3, 1, $4, $5, $6)",
    )
    .bind(version2)
    .bind(org_id)
    .bind(thumb_asset)
    .bind(main_blob)
    .bind(thumb2)
    .bind(user_id)
    .execute(&f.db.pool)
    .await
    .unwrap();
    assert_conflict_until_cleaned(
        &f,
        service,
        &me,
        org_id,
        thumb2,
        format!(
            "DELETE FROM workspace_file_versions WHERE id = '{version2}'; \
             DELETE FROM workspace_assets WHERE id = '{thumb_asset}'"
        ),
    )
    .await;
    f.finish().await;
}

#[tokio::test]
async fn ready_cancel_conflicts_for_pins_chat_voice_rooms_and_recordings() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "owner").await;
    let me = caller(org_id, user_id, false);
    let service = &f.service;

    // CRDT snapshot pin (a Docs/Slides embedded image).
    let blob = make_ready(&f, service, &me, "pin.txt").await;
    let doc_asset = insert_asset(&f, org_id, user_id, "doc").await;
    let snapshot_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO crdt_snapshots \
         (id, org_id, asset_id, generation, compacted_seq, kind, size_bytes, sha256, compression) \
         VALUES ($1, $2, $3, 1, 0, 'working', 1, $4, 'zstd')",
    )
    .bind(snapshot_id)
    .bind(org_id)
    .bind(doc_asset)
    .bind(vec![0_u8; 32])
    .execute(&f.db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_snapshot_blob_pins (id, org_id, asset_id, snapshot_id, blob_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(doc_asset)
    .bind(snapshot_id)
    .bind(blob)
    .execute(&f.db.pool)
    .await
    .unwrap();
    assert_conflict_until_cleaned(
        &f,
        service,
        &me,
        org_id,
        blob,
        format!(
            "DELETE FROM crdt_snapshot_blob_pins WHERE blob_id = '{blob}'; \
             DELETE FROM crdt_snapshots WHERE id = '{snapshot_id}'; \
             DELETE FROM workspace_assets WHERE id = '{doc_asset}'"
        ),
    )
    .await;

    // Chat attachment, and a voice message (same row plus duration/waveform).
    let conversation_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO conversations (id, org_id, kind, name, created_by) \
         VALUES ($1, $2, 'channel', 'general', $3)",
    )
    .bind(conversation_id)
    .bind(org_id)
    .bind(user_id)
    .execute(&f.db.pool)
    .await
    .unwrap();
    for (name, voice) in [("chat.txt", false), ("voice.ogg", true)] {
        let blob = make_ready(&f, service, &me, name).await;
        let message_id = Uuid::now_v7();
        let seq: i64 = if voice { 2 } else { 1 };
        sqlx::query(
            "INSERT INTO messages \
             (id, conversation_id, seq, sender_org_id, sender_id, client_msg_id, request_hash, kind, body) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'text', 'hi')",
        )
        .bind(message_id)
        .bind(conversation_id)
        .bind(seq)
        .bind(org_id)
        .bind(user_id)
        .bind(format!("m{seq}"))
        .bind(vec![0_u8; 32])
        .execute(&f.db.pool)
        .await
        .unwrap();
        if voice {
            sqlx::query(
                "INSERT INTO message_attachments \
                 (id, message_id, conversation_id, blob_id, blob_org_id, position, duration_ms, waveform) \
                 VALUES ($1, $2, $3, $4, $5, 0, 1200, $6)",
            )
            .bind(Uuid::now_v7())
            .bind(message_id)
            .bind(conversation_id)
            .bind(blob)
            .bind(org_id)
            .bind(vec![1_u8, 2, 3])
            .execute(&f.db.pool)
            .await
            .unwrap();
        } else {
            sqlx::query(
                "INSERT INTO message_attachments \
                 (id, message_id, conversation_id, blob_id, blob_org_id, position) \
                 VALUES ($1, $2, $3, $4, $5, 0)",
            )
            .bind(Uuid::now_v7())
            .bind(message_id)
            .bind(conversation_id)
            .bind(blob)
            .bind(org_id)
            .execute(&f.db.pool)
            .await
            .unwrap();
        }
        assert_conflict_until_cleaned(
            &f,
            service,
            &me,
            org_id,
            blob,
            format!(
                "DELETE FROM message_attachments WHERE blob_id = '{blob}'; \
                 DELETE FROM messages WHERE id = '{message_id}'"
            ),
        )
        .await;
    }
    sqlx::query("DELETE FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .execute(&f.db.pool)
        .await
        .unwrap();
    f.finish().await;
}

#[tokio::test]
async fn ready_cancel_conflicts_for_room_media_thumbnails_and_recordings() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "owner").await;
    let me = caller(org_id, user_id, false);
    let service = &f.service;

    let room_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO meeting_rooms (id, org_id, name, capacity) VALUES ($1, $2, 'Room', 5)",
    )
    .bind(room_id)
    .bind(org_id)
    .execute(&f.db.pool)
    .await
    .unwrap();

    // Room photo blob, and a room thumbnail blob (a different blob on the same media row).
    let photo = make_ready(&f, service, &me, "photo.txt").await;
    let finger = make_ready(&f, service, &me, "finger.txt").await;
    let media_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO meeting_room_media \
         (id, org_id, room_id, blob_id, kind, position, created_by, thumbnail_blob_id) \
         VALUES ($1, $2, $3, $4, 'image', 0, $5, $6)",
    )
    .bind(media_id)
    .bind(org_id)
    .bind(room_id)
    .bind(photo)
    .bind(user_id)
    .bind(finger)
    .execute(&f.db.pool)
    .await
    .unwrap();
    let cleanup = format!("DELETE FROM meeting_room_media WHERE id = '{media_id}'");
    assert_conflict_until_cleaned(&f, service, &me, org_id, photo, cleanup.clone()).await;

    let photo2 = make_ready(&f, service, &me, "photo2.txt").await;
    let finger2 = make_ready(&f, service, &me, "finger2.txt").await;
    let media2 = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO meeting_room_media \
         (id, org_id, room_id, blob_id, kind, position, created_by, thumbnail_blob_id) \
         VALUES ($1, $2, $3, $4, 'image', 0, $5, $6)",
    )
    .bind(media2)
    .bind(org_id)
    .bind(room_id)
    .bind(photo2)
    .bind(user_id)
    .bind(finger2)
    .execute(&f.db.pool)
    .await
    .unwrap();
    assert_conflict_until_cleaned(
        &f,
        service,
        &me,
        org_id,
        finger2,
        format!("DELETE FROM meeting_room_media WHERE id = '{media2}'"),
    )
    .await;

    // A ready meeting recording's blob.
    let blob = make_ready(&f, service, &me, "rec.txt").await;
    let meeting_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO meetings \
         (id, org_id, host_org_id, host_user_id, kind, title, livekit_room_name) \
         VALUES ($1, $2, $2, $3, 'instant', 'Call', $4)",
    )
    .bind(meeting_id)
    .bind(org_id)
    .bind(user_id)
    .bind(format!("room-{meeting_id}"))
    .execute(&f.db.pool)
    .await
    .unwrap();
    let recording_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO meeting_recordings \
         (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key, \
          ended_at, end_reason, size_bytes, blob_id) \
         VALUES ($1, $2, $3, 1, 'ready', 'room-x', $4, now(), 'meeting_ended', 10, $5)",
    )
    .bind(recording_id)
    .bind(org_id)
    .bind(meeting_id)
    .bind(format!("egress/{org_id}/{recording_id}.mp4"))
    .bind(blob)
    .execute(&f.db.pool)
    .await
    .unwrap();
    assert_conflict_until_cleaned(
        &f,
        service,
        &me,
        org_id,
        blob,
        format!(
            "DELETE FROM meeting_recordings WHERE id = '{recording_id}'; \
             DELETE FROM meetings WHERE id = '{meeting_id}'"
        ),
    )
    .await;

    sqlx::query("DELETE FROM meeting_rooms WHERE id = $1")
        .bind(room_id)
        .execute(&f.db.pool)
        .await
        .unwrap();
    f.finish().await;
}

/// A guard that holds the reclaim handler at one point until the test lets it through: the
/// second connection then commits its own work while the runner's transaction is still open,
/// which is the exact interleaving the race fixes exist for.
#[derive(Clone)]
struct BlockingGuard {
    entered: Arc<tokio::sync::Notify>,
    gate: Arc<tokio::sync::Notify>,
    block_on: &'static str,
    reserved: bool,
}

impl BlockingGuard {
    fn new(block_on: &'static str, reserved: bool) -> Self {
        Self {
            entered: Arc::new(tokio::sync::Notify::new()),
            gate: Arc::new(tokio::sync::Notify::new()),
            block_on,
            reserved,
        }
    }

    async fn hold(&self, point: &str) {
        if self.block_on == point {
            self.entered.notify_one();
            self.gate.notified().await;
        }
    }
}

impl BlobQuotaGuard for BlockingGuard {
    fn reserve<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
        _size_bytes: i64,
        _ttl: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn release<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            self.hold("release").await;
            Ok(())
        })
    }

    fn extend<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn has_reservation<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<bool, BlobError>> {
        Box::pin(async move {
            self.hold("has_reservation").await;
            Ok(self.reserved)
        })
    }
}

/// Inserts a due pending reclaim for the blob and returns its job id.
async fn insert_due_reclaim(f: &Fixture, org_id: Uuid, blob_id: Uuid) -> Uuid {
    let job_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, payload, run_at) \
         VALUES ($1, $2, $3, $4, now() - interval '1 minute')",
    )
    .bind(job_id)
    .bind(org_id)
    .bind(BLOB_RECLAIM_JOB)
    .bind(json!({ "blobId": blob_id }))
    .execute(&f.db.pool)
    .await
    .unwrap();
    job_id
}

async fn pending_reclaim_jobs(f: &Fixture, org_id: Uuid, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND status = 'pending' \
           AND payload->>'blobId' = $2",
    )
    .bind(org_id)
    .bind(blob_id.to_string())
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

/// The earliest pending reclaim's `run_at` in epoch milliseconds.
async fn pending_reclaim_run_at_ms(f: &Fixture, org_id: Uuid, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM run_at) * 1000)::bigint FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND status = 'pending' \
           AND payload->>'blobId' = $2 ORDER BY run_at ASC LIMIT 1",
    )
    .bind(org_id)
    .bind(blob_id.to_string())
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

fn spawn_reclaim_runner(
    f: &Fixture,
    guard: BlockingGuard,
) -> tokio::task::JoinHandle<Result<Option<achilles_db::jobs::JobOutcome>, sqlx::Error>> {
    let registry = register_job_handlers_with_quota_guard(
        JobRegistry::new(),
        f.store.clone(),
        Arc::new(guard),
    )
    .unwrap();
    let pool = f.db.pool.clone();
    tokio::spawn(async move { run_due_job(&pool, &registry).await })
}

/// Fix 1: a due reclaim whose runner is held inside its deferred return has not committed, so
/// a cancel on a second connection still reads that job as pending. The due job must not count
/// as waiting: the cancel schedules its own job and writes its audit row. A repeat cancel right
/// after still writes nothing.
#[tokio::test]
async fn cancel_schedules_while_due_reclaim_runner_holds_deferred_job() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let service = guarded_service(&f, CountingGuard::default());

    let id = make_ready(&f, &service, &me, "deferred.txt").await;
    insert_due_reclaim(&f, org_id, id).await;
    let guard = BlockingGuard::new("has_reservation", true);
    let runner = spawn_reclaim_runner(&f, guard.clone());
    tokio::time::timeout(Duration::from_secs(20), guard.entered.notified())
        .await
        .expect("the runner reached the reservation check");

    // The runner is held before its deferred return commits; the job still reads pending.
    service.cancel(&me, id).await.unwrap();
    guard.gate.notify_one();
    runner.await.unwrap().unwrap();

    assert_eq!(
        pending_reclaim_jobs(&f, org_id, id).await,
        1,
        "the cancel's own job waits"
    );
    assert_eq!(cancelled_audits(&f, id).await, 1);
    assert_eq!(blob_status(&f, org_id, id).await.as_deref(), Some("ready"));

    service.cancel(&me, id).await.unwrap();
    assert_eq!(
        pending_reclaim_jobs(&f, org_id, id).await,
        1,
        "a repeat cancel writes nothing"
    );
    assert_eq!(cancelled_audits(&f, id).await, 1);
    f.finish().await;
}

/// Fix 2: the reclaim run is held after its first superseded check; a detach then removes the
/// last reference and commits its own job for tomorrow. The run must see that later job after
/// its delete and roll back, so the row and object stay until the later job.
#[tokio::test]
async fn reclaim_keeps_blob_when_detach_commits_later_job_during_run() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let id = make_ready(&f, &f.service, &me, "detach-race.txt").await;
    sqlx::query(
        "INSERT INTO workspace_blob_refs (org_id, blob_id, size_bytes, live_ref_count, trashed_ref_count) \
         VALUES ($1, $2, 10, 1, 0)",
    )
    .bind(org_id)
    .bind(id)
    .execute(&f.db.pool)
    .await
    .unwrap();
    insert_due_reclaim(&f, org_id, id).await;
    let guard = BlockingGuard::new("release", false);
    let runner = spawn_reclaim_runner(&f, guard.clone());
    tokio::time::timeout(Duration::from_secs(20), guard.entered.notified())
        .await
        .expect("the runner reached the quota release");

    // A second connection removes the last reference and commits tomorrow's job.
    let mut purge = f.db.pool.begin().await.unwrap();
    sqlx::query("DELETE FROM workspace_blob_refs WHERE blob_id = $1")
        .bind(id)
        .execute(&mut *purge)
        .await
        .unwrap();
    schedule_blob_reclaim(&mut *purge, org_id, id)
        .await
        .unwrap();
    purge.commit().await.unwrap();

    guard.gate.notify_one();
    runner.await.unwrap().unwrap();

    assert_eq!(
        blob_status(&f, org_id, id).await.as_deref(),
        Some("ready"),
        "the row stays for the detach's own job"
    );
    assert!(
        f.store
            .keys()
            .iter()
            .any(|key| key.contains(&id.to_string())),
        "the object stays: {:?}",
        f.store.keys()
    );
    assert_eq!(
        pending_reclaim_jobs(&f, org_id, id).await,
        1,
        "only the detach job waits"
    );
    f.finish().await;
}

/// Fix 3: a cancel's reclaim is due in one hour, not 24. An attach inside that hour keeps the
/// file at the reclaim run, and a later detach still schedules 24 hours from the detach.
#[tokio::test]
async fn cancel_reclaim_is_due_in_one_hour_and_detach_still_gets_24_hours() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let service = &f.service;

    let id = make_ready(&f, service, &me, "hour.txt").await;
    service.cancel(&me, id).await.unwrap();
    let now_ms: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    let run_at_ms = pending_reclaim_run_at_ms(&f, org_id, id).await;
    let grace_secs = (run_at_ms - now_ms) / 1000;
    assert!(
        (3540..=3660).contains(&grace_secs),
        "a cancel's reclaim is due in about an hour, got {grace_secs}s"
    );

    // An attach inside the hour: the due reclaim run keeps row and object.
    sqlx::query(
        "INSERT INTO workspace_blob_refs (org_id, blob_id, size_bytes, live_ref_count, trashed_ref_count) \
         VALUES ($1, $2, 10, 1, 0)",
    )
    .bind(org_id)
    .bind(id)
    .execute(&f.db.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE scheduled_jobs SET run_at = now() - interval '1 second' \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2",
    )
    .bind(org_id)
    .bind(id.to_string())
    .execute(&f.db.pool)
    .await
    .unwrap();
    let registry = register_job_handlers_with_quota_guard(
        JobRegistry::new(),
        f.store.clone(),
        Arc::new(BlockingGuard::new("none", false)),
    )
    .unwrap();
    let handler = registry.handler(BLOB_RECLAIM_JOB).unwrap().clone();
    let job = DueJob {
        id: Uuid::now_v7(),
        org_id,
        kind: BLOB_RECLAIM_JOB.to_owned(),
        dedupe_key: None,
        payload: json!({ "blobId": id }),
        run_at_ms: 0,
        attempts: 0,
    };
    let mut tx = f.db.pool.begin().await.unwrap();
    handler
        .run(&mut tx, &job, &JobContext { now_ms: 0 })
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(
        blob_status(&f, org_id, id).await.as_deref(),
        Some("ready"),
        "attached inside the hour keeps the file"
    );

    // A later detach schedules a fresh 24 hours from the detach.
    sqlx::query("DELETE FROM scheduled_jobs WHERE org_id = $1 AND payload->>'blobId' = $2")
        .bind(org_id)
        .bind(id.to_string())
        .execute(&f.db.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM workspace_blob_refs WHERE blob_id = $1")
        .bind(id)
        .execute(&f.db.pool)
        .await
        .unwrap();
    let mut conn = f.db.pool.acquire().await.unwrap();
    schedule_blob_reclaim(&mut conn, org_id, id).await.unwrap();
    drop(conn);
    let now_ms: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    let detach_grace_secs = (pending_reclaim_run_at_ms(&f, org_id, id).await - now_ms) / 1000;
    assert!(
        (86_340..=86_460).contains(&detach_grace_secs),
        "the detach reclaim is due in about 24 hours, got {detach_grace_secs}s"
    );
    f.finish().await;
}
