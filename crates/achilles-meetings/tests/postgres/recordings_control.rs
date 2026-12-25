//! PostgreSQL tests for the calls of a capture worker: the claim and its grant, the renew, the
//! record of a log object with its limits, the end of the capture, a takeover by a second worker
//! and what a worker hears once the job is no longer its own.

use achilles_meetings::{
    CaptureEnd, ControlError, LimitKind, LogObjectMeta, MAX_LOG_OBJECTS_PER_RECORDING,
    MAX_SEALED_LOG_OBJECT_BYTES, Missing, RecordingEndReason, RecordingStatus, StoredLogObject,
};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{
    KEY_SALT, assert_log_settled, events_of, job_of, rows_of, start_rust_recording,
};
use crate::recordings_control_support::{
    control, exec, expire_lease, keyring, lease_seconds, meta, scalar, stop_recording,
    waiting_recording,
};
use crate::recordings_support::{recording_status_and_reason, setup_live_meeting};

const CHANGED: &str = "meeting.recording_changed";
const END: CaptureEnd = CaptureEnd {
    duration_ms: 61_900,
};

/// Fills the log of a recording with `count` rows of `bytes` each, under a fence no worker has.
async fn fill_log(pool: &PgPool, recording_id: Uuid, count: i32, bytes: i64) {
    sqlx::query(
        "INSERT INTO meeting_recording_log_objects \
             (recording_id, org_id, fence, seq, first_us, last_us, bytes, sha256) \
         SELECT r.id, r.org_id, 0, n, 1, 2, $3, decode(repeat('00', 32), 'hex') \
         FROM meeting_recordings r, generate_series(0, $2 - 1) AS n WHERE r.id = $1",
    )
    .bind(recording_id)
    .bind(count)
    .bind(bytes)
    .execute(pool)
    .await
    .unwrap();
}

async fn missing_marks(pool: &PgPool, recording_id: Uuid) -> (bool, bool) {
    sqlx::query_as("SELECT missing_people, missing_pictures FROM meeting_recordings WHERE id = $1")
        .bind(recording_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_capture_claim_gives_one_worker_the_grant() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);

    assert!(ctl.claim_capture("worker-a").await.unwrap().is_none());

    let id = waiting_recording(&db.pool, &fix).await;
    let grant = ctl
        .claim_capture("worker-a")
        .await
        .unwrap()
        .expect("the waiting capture job");
    assert_eq!(grant.recording_id, id);
    assert_eq!(grant.org_id, fix.org_id);
    assert_eq!(grant.meeting_id, fix.meeting_id);
    assert_eq!(grant.room_name, fix.room_name);
    assert_eq!(
        grant.log_prefix,
        format!("recording-logs/{}/{}/", fix.org_id, id)
    );
    assert!(grant.objects.is_empty());
    assert_eq!(grant.lease.fence, 1);
    assert!(!grant.lease.stop_requested);
    assert_eq!(
        (grant.lease.consent_seq, grant.lease.consent_view_seq),
        (0, 0)
    );
    let db_now_us: i64 = scalar(
        &db.pool,
        "SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint \
         FROM meeting_recordings WHERE id = $1",
        id,
    )
    .await;
    assert!(
        (db_now_us - grant.lease.server_now_us).abs() < 5_000_000,
        "the lease carries the PostgreSQL clock"
    );

    let keyring = keyring();
    let expected = keyring
        .log_key(id, &KEY_SALT, keyring.master_key_id())
        .unwrap();
    assert_eq!(
        grant.log_key.expose_raw_bytes(),
        expected.expose_raw_bytes()
    );
    // A grant that is printed shows no byte of the key.
    let printed = format!("{grant:?}");
    assert!(printed.contains("LogKey(..)"), "{printed}");
    assert!(!printed.contains(&format!("{:?}", expected.expose_raw_bytes())));

    let job = job_of(&db.pool, id, "capture").await.unwrap();
    assert_eq!(
        (job.status.as_str(), job.fence, job.attempts),
        ("running", 1, 1)
    );
    assert!(job.has_owner && job.has_lease);
    let lease = lease_seconds(&db.pool, id, "capture").await;
    assert!((10.0..=15.0).contains(&lease), "a 15 s lease, got {lease}");

    // The job is held, so a second worker finds nothing.
    assert!(ctl.claim_capture("worker-b").await.unwrap().is_none());
    assert_eq!(
        recording_status_and_reason(&db.pool, id).await.0,
        RecordingStatus::Starting
    );

    db.finish().await;
}

