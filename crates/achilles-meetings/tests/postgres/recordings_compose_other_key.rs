//! PostgreSQL tests for a compose job whose log was sealed under a master key this process does
//! not hold: the job waits and keeps its recording, holds nobody back, uses up no full try, says
//! in the log which key is asked for, and ends with its recording at the deadline.

use achilles_meetings::recordings_for_test::{
    ReconcileMemory, list_readable_recordings, reconcile_once_with_memory,
};
use achilles_meetings::{
    ComposeFailure, ControlError, RecordingEndReason, RecordingStatus, RecordingWakes,
};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_compose_tries::{HOUR, MINUTE, assert_wait, fail_next_run, tries_of};
use crate::recordings_composing_support::{
    KEY_SALT, MASTER_KEY_ID, composing_recording, job_of, rows_of,
};
use crate::recordings_control_support::{
    LogCapture, MASTER_KEY, adopt_key, compose_wait_seconds, control, exec, keyring,
    make_compose_due, scalar, waiting_compose,
};
use crate::recordings_support::{
    FakeEgressPlane, RecordingFixture, make_reconcile_deps, recording_status_and_reason,
    setup_live_meeting,
};

async fn is_delayed(pool: &PgPool, fix: &RecordingFixture, recording_id: Uuid) -> bool {
    let mut conn = pool.acquire().await.unwrap();
    list_readable_recordings(&mut conn, fix.org_id, fix.host_id, fix.meeting_id, None, 10)
        .await
        .unwrap()
        .into_iter()
        .find(|listed| listed.recording.id == recording_id)
        .expect("the recording is listed for its host")
        .recording
        .is_delayed
}

async fn first_failed_us(pool: &PgPool, recording_id: Uuid) -> Option<i64> {
    scalar(
        pool,
        "SELECT (extract(epoch FROM first_failed_at) * 1000000)::bigint \
         FROM meeting_recording_jobs WHERE recording_id = $1 AND kind = 'compose'",
        recording_id,
    )
    .await
}

/// Every way a line could show these bytes: hex in both cases, base64 with and without
/// padding, and the list of numbers that `Debug` prints.
fn spellings(bytes: &[u8]) -> Vec<String> {
    use base64ct::{Base64, Base64Unpadded, Encoding};
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    vec![
        hex.to_uppercase(),
        hex,
        Base64::encode_string(bytes),
        Base64Unpadded::encode_string(bytes),
        format!("{bytes:?}"),
    ]
}

