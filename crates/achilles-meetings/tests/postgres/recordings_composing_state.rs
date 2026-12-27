//! PostgreSQL tests for the states of a `rust` recording: the start with its key row and capture
//! job, the end of the capture, the compose result, a rejected file, and what the end of the
//! recording removes.

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_meetings::recordings_for_test::{
    NewRecording, ProcessingInput, ReasonRule, RecorderBackend, insert_starting,
    insert_starting_rust, list_readable_recordings, lock_active_recording_of_meeting,
    lock_recording, recording_output_key, to_failed, to_processing,
};
use achilles_meetings::{
    EgressJob, EgressPlane, EgressStatus, HashOutcome, MeetingError, RecordingEndReason,
    RecordingStatus, RecordingWakes, hash_once, reconcile_once,
};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{
    KEY_SALT, MASTER_KEY_ID, WORK_TABLES, add_log_object, age_purge_row, assert_log_settled,
    assert_purge_written_again, claim_hash_attempt, composed_recording, composing_recording,
    events_of, job_of, last_changed_payload, purge_of, rows_in, rows_of, run_composing_to_failed,
    run_composing_to_processing, run_end_capture, run_processing_to_composing, run_to_composing,
    rust_recording_in, start_rust_recording,
};
use crate::recordings_hash_support::{FakeRecordingBlobStore, make_deps};
use crate::recordings_support::{
    EgressCall, FakeEgressPlane, RecordingFixture, create_recording_in_status,
    default_recording_config, make_reconcile_deps, make_recording_service,
    recording_status_and_reason, setup_live_meeting,
};
use crate::support::caller;

async fn text_of(pool: &PgPool, recording_id: Uuid, column: &str) -> Option<String> {
    sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT {column}::text FROM meeting_recordings WHERE id = $1"
    )))
    .bind(recording_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn check_violation(pool: &PgPool, sql: &str, recording_id: Uuid) -> Option<String> {
    let err = sqlx::query(sqlx::AssertSqlSafe(sql.to_owned()))
        .bind(recording_id)
        .execute(pool)
        .await
        .expect_err("the database must refuse this write");
    let db_err = err.as_database_error().expect("a database error");
    assert_eq!(db_err.code().as_deref(), Some("23514"), "{sql}");
    db_err.constraint().map(str::to_owned)
}

async fn egress_recording_in(
    pool: &PgPool,
    fix: &RecordingFixture,
    status: RecordingStatus,
) -> Uuid {
    create_recording_in_status(
        pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        status,
    )
    .await
}

#[tokio::test]
async fn a_rust_start_writes_its_key_row_and_a_queued_capture_job() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    let rec = start_rust_recording(&db.pool, &fix).await;

    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (RecordingStatus::Starting, None)
    );
    assert_eq!(
        text_of(&db.pool, rec, "recorder_backend").await.as_deref(),
        Some("rust")
    );
    assert_eq!(
        text_of(&db.pool, rec, "storage_key").await,
        Some(format!(
            "egress/{}/{}.mp4",
            fix.org_id.hyphenated(),
            rec.hyphenated()
        ))
    );

    let key: (Uuid, Vec<u8>, String) = sqlx::query_as(
        "SELECT org_id, key_salt, master_key_id FROM meeting_recording_log_keys \
         WHERE recording_id = $1",
    )
    .bind(rec)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        key,
        (fix.org_id, KEY_SALT.to_vec(), MASTER_KEY_ID.to_owned())
    );

    let capture = job_of(&db.pool, rec, "capture").await.unwrap();
    assert_eq!(capture.org_id, fix.org_id);
    assert_eq!(capture.status, "queued");
    assert_eq!((capture.fence, capture.attempts), (0, 0));
    assert!(!capture.has_owner && !capture.has_lease);
    assert_eq!(job_of(&db.pool, rec, "compose").await, None);
    assert_eq!(rows_in(&db.pool, "meeting_recording_log_objects").await, 0);
    assert_eq!(rows_in(&db.pool, "meeting_recording_purges").await, 0);
    assert_eq!(
        events_of(&db.pool, rec, "meeting.recording_changed").await,
        1
    );

    // The locked row names its recorder.
    let mut tx = db.pool.begin().await.unwrap();
    let locked = lock_recording(&mut tx, rec).await.unwrap().unwrap();
    assert_eq!(locked.row.recorder_backend, RecorderBackend::Rust);
    tx.rollback().await.unwrap();

    // A second start while one recording is active writes nothing at all, for either recorder.
    let second = NewRecording {
        id: Uuid::now_v7(),
        org_id: fix.org_id,
        meeting_id: fix.meeting_id,
        session_number: fix.session_number,
        livekit_room_name: fix.room_name.clone(),
        started_by: Some(fix.host_id),
    };
    let mut tx = db.pool.begin().await.unwrap();
    assert!(
        !insert_starting_rust(&mut tx, &second, &KEY_SALT, MASTER_KEY_ID)
            .await
            .unwrap()
    );
    assert!(!insert_starting(&mut tx, &second).await.unwrap());
    tx.commit().await.unwrap();
    assert_eq!(rows_in(&db.pool, "meeting_recording_log_keys").await, 1);
    assert_eq!(rows_in(&db.pool, "meeting_recording_jobs").await, 1);

    db.finish().await;
}