#[tokio::test]
async fn a_renew_extends_the_lease_and_the_first_joined_renew_starts_the_recording() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    let events = events_of(&db.pool, id, CHANGED).await;

    exec(
        &db.pool,
        "UPDATE meeting_recording_jobs \
         SET lease_until = clock_timestamp() + interval '1 second' \
         WHERE recording_id = $1 AND kind = 'capture'",
        id,
    )
    .await;
    let lease = ctl.renew_capture(id, 1, false).await.unwrap();
    assert_eq!(lease.fence, 1);
    assert!(!lease.stop_requested);
    assert!(lease_seconds(&db.pool, id, "capture").await > 10.0);
    // Not in the room yet: the recording still waits.
    assert_eq!(
        recording_status_and_reason(&db.pool, id).await.0,
        RecordingStatus::Starting
    );
    let joined: bool = scalar(
        &db.pool,
        "SELECT joined_at IS NOT NULL FROM meeting_recording_jobs \
         WHERE recording_id = $1 AND kind = 'capture'",
        id,
    )
    .await;
    assert!(!joined);
    assert_eq!(events_of(&db.pool, id, CHANGED).await, events);

    let lease = ctl.renew_capture(id, 1, true).await.unwrap();
    assert!(!lease.stop_requested);
    assert_eq!(
        recording_status_and_reason(&db.pool, id).await.0,
        RecordingStatus::Recording
    );
    assert_eq!(events_of(&db.pool, id, CHANGED).await, events + 1);
    let joined_at: i64 = scalar(
        &db.pool,
        "SELECT (extract(epoch FROM joined_at) * 1000000)::bigint FROM meeting_recording_jobs \
         WHERE recording_id = $1 AND kind = 'capture'",
        id,
    )
    .await;

    // A later renew that still says "joined" changes nothing but the lease.
    ctl.renew_capture(id, 1, true).await.unwrap();
    let joined_again: i64 = scalar(
        &db.pool,
        "SELECT (extract(epoch FROM joined_at) * 1000000)::bigint FROM meeting_recording_jobs \
         WHERE recording_id = $1 AND kind = 'capture'",
        id,
    )
    .await;
    assert_eq!(joined_again, joined_at);
    assert_eq!(events_of(&db.pool, id, CHANGED).await, events + 1);

    db.finish().await;
}

#[tokio::test]
async fn a_renew_says_when_the_capture_should_end() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);

    // The host stops the recording.
    let id = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    assert!(!ctl.renew_capture(id, 1, true).await.unwrap().stop_requested);
    stop_recording(&db.pool, id).await;
    assert!(ctl.renew_capture(id, 1, true).await.unwrap().stop_requested);
    ctl.finish_capture(id, 1, END).await.unwrap();

    // The meeting no longer runs in the room, and nobody stopped the recording.
    let id = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    exec(
        &db.pool,
        "UPDATE meetings SET status = 'idle' \
         WHERE id = (SELECT meeting_id FROM meeting_recordings WHERE id = $1)",
        id,
    )
    .await;
    assert!(
        ctl.renew_capture(id, 1, false)
            .await
            .unwrap()
            .stop_requested
    );
    // A recorder that joins a room without its meeting does not start the recording.
    assert!(ctl.renew_capture(id, 1, true).await.unwrap().stop_requested);
    assert_eq!(
        recording_status_and_reason(&db.pool, id).await.0,
        RecordingStatus::Starting
    );
    ctl.record_log_object(id, 1, meta(0), 0).await.unwrap();
    ctl.finish_capture(id, 1, END).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, id).await,
        (
            RecordingStatus::Composing,
            Some(RecordingEndReason::MeetingEnded)
        )
    );

    db.finish().await;
}

#[tokio::test]
async fn a_log_object_is_recorded_once_and_may_be_reported_again() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();

    let first = LogObjectMeta {
        seq: 0,
        first_us: 10,
        last_us: 20,
        bytes: 77,
        sha256: [3; 32],
        missing: Missing::default(),
    };
    ctl.record_log_object(id, 1, first, 0).await.unwrap();
    let stored: (Uuid, i64, i32, i64, i64, i64, Vec<u8>) = sqlx::query_as(
        "SELECT org_id, fence, seq, first_us, last_us, bytes, sha256 \
         FROM meeting_recording_log_objects WHERE recording_id = $1",
    )
    .bind(id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(stored, (fix.org_id, 1, 0, 10, 20, 77, vec![3; 32]));

    // The same report again is accepted and writes nothing.
    let version = "SELECT xmin::text FROM meeting_recording_log_objects WHERE recording_id = $1";
    let before: String = scalar(&db.pool, version, id).await;
    ctl.record_log_object(id, 1, first, 0).await.unwrap();
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", id).await,
        1
    );
    assert_eq!(scalar::<String>(&db.pool, version, id).await, before);

    // Another object under a number that is taken: this worker is not the one that wrote it.
    let other = LogObjectMeta {
        sha256: [4; 32],
        ..first
    };
    assert_eq!(
        ctl.record_log_object(id, 1, other, 0).await,
        Err(ControlError::Lost)
    );
    assert_eq!(scalar::<String>(&db.pool, version, id).await, before);

    db.finish().await;
}