#[tokio::test]
async fn a_log_sealed_under_another_master_key_waits_and_holds_nobody_back() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    // The key row of the first recording names a master key this process does not hold. A
    // second recording waits behind it.
    let foreign = composing_recording(&db.pool, &fix).await;
    let healthy = waiting_compose(&db.pool, &fix, 1).await;
    assert!(!is_delayed(&db.pool, &fix, foreign).await);

    let logs = LogCapture::start();
    assert!(matches!(
        ctl.claim_compose("composer-a").await,
        Err(ControlError::KeyMissing)
    ));
    let lines = logs.lines();
    drop(logs);

    // The recording keeps its log, and its job stands back for an hour.
    assert_eq!(
        recording_status_and_reason(&db.pool, foreign).await.0,
        RecordingStatus::Composing
    );
    let job = job_of(&db.pool, foreign, "compose").await.unwrap();
    assert_eq!(
        (job.status.as_str(), job.last_error.as_deref()),
        ("queued", Some("log_key_missing"))
    );
    assert_wait(
        compose_wait_seconds(&db.pool, foreign).await,
        HOUR,
        "the first time",
    );
    for table in [
        "meeting_recording_log_keys",
        "meeting_recording_log_objects",
    ] {
        assert_eq!(rows_of(&db.pool, table, foreign).await, 1, "{table}");
    }
    // It used up no full try, and the people are told that the file is late.
    assert_eq!(tries_of(&db.pool, foreign).await, (1, 0));
    assert!(is_delayed(&db.pool, &fix, foreign).await);
    let first_failed = first_failed_us(&db.pool, foreign).await;
    assert!(first_failed.is_some());

    // The log says which master key the row asks for and which one this process holds.
    let held = keyring().master_key_id().to_owned();
    let ours: Vec<&String> = lines
        .iter()
        .filter(|line| line.contains("achilles_meetings") && line.contains("master_key_id"))
        .collect();
    assert_eq!(ours.len(), 1, "one line about the key: {lines:#?}");
    let line = ours[0];
    assert!(line.starts_with("WARN "), "{line}");
    for field in [
        format!("recording_id={foreign}"),
        format!("expected_master_key_id={MASTER_KEY_ID}"),
        format!("held_master_key_id={held}"),
    ] {
        assert!(line.contains(&field), "{field} in {line}");
    }
    // No line holds the master key, the salt, or the key this process would derive.
    let derived = keyring().log_key(foreign, &KEY_SALT, &held).unwrap();
    for (what, bytes) in [
        ("the master key", MASTER_KEY.as_slice()),
        ("the salt", KEY_SALT.as_slice()),
        ("a derived key", derived.expose_raw_bytes().as_slice()),
    ] {
        for spelling in spellings(bytes) {
            assert!(
                !lines.iter().any(|line| line.contains(&spelling)),
                "{what} is in the log"
            );
        }
    }

    // The job behind it is not held back: the next claim takes it.
    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    assert_eq!(grant.recording_id, healthy);
    ctl.fail_compose(healthy, grant.lease.fence, ComposeFailure::StoreUnavailable)
        .await
        .unwrap();
    make_compose_due(&db.pool, healthy, -600).await;

    // An hour later nothing has changed: the same answer, the same wait, the first failure
    // still the first.
    make_compose_due(&db.pool, foreign, 1).await;
    assert!(matches!(
        ctl.claim_compose("composer-a").await,
        Err(ControlError::KeyMissing)
    ));
    assert_wait(
        compose_wait_seconds(&db.pool, foreign).await,
        HOUR,
        "the second time",
    );
    assert_eq!(tries_of(&db.pool, foreign).await, (2, 0));
    assert_eq!(first_failed_us(&db.pool, foreign).await, first_failed);

    // A process with the right master key takes the job, and its first full try is the first.
    adopt_key(&db.pool, foreign).await;
    let waits = fail_next_run(&db.pool, &ctl, foreign, ComposeFailure::Internal).await;
    assert_wait(waits, MINUTE, "the first full try");
    assert_eq!(tries_of(&db.pool, foreign).await, (3, 1));

    db.finish().await;
}

#[tokio::test]
async fn a_log_sealed_under_another_master_key_ends_at_its_deadline() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let fake = FakeEgressPlane::new();
    let deps = make_reconcile_deps(db.pool.clone(), &fake, false, RecordingWakes::new(None));
    let mut memory = ReconcileMemory::default();

    let foreign = composing_recording(&db.pool, &fix).await;
    assert!(matches!(
        ctl.claim_compose("composer-a").await,
        Err(ControlError::KeyMissing)
    ));
    // Before the deadline the comparing pass leaves the waiting job alone.
    let report = reconcile_once_with_memory(&deps, &mut memory)
        .await
        .unwrap();
    assert_eq!((report.active_updated, report.active_errors), (0, 0));
    assert_eq!(
        recording_status_and_reason(&db.pool, foreign).await.0,
        RecordingStatus::Composing
    );

    // At the deadline it ends the recording, as it ends every other one.
    exec(
        &db.pool,
        "UPDATE meeting_recording_jobs SET deadline_at = now() \
         WHERE recording_id = $1 AND kind = 'compose'",
        foreign,
    )
    .await;
    let report = reconcile_once_with_memory(&deps, &mut memory)
        .await
        .unwrap();
    assert_eq!((report.active_updated, report.active_errors), (1, 0));
    assert_eq!(
        recording_status_and_reason(&db.pool, foreign).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::ProcessingFailed)
        )
    );
    let job = job_of(&db.pool, foreign, "compose").await.unwrap();
    assert_eq!(
        (job.status.as_str(), job.last_error.as_deref()),
        ("failed", Some("deadline_passed"))
    );
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_keys", foreign).await,
        0
    );
    assert!(!is_delayed(&db.pool, &fix, foreign).await);
    // Nothing is left to claim.
    make_compose_due(&db.pool, foreign, 1).await;
    assert!(ctl.claim_compose("composer-a").await.unwrap().is_none());
    assert_eq!(fake.take_calls(), vec![]);

    db.finish().await;
}