#[tokio::test]
async fn a_rust_start_refuses_a_master_key_id_that_is_not_eight_hex_chars() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    for bad in ["", "0a1b2c3", "0a1b2c3d4", "0A1B2C3D", "0a1b2c3g"] {
        let mut tx = db.pool.begin().await.unwrap();
        let res = insert_starting_rust(
            &mut tx,
            &NewRecording {
                id: Uuid::now_v7(),
                org_id: fix.org_id,
                meeting_id: fix.meeting_id,
                session_number: fix.session_number,
                livekit_room_name: fix.room_name.clone(),
                started_by: Some(fix.host_id),
            },
            &KEY_SALT,
            bad,
        )
        .await;
        assert!(matches!(res, Err(MeetingError::Internal { .. })), "{bad:?}");
        tx.rollback().await.unwrap();
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM meeting_recordings")
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        0
    );

    db.finish().await;
}

#[tokio::test]
async fn the_end_of_a_capture_with_a_log_moves_every_active_state_to_composing() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    for (from, expected_reason) in [
        (RecordingStatus::Starting, RecordingEndReason::MeetingEnded),
        (RecordingStatus::Recording, RecordingEndReason::MeetingEnded),
        // A stop that was asked for earlier keeps its reason.
        (RecordingStatus::Stopping, RecordingEndReason::HostStopped),
    ] {
        let rec = rust_recording_in(&db.pool, &fix, from).await;
        add_log_object(&db.pool, rec, 1, 0).await;
        let events_before = events_of(&db.pool, rec, "meeting.recording_changed").await;

        assert!(
            run_to_composing(&db.pool, rec, RecordingEndReason::MeetingEnded, None).await,
            "{from:?}"
        );

        assert_eq!(
            recording_status_and_reason(&db.pool, rec).await,
            (RecordingStatus::Composing, Some(expected_reason)),
            "{from:?}"
        );
        assert!(text_of(&db.pool, rec, "ended_at").await.is_some());
        assert!(text_of(&db.pool, rec, "duration_seconds").await.is_some());

        let capture = job_of(&db.pool, rec, "capture").await.unwrap();
        assert_eq!(capture.status, "done", "{from:?}");
        assert!(!capture.has_owner && !capture.has_lease);

        let compose = job_of(&db.pool, rec, "compose").await.unwrap();
        assert_eq!(compose.org_id, fix.org_id);
        assert_eq!(compose.status, "queued", "{from:?}");
        assert_eq!((compose.fence, compose.attempts), (0, 0));
        assert_eq!(compose.deadline_is_end_plus_72h, Some(true), "{from:?}");
        assert!(!compose.has_first_failed);
        assert_eq!(compose.last_error, None);

        // The key and the log stay: the compose run reads them.
        assert_eq!(
            rows_of(&db.pool, "meeting_recording_log_keys", rec).await,
            1
        );
        assert_eq!(
            rows_of(&db.pool, "meeting_recording_log_objects", rec).await,
            1
        );
        assert_eq!(purge_of(&db.pool, rec).await, None);

        // One event, and it shows the status a client knows.
        assert_eq!(
            events_of(&db.pool, rec, "meeting.recording_changed").await,
            events_before + 1,
            "{from:?}"
        );
        let payload = last_changed_payload(&db.pool, rec).await;
        assert_eq!(payload["status"], "processing");
        assert_eq!(payload["isDeletable"], true);
        assert_eq!(payload["endReason"], expected_reason.as_str());

        // A second call changes nothing and sends nothing.
        assert!(!run_to_composing(&db.pool, rec, RecordingEndReason::MeetingEnded, None).await);
        assert_eq!(
            events_of(&db.pool, rec, "meeting.recording_changed").await,
            events_before + 1
        );
    }

    db.finish().await;
}

#[tokio::test]
async fn the_end_of_a_capture_stores_a_lost_recorder_as_interrupted_and_the_given_duration() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    let lost = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    add_log_object(&db.pool, lost, 1, 0).await;
    assert!(run_to_composing(&db.pool, lost, RecordingEndReason::EgressLost, Some(42)).await);
    assert_eq!(
        recording_status_and_reason(&db.pool, lost).await,
        (
            RecordingStatus::Composing,
            Some(RecordingEndReason::EgressInterrupted)
        )
    );
    assert_eq!(
        text_of(&db.pool, lost, "duration_seconds").await.as_deref(),
        Some("42")
    );

    // Without a reported duration the clock gives it.
    let timed = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    sqlx::query(
        "UPDATE meeting_recordings SET started_at = now() - interval '90 seconds' WHERE id = $1",
    )
    .bind(timed)
    .execute(&db.pool)
    .await
    .unwrap();
    add_log_object(&db.pool, timed, 1, 0).await;
    assert!(run_to_composing(&db.pool, timed, RecordingEndReason::MaxDuration, None).await);
    let seconds: i32 =
        sqlx::query_scalar("SELECT duration_seconds FROM meeting_recordings WHERE id = $1")
            .bind(timed)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert!((90..=120).contains(&seconds), "{seconds}");

    db.finish().await;
}