#[tokio::test]
async fn a_log_object_filtered_with_old_consents_is_refused() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();

    let view = ctl.consents(id, 1).await.unwrap();
    assert_eq!(view.consent_seq, 0);
    assert!(view.intervals.is_empty());
    ctl.record_log_object(id, 1, meta(0), view.consent_seq)
        .await
        .unwrap();

    exec(
        &db.pool,
        "UPDATE meeting_recording_jobs \
         SET consent_seq = consent_seq + 1, consent_view_seq = consent_view_seq + 1 \
         WHERE recording_id = $1 AND kind = 'capture'",
        id,
    )
    .await;
    assert_eq!(
        ctl.record_log_object(id, 1, meta(1), 0).await,
        Err(ControlError::ConsentChanged)
    );
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", id).await,
        1
    );

    // The renew shows the move, the view carries the new number, and the object goes in with it.
    let lease = ctl.renew_capture(id, 1, false).await.unwrap();
    assert_eq!((lease.consent_seq, lease.consent_view_seq), (1, 1));
    let view = ctl.consents(id, 1).await.unwrap();
    assert_eq!(view.consent_seq, 1);
    ctl.record_log_object(id, 1, meta(2), view.consent_seq)
        .await
        .unwrap();
    // An object that was counted before the move may still be reported again.
    ctl.record_log_object(id, 1, meta(0), 0).await.unwrap();
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", id).await,
        2
    );

    db.finish().await;
}

#[tokio::test]
async fn a_log_object_above_a_limit_is_refused() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let object_limit = u64::try_from(MAX_SEALED_LOG_OBJECT_BYTES).unwrap();

    // One object: 64 MiB is taken, one byte more is not.
    let id = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    let too_large = LogObjectMeta {
        bytes: object_limit + 1,
        ..meta(0)
    };
    assert_eq!(
        ctl.record_log_object(id, 1, too_large, 0).await,
        Err(ControlError::Limit(LimitKind::ObjectTooLarge))
    );
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", id).await,
        0
    );

    // The whole log: 24 GiB is 384 objects of 64 MiB. The 384th fits, a byte more does not.
    fill_log(&db.pool, id, 383, i64::try_from(object_limit).unwrap()).await;
    let last_full = LogObjectMeta {
        bytes: object_limit,
        ..meta(0)
    };
    ctl.record_log_object(id, 1, last_full, 0).await.unwrap();
    let one_byte = LogObjectMeta {
        bytes: 1,
        ..meta(1)
    };
    assert_eq!(
        ctl.record_log_object(id, 1, one_byte, 0).await,
        Err(ControlError::Limit(LimitKind::RawLogFull))
    );
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", id).await,
        384
    );
    // A capture that ends because its log is full says so.
    ctl.renew_capture(id, 1, true).await.unwrap();
    ctl.finish_capture(id, 1, END).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, id).await,
        (
            RecordingStatus::Composing,
            Some(RecordingEndReason::MaxSize)
        )
    );

    // The number of objects: the 16,384th fits, the next does not.
    let id = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    let object_count = i32::try_from(MAX_LOG_OBJECTS_PER_RECORDING).unwrap();
    fill_log(&db.pool, id, object_count - 1, 1).await;
    ctl.record_log_object(id, 1, meta(0), 0).await.unwrap();
    assert_eq!(
        ctl.record_log_object(id, 1, meta(1), 0).await,
        Err(ControlError::Limit(LimitKind::TooManyObjects))
    );
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", id).await,
        i64::from(object_count)
    );
    // An object that is already counted may still be reported again.
    ctl.record_log_object(id, 1, meta(0), 0).await.unwrap();

    db.finish().await;
}

