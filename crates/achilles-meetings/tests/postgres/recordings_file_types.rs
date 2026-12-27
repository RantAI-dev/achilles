//! What kind of file a finished recording is: the type the hash worker found names the file and is
//! what clients are told, and a file it refuses waits longer each time it is made again.

use std::time::Duration;

use achilles_db::outbox::{OutboxRouter, process_one_outbox_row};
use achilles_meetings::recordings_for_test::{list_readable_recordings, recording_output_key};
use achilles_meetings::{
    HashOutcome, RecordingFileType, RecordingStatus, RecordingStoreError, VerifiedRecording,
    hash_once, register_outbox_handlers,
};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{composed_recording, run_composing_to_processing};
use crate::recordings_hash_support::{
    FakeRecordingBlobStore, VerifyBehavior, make_deps, storage_key_of,
};
use crate::recordings_state::TestFanout;
use crate::recordings_support::{
    create_recording_in_status, recording_status_and_reason, setup_live_meeting,
};

/// One turn of the hash worker with a store that answers `answer` for this recording's file.
async fn hash_with(
    pool: &PgPool,
    recording_id: Uuid,
    answer: Result<RecordingFileType, RecordingStoreError>,
) -> (HashOutcome, std::sync::Arc<FakeRecordingBlobStore>) {
    let store = FakeRecordingBlobStore::new();
    let answer = answer.map(|file_type| VerifiedRecording {
        file_type,
        ..FakeRecordingBlobStore::default_verified()
    });
    let key = storage_key_of(pool, recording_id).await;
    store.push_verify(&key, VerifyBehavior::Immediate(answer));
    let outcome = hash_once(&make_deps(pool.clone(), std::sync::Arc::clone(&store)))
        .await
        .unwrap();
    (outcome, store)
}

#[tokio::test]
async fn a_webm_recording_is_ready_under_its_own_name_and_type() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec = composed_recording(&db.pool, &fix, 1).await;

    let (outcome, _) = hash_with(&db.pool, rec, Ok(RecordingFileType::Webm)).await;
    assert_eq!(outcome, HashOutcome::Ready);

    let mut conn = db.pool.acquire().await.unwrap();
    let listed =
        list_readable_recordings(&mut conn, fix.org_id, fix.host_id, fix.meeting_id, None, 10)
            .await
            .unwrap();
    assert_eq!(listed[0].recording.content_type, "video/webm");
    drop(conn);
    let (filename, content_type): (String, String) = sqlx::query_as(
        "SELECT b.filename, b.content_type FROM blobs b \
         JOIN meeting_recordings r ON r.blob_id = b.id WHERE r.id = $1",
    )
    .bind(rec)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(filename.ends_with(".webm"), "{filename}");
    assert_eq!(content_type, "video/webm");

    let router = register_outbox_handlers(OutboxRouter::new()).unwrap();
    let fanout = TestFanout::default();
    while process_one_outbox_row(&db.pool, &router, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let ready: Vec<_> = fanout
        .take()
        .into_iter()
        .filter(|(_, _, event)| event.event_type == "meeting.recording_ready")
        .collect();
    assert!(!ready.is_empty());
    for (_, _, event) in ready {
        assert_eq!(event.data["recording"]["contentType"], "video/webm");
    }

    db.finish().await;
}

#[tokio::test]
async fn an_egress_recording_is_an_mp4_and_nothing_else() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;

    let (outcome, store) = hash_with(&db.pool, rec, Ok(RecordingFileType::Webm)).await;

    assert_eq!(outcome, HashOutcome::Failed);
    assert!(store.insert_calls().is_empty());
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await.0,
        RecordingStatus::Failed
    );
    db.finish().await;
}

/// A file of neither kind, again and again: every refusal is one more full try.
#[tokio::test]
async fn each_refused_file_is_a_full_try_and_waits_longer_until_the_deadline() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec = composed_recording(&db.pool, &fix, 1).await;
    let refused = || Err(RecordingStoreError::Invalid("/contentType".to_owned()));
    let hour = Duration::from_secs(3600).as_secs();

    for (tries, wait) in [
        (1_i32, 60),
        (2, 300),
        (3, 900),
        (4, 12 * hour),
        (5, 12 * hour),
    ] {
        let (outcome, _) = hash_with(&db.pool, rec, refused()).await;
        assert_eq!(outcome, HashOutcome::ComposeAgain, "try {tries}");
        let (full_tries, waits): (i32, i64) = sqlx::query_as(
            "SELECT full_tries, extract(epoch FROM next_at - updated_at)::bigint \
             FROM meeting_recording_jobs WHERE recording_id = $1 AND kind = 'compose'",
        )
        .bind(rec)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(
            (full_tries, u64::try_from(waits).unwrap()),
            (tries, wait),
            "try {tries}"
        );
        // The next run makes a file under its own key.
        let key = recording_output_key(fix.org_id, rec, i64::from(tries) + 1);
        assert!(
            run_composing_to_processing(&db.pool, rec, &key, 8192, None)
                .await
                .unwrap()
        );
    }

    sqlx::query(
        "UPDATE meeting_recording_jobs SET deadline_at = now() - interval '1 second' \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(rec)
    .execute(&db.pool)
    .await
    .unwrap();
    let (outcome, _) = hash_with(&db.pool, rec, refused()).await;
    assert_eq!(outcome, HashOutcome::Failed);
    db.finish().await;
}