#[tokio::test]
async fn composing_is_refused_without_a_log_on_an_egress_row_and_from_a_wrong_state() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    // No log object row: the capture stored nothing.
    let empty = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    assert!(!run_to_composing(&db.pool, empty, RecordingEndReason::HostStopped, None).await);
    assert_eq!(
        recording_status_and_reason(&db.pool, empty).await,
        (RecordingStatus::Recording, None)
    );
    assert_eq!(job_of(&db.pool, empty, "compose").await, None);
    assert_eq!(
        job_of(&db.pool, empty, "capture").await.unwrap().status,
        "queued"
    );
    assert!(
        run_end_capture(
            &db.pool,
            empty,
            RecordingEndReason::HostStopped,
            ReasonRule::KeepFirst
        )
        .await
    );

    // An `egress` row, even with a log object row beside it.
    let egress = egress_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    add_log_object(&db.pool, egress, 1, 0).await;
    assert!(!run_to_composing(&db.pool, egress, RecordingEndReason::HostStopped, None).await);
    assert_eq!(
        recording_status_and_reason(&db.pool, egress).await,
        (RecordingStatus::Recording, None)
    );
    assert_eq!(rows_in(&db.pool, "meeting_recording_jobs").await, 1);
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(egress)
        .execute(&db.pool)
        .await
        .unwrap();

    // A `rust` row that is past its capture. The log object row is written again by hand where
    // the end of the recording removed it, so only the state refuses.
    let composing = composing_recording(&db.pool, &fix).await;
    let processing = composed_recording(&db.pool, &fix, 1).await;
    let failed = composing_recording(&db.pool, &fix).await;
    assert!(run_composing_to_failed(&db.pool, failed, "deadline_passed").await);
    add_log_object(&db.pool, failed, 1, 0).await;
    for (rec, status) in [
        (composing, RecordingStatus::Composing),
        (processing, RecordingStatus::Processing),
        (failed, RecordingStatus::Failed),
    ] {
        let events_before = events_of(&db.pool, rec, "meeting.recording_changed").await;
        assert!(
            !run_to_composing(&db.pool, rec, RecordingEndReason::MeetingEnded, None).await,
            "{status:?}"
        );
        assert_eq!(recording_status_and_reason(&db.pool, rec).await.0, status);
        assert_eq!(
            events_of(&db.pool, rec, "meeting.recording_changed").await,
            events_before
        );
    }

    db.finish().await;
}

#[tokio::test]
async fn end_capture_fails_an_egress_row_and_composes_or_fails_a_rust_row() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    // `egress`: what `to_failed` does today.
    let egress = egress_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    assert!(
        run_end_capture(
            &db.pool,
            egress,
            RecordingEndReason::EgressLost,
            ReasonRule::KeepFirst
        )
        .await
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, egress).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::EgressLost)
        )
    );
    for table in WORK_TABLES {
        assert_eq!(rows_in(&db.pool, table).await, 0, "{table}");
    }

    // `rust` with a log: the captured part is put together.
    let with_log = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    add_log_object(&db.pool, with_log, 1, 0).await;
    // A plain failure is refused while a log exists.
    let mut tx = db.pool.begin().await.unwrap();
    lock_recording(&mut tx, with_log).await.unwrap();
    assert!(
        !to_failed(
            &mut tx,
            with_log,
            RecordingEndReason::EgressLost,
            ReasonRule::KeepFirst
        )
        .await
        .unwrap()
    );
    tx.commit().await.unwrap();
    assert!(
        run_end_capture(
            &db.pool,
            with_log,
            RecordingEndReason::EgressLost,
            ReasonRule::KeepFirst
        )
        .await
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, with_log).await,
        (
            RecordingStatus::Composing,
            Some(RecordingEndReason::EgressInterrupted)
        )
    );
    assert_eq!(
        job_of(&db.pool, with_log, "compose").await.unwrap().status,
        "queued"
    );
    // Called again, it leaves the composing row alone.
    assert!(
        !run_end_capture(
            &db.pool,
            with_log,
            RecordingEndReason::EgressLost,
            ReasonRule::Override
        )
        .await
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, with_log).await.0,
        RecordingStatus::Composing
    );

    // `rust` without a log: nothing to put together, so it fails and its key goes.
    let without_log = rust_recording_in(&db.pool, &fix, RecordingStatus::Stopping).await;
    assert!(
        run_end_capture(
            &db.pool,
            without_log,
            RecordingEndReason::EgressLost,
            ReasonRule::Override
        )
        .await
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, without_log).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::EgressLost)
        )
    );
    assert_log_settled(&db.pool, without_log, 1, "failed capture").await;
    assert_eq!(
        job_of(&db.pool, without_log, "capture")
            .await
            .unwrap()
            .status,
        "failed"
    );
    assert_eq!(job_of(&db.pool, without_log, "compose").await, None);

    // `rust` in `processing`: the capture is long over, so nothing happens.
    let processing = composed_recording(&db.pool, &fix, 1).await;
    assert!(
        !run_end_capture(
            &db.pool,
            processing,
            RecordingEndReason::EgressLost,
            ReasonRule::Override
        )
        .await
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, processing).await.0,
        RecordingStatus::Processing
    );

    db.finish().await;
}