#[tokio::test]
async fn what_a_recorder_left_out_is_marked_and_the_mark_stays() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    let with = |seq: u32, people: bool, pictures: bool| LogObjectMeta {
        missing: Missing { people, pictures },
        ..meta(seq)
    };

    ctl.record_log_object(id, 1, with(0, false, false), 0)
        .await
        .unwrap();
    assert_eq!(missing_marks(&db.pool, id).await, (false, false));

    ctl.record_log_object(id, 1, with(1, false, true), 0)
        .await
        .unwrap();
    assert_eq!(missing_marks(&db.pool, id).await, (false, true));

    // A later object that misses nothing does not take the mark back.
    ctl.record_log_object(id, 1, with(2, false, false), 0)
        .await
        .unwrap();
    assert_eq!(missing_marks(&db.pool, id).await, (false, true));

    // A report that comes again may still raise a mark, and writes no second row.
    ctl.record_log_object(id, 1, with(2, true, false), 0)
        .await
        .unwrap();
    assert_eq!(missing_marks(&db.pool, id).await, (true, true));
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", id).await,
        3
    );

    // A refused object marks nothing.
    let id = waiting_recording_after(&db.pool, &fix, &ctl, id).await;
    exec(
        &db.pool,
        "UPDATE meeting_recording_jobs SET consent_seq = 5 \
         WHERE recording_id = $1 AND kind = 'capture'",
        id,
    )
    .await;
    assert_eq!(
        ctl.record_log_object(id, 1, with(0, true, true), 0).await,
        Err(ControlError::ConsentChanged)
    );
    assert_eq!(missing_marks(&db.pool, id).await, (false, false));

    db.finish().await;
}

/// Ends the capture of `earlier` and starts and claims the next recording of the same meeting.
async fn waiting_recording_after(
    pool: &PgPool,
    fix: &crate::recordings_support::RecordingFixture,
    ctl: &achilles_meetings::RecorderControl,
    earlier: Uuid,
) -> Uuid {
    ctl.finish_capture(earlier, 1, END).await.unwrap();
    let id = waiting_recording(pool, fix).await;
    let grant = ctl.claim_capture("worker-a").await.unwrap().unwrap();
    assert_eq!((grant.recording_id, grant.lease.fence), (id, 1));
    id
}

#[tokio::test]
async fn a_finished_capture_with_log_objects_waits_for_its_compose() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    ctl.renew_capture(id, 1, true).await.unwrap();
    ctl.record_log_object(id, 1, meta(0), 0).await.unwrap();
    stop_recording(&db.pool, id).await;
    let events = events_of(&db.pool, id, CHANGED).await;

    ctl.finish_capture(id, 1, END).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, id).await,
        (
            RecordingStatus::Composing,
            Some(RecordingEndReason::HostStopped)
        )
    );
    let duration: i32 = scalar(
        &db.pool,
        "SELECT duration_seconds FROM meeting_recordings WHERE id = $1",
        id,
    )
    .await;
    assert_eq!(duration, 61);
    let capture = job_of(&db.pool, id, "capture").await.unwrap();
    assert_eq!((capture.status.as_str(), capture.fence), ("done", 1));
    assert!(!capture.has_owner && !capture.has_lease);
    let compose = job_of(&db.pool, id, "compose").await.unwrap();
    assert_eq!(compose.status, "queued");
    assert_eq!(compose.deadline_is_end_plus_72h, Some(true));
    assert_eq!(events_of(&db.pool, id, CHANGED).await, events + 1);

    // The answer was lost and the worker asks again: the same answer, and nothing moves.
    ctl.finish_capture(id, 1, END).await.unwrap();
    assert_eq!(events_of(&db.pool, id, CHANGED).await, events + 1);
    assert_eq!(job_of(&db.pool, id, "compose").await.unwrap(), compose);

    // Every other call of that worker is over.
    assert_eq!(
        ctl.renew_capture(id, 1, true).await,
        Err(ControlError::Lost)
    );
    assert_eq!(
        ctl.record_log_object(id, 1, meta(1), 0).await,
        Err(ControlError::Lost)
    );

    db.finish().await;
}

#[tokio::test]
async fn a_finished_capture_without_a_log_object_fails() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    ctl.renew_capture(id, 1, true).await.unwrap();
    stop_recording(&db.pool, id).await;

    ctl.finish_capture(id, 1, END).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, id).await.0,
        RecordingStatus::Failed
    );
    assert_eq!(
        job_of(&db.pool, id, "capture").await.unwrap().status,
        "failed"
    );
    assert!(job_of(&db.pool, id, "compose").await.is_none());
    assert_log_settled(&db.pool, id, 1, "a capture that stored nothing").await;

    // Asked again, the worker hears the same and no second purge row version is written.
    ctl.finish_capture(id, 1, END).await.unwrap();
    assert_log_settled(&db.pool, id, 1, "asked again").await;

    db.finish().await;
}