#[tokio::test]
async fn a_compose_result_moves_the_row_to_processing_under_the_key_of_that_run() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec = composing_recording(&db.pool, &fix).await;
    let key = recording_output_key(fix.org_id, rec, 3);
    assert_eq!(
        key,
        format!(
            "egress/{}/{}.f0000000003.mp4",
            fix.org_id.hyphenated(),
            rec.hyphenated()
        )
    );

    // Refused before anything is written: a size of zero, the plain key, a key of another
    // recording, a key of another organization.
    let other_rec = recording_output_key(fix.org_id, Uuid::now_v7(), 3);
    let other_org = recording_output_key(Uuid::now_v7(), rec, 3);
    let plain = format!(
        "egress/{}/{}.mp4",
        fix.org_id.hyphenated(),
        rec.hyphenated()
    );
    for (bad_key, size) in [
        (key.as_str(), 0),
        (plain.as_str(), 4096),
        (other_rec.as_str(), 4096),
        (other_org.as_str(), 4096),
    ] {
        let res = run_composing_to_processing(&db.pool, rec, bad_key, size, Some(77)).await;
        assert!(
            matches!(res, Err(MeetingError::Internal { .. })),
            "{bad_key} {size}"
        );
    }
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await.0,
        RecordingStatus::Composing
    );
    assert_eq!(text_of(&db.pool, rec, "storage_key").await, Some(plain));

    let events_before = events_of(&db.pool, rec, "meeting.recording_changed").await;
    assert!(
        run_composing_to_processing(&db.pool, rec, &key, 4096, Some(77))
            .await
            .unwrap()
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::HostStopped)
        )
    );
    assert_eq!(
        text_of(&db.pool, rec, "storage_key").await,
        Some(key.clone())
    );
    assert_eq!(
        text_of(&db.pool, rec, "size_bytes").await.as_deref(),
        Some("4096")
    );
    assert_eq!(
        text_of(&db.pool, rec, "duration_seconds").await.as_deref(),
        Some("77")
    );
    assert_eq!(
        text_of(&db.pool, rec, "processing_attempts")
            .await
            .as_deref(),
        Some("0")
    );
    assert!(text_of(&db.pool, rec, "processing_next_at").await.is_some());
    assert_eq!(text_of(&db.pool, rec, "processing_lease_until").await, None);
    let compose = job_of(&db.pool, rec, "compose").await.unwrap();
    assert_eq!(compose.status, "done");
    assert!(!compose.has_owner && !compose.has_lease);
    assert_eq!(
        events_of(&db.pool, rec, "meeting.recording_changed").await,
        events_before + 1
    );
    // The file is not ready, so the key and the log stay.
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_keys", rec).await,
        1
    );

    // A second result finds no composing row.
    let again = recording_output_key(fix.org_id, rec, 4);
    assert!(
        !run_composing_to_processing(&db.pool, rec, &again, 4096, None)
            .await
            .unwrap()
    );
    assert_eq!(text_of(&db.pool, rec, "storage_key").await, Some(key));

    db.finish().await;
}

#[tokio::test]
async fn the_storage_key_check_takes_the_key_of_a_run_for_a_rust_row_only() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    let egress = egress_recording_in(&db.pool, &fix, RecordingStatus::Failed).await;
    let rust = composing_recording(&db.pool, &fix).await;
    let set_key =
        |key: String| format!("UPDATE meeting_recordings SET storage_key = '{key}' WHERE id = $1");

    assert_eq!(
        check_violation(
            &db.pool,
            &set_key(recording_output_key(fix.org_id, egress, 1)),
            egress
        )
        .await
        .as_deref(),
        Some("ck_meeting_recordings_storage_key")
    );

    let org = fix.org_id.hyphenated();
    let id = rust.hyphenated();
    for bad in [
        // Nine digits, eleven digits, no digits, a letter.
        format!("egress/{org}/{id}.f000000001.mp4"),
        format!("egress/{org}/{id}.f00000000001.mp4"),
        format!("egress/{org}/{id}.f.mp4"),
        format!("egress/{org}/{id}.f000000000a.mp4"),
        // Another recording, another organization, another prefix, another ending, a longer name.
        recording_output_key(fix.org_id, egress, 1),
        recording_output_key(Uuid::now_v7(), rust, 1),
        format!("recording-logs/{org}/{id}.f0000000001.mp4"),
        format!("egress/{org}/{id}.f0000000001.webm"),
        format!("egress/{org}/{id}.f0000000001.mp4.mp4"),
        format!("x/egress/{org}/{id}.f0000000001.mp4"),
        format!("egress/{org}/{id}xf0000000001.mp4"),
    ] {
        assert_eq!(
            check_violation(&db.pool, &set_key(bad.clone()), rust)
                .await
                .as_deref(),
            Some("ck_meeting_recordings_storage_key"),
            "{bad}"
        );
    }

    for good in [
        recording_output_key(fix.org_id, rust, 1),
        recording_output_key(fix.org_id, rust, 9_999_999_999),
        format!("egress/{org}/{id}.mp4"),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(set_key(good.clone())))
            .bind(rust)
            .execute(&db.pool)
            .await
            .unwrap_or_else(|err| panic!("{good}: {err}"));
    }

    db.finish().await;
}

#[tokio::test]
async fn the_database_keeps_composing_to_rust_rows_with_an_end_and_a_reason() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    let egress = egress_recording_in(&db.pool, &fix, RecordingStatus::Failed).await;
    assert_eq!(
        check_violation(
            &db.pool,
            "UPDATE meeting_recordings SET status = 'composing' WHERE id = $1",
            egress
        )
        .await
        .as_deref(),
        Some("ck_meeting_recordings_composing_backend")
    );
    assert_eq!(
        check_violation(
            &db.pool,
            "UPDATE meeting_recordings SET recorder_backend = 'other' WHERE id = $1",
            egress
        )
        .await
        .as_deref(),
        Some("ck_meeting_recordings_recorder_backend")
    );

    let rust = composing_recording(&db.pool, &fix).await;
    assert_eq!(
        check_violation(
            &db.pool,
            "UPDATE meeting_recordings SET ended_at = NULL WHERE id = $1",
            rust
        )
        .await
        .as_deref(),
        Some("ck_meeting_recordings_ended_at")
    );
    assert_eq!(
        check_violation(
            &db.pool,
            "UPDATE meeting_recordings SET end_reason = NULL WHERE id = $1",
            rust
        )
        .await
        .as_deref(),
        Some("ck_meeting_recordings_end_reason_status")
    );
    // A composing row cannot turn into an `egress` row.
    assert_eq!(
        check_violation(
            &db.pool,
            "UPDATE meeting_recordings SET recorder_backend = 'egress' WHERE id = $1",
            rust
        )
        .await
        .as_deref(),
        Some("ck_meeting_recordings_composing_backend")
    );

    db.finish().await;
}

#[tokio::test]
async fn the_job_and_log_tables_refuse_rows_outside_their_rules() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec = composing_recording(&db.pool, &fix).await;

    for (sql, constraint) in [
        (
            "UPDATE meeting_recording_jobs SET status = 'running' \
             WHERE recording_id = $1 AND kind = 'compose'",
            "ck_meeting_recording_jobs_running",
        ),
        (
            "UPDATE meeting_recording_jobs SET status = 'running', owner = 'w1' \
             WHERE recording_id = $1 AND kind = 'compose'",
            "ck_meeting_recording_jobs_running",
        ),
        (
            "UPDATE meeting_recording_jobs SET owner = 'w1', lease_until = now() \
             WHERE recording_id = $1 AND kind = 'compose'",
            "ck_meeting_recording_jobs_running",
        ),
        (
            "UPDATE meeting_recording_jobs SET status = 'cancelled' \
             WHERE recording_id = $1 AND kind = 'compose'",
            "ck_meeting_recording_jobs_status",
        ),
        (
            "UPDATE meeting_recording_jobs SET last_error = repeat('x', 65) \
             WHERE recording_id = $1 AND kind = 'compose'",
            "ck_meeting_recording_jobs_last_error",
        ),
        (
            "INSERT INTO meeting_recording_jobs (recording_id, kind, org_id, status) \
             SELECT id, 'hash', org_id, 'queued' FROM meeting_recordings WHERE id = $1",
            "ck_meeting_recording_jobs_kind",
        ),
        (
            "UPDATE meeting_recording_log_objects SET last_us = first_us - 1 WHERE recording_id = $1",
            "ck_meeting_recording_log_objects_times",
        ),
        (
            "UPDATE meeting_recording_log_objects SET bytes = 0 WHERE recording_id = $1",
            "ck_meeting_recording_log_objects_bytes",
        ),
        (
            "UPDATE meeting_recording_log_objects SET bytes = 67108865 WHERE recording_id = $1",
            "ck_meeting_recording_log_objects_bytes",
        ),
        (
            "UPDATE meeting_recording_log_objects SET sha256 = '\\x00' WHERE recording_id = $1",
            "ck_meeting_recording_log_objects_sha256",
        ),
        (
            "UPDATE meeting_recording_log_keys SET key_salt = '\\x00' WHERE recording_id = $1",
            "ck_meeting_recording_log_keys_key_salt",
        ),
        (
            "UPDATE meeting_recording_log_keys SET master_key_id = 'XYZ' WHERE recording_id = $1",
            "ck_meeting_recording_log_keys_master_key_id",
        ),
    ] {
        assert_eq!(
            check_violation(&db.pool, sql, rec).await.as_deref(),
            Some(constraint),
            "{sql}"
        );
    }

    // One compose runs at a time on the whole installation.
    let other = composing_recording(&db.pool, &fix).await;
    let claim = "UPDATE meeting_recording_jobs \
                 SET status = 'running', owner = 'w1', lease_until = now() + interval '2 minutes' \
                 WHERE recording_id = $1 AND kind = 'compose'";
    sqlx::query(claim)
        .bind(rec)
        .execute(&db.pool)
        .await
        .unwrap();
    let err = sqlx::query(claim)
        .bind(other)
        .execute(&db.pool)
        .await
        .expect_err("a second running compose is refused");
    let db_err = err.as_database_error().unwrap();
    assert_eq!(db_err.code().as_deref(), Some("23505"));
    assert_eq!(
        db_err.constraint(),
        Some("uq_meeting_recording_jobs_running_compose")
    );

    db.finish().await;
}