#[tokio::test]
async fn a_second_worker_takes_over_and_the_first_is_locked_out() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_recording(&db.pool, &fix).await;

    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    ctl.renew_capture(id, 1, true).await.unwrap();
    ctl.record_log_object(id, 1, meta(1), 0).await.unwrap();
    ctl.record_log_object(id, 1, meta(0), 0).await.unwrap();

    // A lease that ran out does not lock its worker out while nobody took the job.
    expire_lease(&db.pool, id, "capture").await;
    ctl.record_log_object(id, 1, meta(2), 0).await.unwrap();

    let grant = ctl
        .claim_capture("worker-b")
        .await
        .unwrap()
        .expect("the job whose lease ran out");
    assert_eq!((grant.recording_id, grant.lease.fence), (id, 2));
    let job = job_of(&db.pool, id, "capture").await.unwrap();
    assert_eq!(
        (job.status.as_str(), job.fence, job.attempts),
        ("running", 2, 2)
    );
    // The second worker sees what the first stored, in reading order.
    let expected: Vec<StoredLogObject> = [0, 1, 2]
        .into_iter()
        .map(|seq| StoredLogObject {
            fence: 1,
            meta: meta(seq),
        })
        .collect();
    assert_eq!(grant.objects, expected);

    // Whatever the first worker still calls, it is told that the job is lost.
    assert_eq!(
        ctl.renew_capture(id, 1, true).await,
        Err(ControlError::Lost)
    );
    assert_eq!(ctl.consents(id, 1).await, Err(ControlError::Lost));
    assert_eq!(
        ctl.record_log_object(id, 1, meta(3), 0).await,
        Err(ControlError::Lost)
    );
    // Also for an object it reported before: it must stop and not go on.
    assert_eq!(
        ctl.record_log_object(id, 1, meta(0), 0).await,
        Err(ControlError::Lost)
    );
    assert_eq!(
        ctl.finish_capture(id, 1, END).await,
        Err(ControlError::Lost)
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, id).await.0,
        RecordingStatus::Recording
    );
    // A fence that was never handed out is refused the same way.
    assert_eq!(
        ctl.renew_capture(id, 3, false).await,
        Err(ControlError::Lost)
    );

    // The second worker goes on under its own fence, with its own numbers.
    ctl.renew_capture(id, 2, true).await.unwrap();
    ctl.record_log_object(id, 2, meta(0), 0).await.unwrap();
    ctl.finish_capture(id, 2, END).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, id).await.0,
        RecordingStatus::Composing
    );
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", id).await,
        4
    );

    db.finish().await;
}

#[tokio::test]
async fn a_deleted_recording_answers_lost() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    ctl.record_log_object(id, 1, meta(0), 0).await.unwrap();

    exec(&db.pool, "DELETE FROM meeting_recordings WHERE id = $1", id).await;

    assert_eq!(
        ctl.renew_capture(id, 1, false).await,
        Err(ControlError::Lost)
    );
    assert_eq!(
        ctl.renew_capture(id, 1, true).await,
        Err(ControlError::Lost)
    );
    assert_eq!(ctl.consents(id, 1).await, Err(ControlError::Lost));
    assert_eq!(
        ctl.record_log_object(id, 1, meta(0), 0).await,
        Err(ControlError::Lost)
    );
    assert_eq!(
        ctl.record_log_object(id, 1, meta(1), 0).await,
        Err(ControlError::Lost)
    );
    assert_eq!(
        ctl.finish_capture(id, 1, END).await,
        Err(ControlError::Lost)
    );
    assert!(ctl.claim_capture("worker-a").await.unwrap().is_none());

    db.finish().await;
}

#[tokio::test]
async fn a_capture_whose_log_key_can_not_be_derived_is_not_claimed() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);

    // The key row names a master key this process does not hold.
    let id = start_rust_recording(&db.pool, &fix).await;
    assert!(matches!(
        ctl.claim_capture("worker-a").await,
        Err(ControlError::KeyMissing)
    ));
    let job = job_of(&db.pool, id, "capture").await.unwrap();
    assert_eq!(
        (job.status.as_str(), job.fence, job.attempts, job.has_owner),
        ("queued", 0, 0, false),
        "the refused claim wrote nothing"
    );

    // The key row is gone.
    exec(
        &db.pool,
        "DELETE FROM meeting_recording_log_keys WHERE recording_id = $1",
        id,
    )
    .await;
    assert!(matches!(
        ctl.claim_capture("worker-a").await,
        Err(ControlError::KeyMissing)
    ));
    assert_eq!(job_of(&db.pool, id, "capture").await.unwrap(), job);
    assert_eq!(
        recording_status_and_reason(&db.pool, id).await.0,
        RecordingStatus::Starting
    );

    db.finish().await;
}