#[tokio::test]
async fn a_finished_file_is_refused_for_a_rust_row() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let input = ProcessingInput {
        size_bytes: 2048,
        duration_seconds: Some(12),
        reason_if_unset: RecordingEndReason::EgressInterrupted,
    };

    // Active, with and without a log.
    for with_log in [false, true] {
        let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
        if with_log {
            add_log_object(&db.pool, rec, 1, 0).await;
        }
        let mut tx = db.pool.begin().await.unwrap();
        lock_recording(&mut tx, rec).await.unwrap();
        assert!(!to_processing(&mut tx, rec, input).await.unwrap());
        tx.commit().await.unwrap();
        assert_eq!(
            recording_status_and_reason(&db.pool, rec).await,
            (RecordingStatus::Recording, None)
        );
        assert!(
            run_end_capture(
                &db.pool,
                rec,
                RecordingEndReason::EgressLost,
                ReasonRule::KeepFirst
            )
            .await
        );

        // Composing, or failed less than 23 hours ago: the same.
        let mut tx = db.pool.begin().await.unwrap();
        lock_recording(&mut tx, rec).await.unwrap();
        assert!(!to_processing(&mut tx, rec, input).await.unwrap());
        tx.commit().await.unwrap();
        let expected = if with_log {
            RecordingStatus::Composing
        } else {
            RecordingStatus::Failed
        };
        assert_eq!(recording_status_and_reason(&db.pool, rec).await.0, expected);
    }

    // An `egress` row still takes it, from an active state and from a recent failure.
    let egress = egress_recording_in(&db.pool, &fix, RecordingStatus::Failed).await;
    let mut tx = db.pool.begin().await.unwrap();
    lock_recording(&mut tx, egress).await.unwrap();
    assert!(to_processing(&mut tx, egress, input).await.unwrap());
    tx.commit().await.unwrap();

    db.finish().await;
}

#[tokio::test]
async fn a_rejected_file_goes_back_to_composing_with_the_live_claim_before_the_deadline() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let delay = Duration::from_secs(300);

    let rec = composed_recording(&db.pool, &fix, 1).await;
    sqlx::query(
        "UPDATE meeting_recording_jobs SET attempts = 2 \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(rec)
    .execute(&db.pool)
    .await
    .unwrap();
    // The hash attempts of this file are used up but for the one claimed now.
    sqlx::query("UPDATE meeting_recordings SET processing_attempts = 4 WHERE id = $1")
        .bind(rec)
        .execute(&db.pool)
        .await
        .unwrap();
    let claim = claim_hash_attempt(&db.pool, rec).await;
    assert_eq!(claim.0, 5);

    // A claim that is not the live one: another attempt number, another lease.
    for stale in [
        (claim.0 - 1, claim.1),
        (claim.0 + 1, claim.1),
        (claim.0, claim.1 + 1),
    ] {
        assert!(!run_processing_to_composing(&db.pool, rec, stale, delay).await);
    }
    // At the deadline and after it the row may only fail.
    for past in ["now()", "now() - interval '1 second'"] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE meeting_recording_jobs SET deadline_at = {past} \
             WHERE recording_id = $1 AND kind = 'compose'"
        )))
        .bind(rec)
        .execute(&db.pool)
        .await
        .unwrap();
        assert!(!run_processing_to_composing(&db.pool, rec, claim, delay).await);
    }
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await.0,
        RecordingStatus::Processing
    );
    assert_eq!(
        job_of(&db.pool, rec, "compose").await.unwrap().status,
        "done"
    );

    sqlx::query(
        "UPDATE meeting_recording_jobs SET deadline_at = now() + interval '1 hour' \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(rec)
    .execute(&db.pool)
    .await
    .unwrap();
    let events_before = events_of(&db.pool, rec, "meeting.recording_changed").await;
    assert!(run_processing_to_composing(&db.pool, rec, claim, delay).await);

    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Composing,
            Some(RecordingEndReason::HostStopped)
        )
    );
    assert_eq!(text_of(&db.pool, rec, "processing_lease_until").await, None);
    assert_eq!(text_of(&db.pool, rec, "processing_next_at").await, None);
    let compose = job_of(&db.pool, rec, "compose").await.unwrap();
    assert_eq!(compose.status, "queued");
    assert_eq!(compose.attempts, 2, "a rejected file keeps the count");
    assert_eq!(compose.last_error.as_deref(), Some("output_rejected"));
    assert!(compose.has_first_failed);
    assert!(!compose.has_owner && !compose.has_lease);
    let (waits, first_failed): (bool, String) = sqlx::query_as(
        "SELECT next_at = updated_at + interval '300 seconds', first_failed_at::text \
         FROM meeting_recording_jobs WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(rec)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(waits, "the next run waits for the given delay");
    assert_eq!(
        events_of(&db.pool, rec, "meeting.recording_changed").await,
        events_before + 1
    );
    let payload = last_changed_payload(&db.pool, rec).await;
    assert_eq!(payload["status"], "processing");
    assert_eq!(payload["isDeletable"], true);
    // The key and the log are still there for the next run.
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_keys", rec).await,
        1
    );
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", rec).await,
        1
    );
    // The claim is spent with the move.
    assert!(!run_processing_to_composing(&db.pool, rec, claim, delay).await);

    // The next run reports under its own key. A second rejection keeps the first failure time.
    let key = recording_output_key(fix.org_id, rec, 2);
    assert!(
        run_composing_to_processing(&db.pool, rec, &key, 4096, None)
            .await
            .unwrap()
    );
    // The new file is read from the start: no attempt counted, no lease, its turn now.
    let (attempts, has_lease, is_due_now): (i32, bool, bool) = sqlx::query_as(
        "SELECT processing_attempts, processing_lease_until IS NOT NULL, \
                processing_next_at = updated_at \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(rec)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!((attempts, has_lease, is_due_now), (0, false, true));
    let claim2 = claim_hash_attempt(&db.pool, rec).await;
    assert_eq!(claim2.0, 1, "a new file starts its hash attempts again");
    assert!(run_processing_to_composing(&db.pool, rec, claim2, delay).await);
    let first_failed_after: String = sqlx::query_scalar(
        "SELECT first_failed_at::text FROM meeting_recording_jobs \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(rec)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(first_failed_after, first_failed);

    // An `egress` row in `processing` never goes back, whatever its claim.
    let egress = egress_recording_in(&db.pool, &fix, RecordingStatus::Processing).await;
    let egress_claim = claim_hash_attempt(&db.pool, egress).await;
    assert!(!run_processing_to_composing(&db.pool, egress, egress_claim, delay).await);
    assert_eq!(
        recording_status_and_reason(&db.pool, egress).await.0,
        RecordingStatus::Processing
    );

    db.finish().await;
}

#[tokio::test]
async fn ready_and_failed_remove_the_key_and_the_log_and_leave_a_purge_row() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    // `processing` to `ready`, through the hash worker.
    let ready = composed_recording(&db.pool, &fix, 1).await;
    add_log_object(&db.pool, ready, 1, 1).await;
    let store = FakeRecordingBlobStore::new();
    let deps = make_deps(db.pool.clone(), store.clone());
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Ready);
    assert_eq!(
        recording_status_and_reason(&db.pool, ready).await.0,
        RecordingStatus::Ready
    );
    assert_log_settled(&db.pool, ready, 1, "ready").await;
    // The hash worker read the file under the key of the compose run.
    assert_eq!(
        store.verify_calls()[0].0,
        recording_output_key(fix.org_id, ready, 1)
    );
    assert_eq!(
        job_of(&db.pool, ready, "compose").await.unwrap().status,
        "done"
    );

    // `composing` to `failed`.
    let gave_up = composing_recording(&db.pool, &fix).await;
    let events_before = events_of(&db.pool, gave_up, "meeting.recording_changed").await;
    assert!(run_composing_to_failed(&db.pool, gave_up, "deadline_passed").await);
    assert_eq!(
        recording_status_and_reason(&db.pool, gave_up).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::ProcessingFailed)
        )
    );
    assert_log_settled(&db.pool, gave_up, 1, "failed compose").await;
    let compose = job_of(&db.pool, gave_up, "compose").await.unwrap();
    assert_eq!(compose.status, "failed");
    assert_eq!(compose.last_error.as_deref(), Some("deadline_passed"));
    assert!(!compose.has_owner && !compose.has_lease);
    assert_eq!(
        events_of(&db.pool, gave_up, "meeting.recording_changed").await,
        events_before + 1
    );
    assert_eq!(
        last_changed_payload(&db.pool, gave_up).await["status"],
        "failed"
    );
    // Only a composing row takes this move.
    assert!(!run_composing_to_failed(&db.pool, gave_up, "deadline_passed").await);
    let active = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    assert!(!run_composing_to_failed(&db.pool, active, "deadline_passed").await);
    assert!(
        run_end_capture(
            &db.pool,
            active,
            RecordingEndReason::HostStopped,
            ReasonRule::KeepFirst
        )
        .await
    );

    // `processing` to `failed`. A purge row that is already there is written again.
    let rejected = composed_recording(&db.pool, &fix, 1).await;
    sqlx::query("INSERT INTO meeting_recording_purges (recording_id, org_id) VALUES ($1, $2)")
        .bind(rejected)
        .bind(fix.org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let earlier = age_purge_row(&db.pool, rejected).await;
    let mut tx = db.pool.begin().await.unwrap();
    lock_recording(&mut tx, rejected).await.unwrap();
    assert!(
        to_failed(
            &mut tx,
            rejected,
            RecordingEndReason::ProcessingFailed,
            ReasonRule::Override
        )
        .await
        .unwrap()
    );
    tx.commit().await.unwrap();
    assert_log_settled(&db.pool, rejected, 2, "failed hash").await;
    assert_purge_written_again(&db.pool, rejected, &earlier, "failed hash").await;

    // An `egress` recording that ends leaves none of this.
    let before: Vec<i64> = {
        let mut counts = Vec::new();
        for table in WORK_TABLES {
            counts.push(rows_in(&db.pool, table).await);
        }
        counts
    };
    egress_recording_in(&db.pool, &fix, RecordingStatus::Ready).await;
    egress_recording_in(&db.pool, &fix, RecordingStatus::Failed).await;
    for (table, count) in WORK_TABLES.iter().zip(before) {
        assert_eq!(rows_in(&db.pool, table).await, count, "{table}");
    }

    db.finish().await;
}

#[tokio::test]
async fn a_composing_recording_is_not_active_and_reads_as_processing() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let fake = FakeEgressPlane::new();
    let wakes = RecordingWakes::new(None);
    let svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        wakes.clone(),
    );

    let rec = composing_recording(&db.pool, &fix).await;

    // It is not the meeting's active recording, and a stop answers as for any ended one.
    let mut tx = db.pool.begin().await.unwrap();
    assert!(
        lock_active_recording_of_meeting(&mut tx, fix.meeting_id)
            .await
            .unwrap()
            .is_none()
    );
    tx.rollback().await.unwrap();
    assert!(matches!(
        svc.stop(&host, fix.meeting_id, rec).await,
        Err(MeetingError::RecordingNotActive)
    ));
    assert!(fake.take_calls().is_empty());

    // It does not hold up the next recording.
    let next = svc.start(&host, fix.meeting_id).await.unwrap();
    assert_eq!(next.status, RecordingStatus::Recording);
    assert!(!next.is_deletable);
    fake.take_calls();

    // The stray sweep leaves a job alone whose key names a composing recording.
    let deps = make_reconcile_deps(db.pool.clone(), &fake, true, wakes.clone());
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_fake_1".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(true));
    fake.push_list_active_answer(Ok(vec![EgressJob {
        egress_id: "EG_other".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: Some(format!(
            "egress/{}/{}.mp4",
            fix.org_id.hyphenated(),
            rec.hyphenated()
        )),
        status: EgressStatus::Active,
        file: None,
    }]));
    let report = reconcile_once(&deps).await.unwrap();
    assert!(report.stray_sweep_ran);
    assert_eq!(report.strays_stopped, 0);
    assert!(
        !fake
            .take_calls()
            .iter()
            .any(|call| matches!(call, EgressCall::Stop { .. }))
    );

    // The list gives the status a client knows and says what the client may do with the row.
    let mut conn = db.pool.acquire().await.unwrap();
    let asked_ms = database_ms(&db.pool).await;
    let listed =
        list_readable_recordings(&mut conn, fix.org_id, fix.host_id, fix.meeting_id, None, 10)
            .await
            .unwrap();
    let answered_ms = database_ms(&db.pool).await;
    let composing = listed.iter().find(|r| r.recording.id == rec).unwrap();
    assert_eq!(composing.recording.status, RecordingStatus::Composing);
    assert!(composing.recording.is_deletable);
    assert!(!composing.recording.is_delayed);
    // Its recorded time is a few moments, so the wait is one step of 5 minutes.
    let expected_at = composing.recording.expected_ready_at.clone().unwrap();
    let from_ms = epoch_ms(&db.pool, &expected_at).await - 5 * 60 * 1000;
    assert!((asked_ms..=answered_ms).contains(&from_ms), "{expected_at}");
    assert!(!composing.recording.has_missing_people);
    assert!(!composing.recording.has_missing_pictures);
    let as_json = serde_json::to_value(&composing.recording).unwrap();
    assert_eq!(as_json["status"], "processing");
    assert_eq!(as_json["isDeletable"], true);
    assert_eq!(as_json["isDelayed"], false);
    assert_eq!(as_json["expectedReadyAt"], expected_at.as_str());
    assert_eq!(as_json["hasMissingPeople"], false);
    assert_eq!(as_json["hasMissingPictures"], false);
    drop(conn);

    // A file that was rejected once makes the row read as delayed, in `processing` and back in
    // `composing`. A `processing` row cannot be deleted.
    let key = recording_output_key(fix.org_id, rec, 1);
    assert!(
        run_composing_to_processing(&db.pool, rec, &key, 4096, None)
            .await
            .unwrap()
    );
    let read = |pool: PgPool| async move {
        let mut conn = pool.acquire().await.unwrap();
        list_readable_recordings(&mut conn, fix.org_id, fix.host_id, fix.meeting_id, None, 10)
            .await
            .unwrap()
            .into_iter()
            .find(|r| r.recording.id == rec)
            .unwrap()
            .recording
    };
    let processing = read(db.pool.clone()).await;
    assert_eq!(processing.status, RecordingStatus::Processing);
    assert!(!processing.is_deletable);
    assert!(!processing.is_delayed);

    // What a recorder left out is read from the row, each of the two on its own.
    for (people, pictures) in [(true, false), (false, true)] {
        sqlx::query(
            "UPDATE meeting_recordings SET missing_people = $2, missing_pictures = $3 \
             WHERE id = $1",
        )
        .bind(rec)
        .bind(people)
        .bind(pictures)
        .execute(&db.pool)
        .await
        .unwrap();
        let read_back = read(db.pool.clone()).await;
        assert_eq!(
            (read_back.has_missing_people, read_back.has_missing_pictures),
            (people, pictures)
        );
        let mut tx = db.pool.begin().await.unwrap();
        let locked = lock_recording(&mut tx, rec).await.unwrap().unwrap();
        assert_eq!(
            (locked.row.missing_people, locked.row.missing_pictures),
            (people, pictures)
        );
        tx.rollback().await.unwrap();
    }

    let claim = claim_hash_attempt(&db.pool, rec).await;
    assert!(run_processing_to_composing(&db.pool, rec, claim, Duration::from_secs(60)).await);
    let back = read(db.pool.clone()).await;
    assert_eq!(back.status, RecordingStatus::Composing);
    assert!(back.is_deletable);
    assert!(back.is_delayed);

    // Once the recording ended, it is no longer delayed.
    assert!(run_composing_to_failed(&db.pool, rec, "deadline_passed").await);
    let ended = read(db.pool.clone()).await;
    assert_eq!(ended.status, RecordingStatus::Failed);
    assert!(ended.is_deletable);
    assert!(!ended.is_delayed);

    db.finish().await;
}

async fn database_ms(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT trunc(extract(epoch FROM clock_timestamp()) * 1000)::bigint")
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn epoch_ms(pool: &PgPool, at: &str) -> i64 {
    sqlx::query_scalar("SELECT round(extract(epoch FROM $1::timestamptz) * 1000)::bigint")
        .bind(at)
        .fetch_one(pool)
        .await
        .unwrap()
}
