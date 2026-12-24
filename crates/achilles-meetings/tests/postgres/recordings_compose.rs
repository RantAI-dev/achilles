//! PostgreSQL tests for the calls of a compose worker: the order of claims, the one running
//! compose, the finished file and its check, a failed run with its wait, the deadline, a log
//! whose key is gone, and a worker in a second process.

use std::sync::Arc;
use std::time::Duration;

use achilles_meetings::recordings_for_test::recording_output_key;
use achilles_meetings::{
    ComposeFailure, ComposeResult, ControlError, LimitKind, RecorderControl, RecordingEndReason,
    RecordingStatus, RecordingStoreError, RecordingWakes, StoredLogObject,
};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{
    add_log_object, assert_log_settled, claim_hash_attempt, events_of, job_of, rows_of,
    run_processing_to_composing, run_to_composing, rust_recording_in,
};
use crate::recordings_control_support::{
    FakeOutputStore, compose_wait_seconds, control, exec, expire_lease, keyring, lease_seconds,
    make_compose_due, scalar, second_pool, waiting_compose,
};
use crate::recordings_hash_support::assert_wake_received;
use crate::recordings_support::{recording_status_and_reason, setup_live_meeting};

const CHANGED: &str = "meeting.recording_changed";
const MAX_COMPOSED_BYTES: u64 = 3_758_096_384;
const MINUTE: f64 = 60.0;
const HOUR: f64 = 3600.0;

fn result(size_bytes: u64) -> ComposeResult {
    ComposeResult {
        size_bytes,
        duration_ms: 59_999,
    }
}

fn control_with_store(pool: &PgPool) -> (RecorderControl, Arc<FakeOutputStore>) {
    let store = FakeOutputStore::new();
    let ctl = control(pool).with_output_store(store.clone());
    (ctl, store)
}

async fn status_of(pool: &PgPool, recording_id: Uuid) -> RecordingStatus {
    recording_status_and_reason(pool, recording_id).await.0
}

#[tokio::test]
async fn a_compose_claim_gives_one_worker_the_grant() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);

    assert!(ctl.claim_compose("composer-a").await.unwrap().is_none());

    let id = waiting_compose(&db.pool, &fix, 2).await;
    exec(
        &db.pool,
        "UPDATE meeting_recording_jobs SET consent_seq = 4, consent_view_seq = 9 \
         WHERE recording_id = $1 AND kind = 'capture'",
        id,
    )
    .await;
    let grant = ctl
        .claim_compose("composer-a")
        .await
        .unwrap()
        .expect("the waiting compose job");
    assert_eq!(grant.recording_id, id);
    assert_eq!(grant.org_id, fix.org_id);
    assert_eq!(
        grant.log_prefix,
        format!("recording-logs/{}/{}/", fix.org_id, id)
    );
    assert_eq!(grant.output_key, recording_output_key(fix.org_id, id, 1));
    assert_eq!(
        grant.output_key,
        format!("egress/{}/{}.f0000000001.mp4", fix.org_id, id)
    );
    assert_eq!(grant.max_output_bytes, MAX_COMPOSED_BYTES);
    assert_eq!(grant.lease.fence, 1);
    assert!(!grant.lease.stop_requested);
    // The consents of a recording are counted on its capture job.
    assert_eq!(
        (grant.lease.consent_seq, grant.lease.consent_view_seq),
        (4, 9)
    );
    assert_eq!(grant.consents.consent_seq, 4);
    assert!(grant.consents.intervals.is_empty());
    let seqs: Vec<(i64, u32)> = grant
        .objects
        .iter()
        .map(|StoredLogObject { fence, meta }| (*fence, meta.seq))
        .collect();
    assert_eq!(seqs, [(1, 0), (1, 1)]);
    let first = grant.objects.first().unwrap().meta;
    assert_eq!(
        (first.first_us, first.last_us, first.bytes, first.sha256),
        (1000, 2000, 4096, [9; 32])
    );

    let keyring = keyring();
    let expected = keyring
        .log_key(
            id,
            &crate::recordings_composing_support::KEY_SALT,
            keyring.master_key_id(),
        )
        .unwrap();
    assert_eq!(
        grant.log_key.expose_raw_bytes(),
        expected.expose_raw_bytes()
    );
    let printed = format!("{grant:?}");
    assert!(printed.contains("LogKey(..)"), "{printed}");
    assert!(!printed.contains(&format!("{:?}", expected.expose_raw_bytes())));

    let job = job_of(&db.pool, id, "compose").await.unwrap();
    assert_eq!(
        (job.status.as_str(), job.fence, job.attempts),
        ("running", 1, 1)
    );
    let lease = lease_seconds(&db.pool, id, "compose").await;
    assert!(
        (110.0..=120.0).contains(&lease),
        "a 120 s lease, got {lease}"
    );

    // A renew keeps the lease and stores how far the run is.
    exec(
        &db.pool,
        "UPDATE meeting_recording_jobs \
         SET lease_until = clock_timestamp() + interval '1 second' \
         WHERE recording_id = $1 AND kind = 'compose'",
        id,
    )
    .await;
    let lease = ctl.renew_compose(id, 1, 30_000).await.unwrap();
    assert_eq!((lease.fence, lease.stop_requested), (1, false));
    assert!(lease_seconds(&db.pool, id, "compose").await > 110.0);
    let progress: i64 = scalar(
        &db.pool,
        "SELECT progress_ms FROM meeting_recording_jobs \
         WHERE recording_id = $1 AND kind = 'compose'",
        id,
    )
    .await;
    assert_eq!(progress, 30_000);

    db.finish().await;
}

#[tokio::test]
async fn only_one_compose_runs_at_a_time() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let first = waiting_compose(&db.pool, &fix, 1).await;
    let second = waiting_compose(&db.pool, &fix, 1).await;

    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    assert_eq!(grant.recording_id, first, "the job that waited longest");
    assert!(ctl.claim_compose("composer-b").await.unwrap().is_none());
    let waiting = job_of(&db.pool, second, "compose").await.unwrap();
    assert_eq!(
        (waiting.status.as_str(), waiting.fence, waiting.attempts),
        ("queued", 0, 0)
    );

    // Two claims at the same moment: the second one meets the rule of the database, and its
    // answer is "nothing to do", not an error. The first job is held here as a claim that has
    // not committed yet, so the claim under test picks the other job.
    exec(
        &db.pool,
        "UPDATE meeting_recording_jobs SET status = 'queued', owner = NULL, lease_until = NULL \
         WHERE recording_id = $1 AND kind = 'compose'",
        first,
    )
    .await;
    let mut open_claim = db.pool.begin().await.unwrap();
    sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET status = 'running', owner = 'composer-a', \
             lease_until = clock_timestamp() + interval '120 seconds' \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(first)
    .execute(&mut *open_claim)
    .await
    .unwrap();
    let pool = db.pool.clone();
    let racing = tokio::spawn(async move {
        control(&pool)
            .claim_compose("composer-b")
            .await
            .map(|g| g.is_some())
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !racing.is_finished(),
        "the second claim waits for the first"
    );
    open_claim.commit().await.unwrap();
    assert_eq!(racing.await.unwrap(), Ok(false));
    assert_eq!(job_of(&db.pool, second, "compose").await.unwrap(), waiting);

    db.finish().await;
}

#[tokio::test]
async fn compose_claims_take_a_lost_run_first_and_a_failing_job_last() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let failing = waiting_compose(&db.pool, &fix, 1).await;
    let healthy = waiting_compose(&db.pool, &fix, 1).await;
    make_compose_due(&db.pool, failing, 600).await;
    make_compose_due(&db.pool, healthy, 60).await;

    // The older job goes first. Its worker dies: the run whose lease ran out is taken again
    // before any waiting job, because no other compose can run beside it.
    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    assert_eq!((grant.recording_id, grant.lease.fence), (failing, 1));
    expire_lease(&db.pool, failing, "compose").await;
    let grant = ctl.claim_compose("composer-b").await.unwrap().unwrap();
    assert_eq!((grant.recording_id, grant.lease.fence), (failing, 2));
    assert_eq!(
        grant.output_key,
        recording_output_key(fix.org_id, failing, 2)
    );
    assert_eq!(
        ctl.renew_compose(failing, 1, 0).await,
        Err(ControlError::Lost)
    );
    assert_eq!(
        ctl.fail_compose(failing, 1, ComposeFailure::Internal).await,
        Err(ControlError::Lost)
    );

    // That run fails. However long the failing job has waited, the job with fewer runs goes
    // before it, so a job that always fails costs a healthy one a single run.
    ctl.fail_compose(failing, 2, ComposeFailure::Internal)
        .await
        .unwrap();
    make_compose_due(&db.pool, failing, 600).await;
    let grant = ctl.claim_compose("composer-b").await.unwrap().unwrap();
    assert_eq!(grant.recording_id, healthy, "the healthy job goes first");
    assert!(ctl.claim_compose("composer-a").await.unwrap().is_none());

    // Once the healthy job is out of the way, the failing one gets its next run.
    ctl.fail_compose(healthy, 1, ComposeFailure::StoreUnavailable)
        .await
        .unwrap();
    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    assert_eq!((grant.recording_id, grant.lease.fence), (failing, 3));

    db.finish().await;
}

#[tokio::test]
async fn a_finished_compose_hands_its_file_to_the_hash_worker() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let (ctl, store) = control_with_store(&db.pool);
    let id = waiting_compose(&db.pool, &fix, 1).await;

    // A first file was rejected by the hash worker, so the row carries a used attempt.
    let key_1 = recording_output_key(fix.org_id, id, 1);
    ctl.claim_compose("composer-a").await.unwrap().unwrap();
    store.put(&key_1, 4096);
    ctl.finish_compose(id, 1, result(4096)).await.unwrap();
    let claim = claim_hash_attempt(&db.pool, id).await;
    assert!(run_processing_to_composing(&db.pool, id, claim, Duration::ZERO).await);
    // The run that was rejected is over: asking again does not bring its file back.
    assert_eq!(
        ctl.finish_compose(id, 1, result(4096)).await,
        Err(ControlError::Lost)
    );
    assert_eq!(status_of(&db.pool, id).await, RecordingStatus::Composing);

    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    assert_eq!(grant.lease.fence, 2);
    let key_2 = grant.output_key.clone();
    store.put(&key_2, 123_456);
    store.expect_idle_pool(&db.pool, 4);
    let events = events_of(&db.pool, id, CHANGED).await;

    ctl.finish_compose(id, 2, result(123_456)).await.unwrap();
    assert!(
        !store.saw_busy_pool(),
        "the store is asked outside any transaction"
    );
    assert_eq!(store.calls().last(), Some(&key_2));
    let row: (String, String, i64, i32, i32, bool, bool) = sqlx::query_as(
        "SELECT status, storage_key, size_bytes, duration_seconds, processing_attempts, \
                processing_lease_until IS NULL, processing_next_at <= now() \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        row,
        ("processing".to_owned(), key_2, 123_456, 59, 0, true, true)
    );
    let job = job_of(&db.pool, id, "compose").await.unwrap();
    assert_eq!((job.status.as_str(), job.fence), ("done", 2));
    assert!(!job.has_owner && !job.has_lease);
    assert_eq!(events_of(&db.pool, id, CHANGED).await, events + 1);

    // The answer was lost and the worker asks again: the same answer, and nothing moves.
    ctl.finish_compose(id, 2, result(123_456)).await.unwrap();
    assert_eq!(events_of(&db.pool, id, CHANGED).await, events + 1);
    // The other calls of that run are over.
    assert_eq!(ctl.renew_compose(id, 2, 1).await, Err(ControlError::Lost));
    assert_eq!(
        ctl.fail_compose(id, 2, ComposeFailure::Internal).await,
        Err(ControlError::Lost)
    );
    assert_eq!(status_of(&db.pool, id).await, RecordingStatus::Processing);

    db.finish().await;
}

#[tokio::test]
async fn a_finished_compose_wakes_the_hash_worker_of_its_process() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakeOutputStore::new();
    let wakes = RecordingWakes::new(None);
    let ctl = control(&db.pool)
        .with_output_store(store.clone())
        .with_wakes(wakes.clone());
    let id = waiting_compose(&db.pool, &fix, 1).await;
    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();

    // A file that is not taken wakes nobody.
    assert!(matches!(
        ctl.finish_compose(id, 1, result(4096)).await,
        Err(ControlError::Unavailable(_))
    ));
    assert_eq!(
        ctl.finish_compose(id, 0, result(4096)).await,
        Err(ControlError::Lost)
    );
    assert_wake_received(&wakes.hash, false, "a file that was not taken").await;

    store.put(&grant.output_key, 4096);
    ctl.finish_compose(id, 1, result(4096)).await.unwrap();
    assert_eq!(status_of(&db.pool, id).await, RecordingStatus::Processing);
    assert_wake_received(&wakes.hash, true, "a file that was taken").await;
    // Only the hash worker has something to do.
    assert_wake_received(&wakes.reconcile, false, "the comparing pass").await;

    db.finish().await;
}

#[tokio::test]
async fn a_compose_result_that_does_not_match_the_stored_file_is_refused() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let (ctl, store) = control_with_store(&db.pool);
    let id = waiting_compose(&db.pool, &fix, 1).await;
    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    let key = grant.output_key.clone();

    let unchanged = |label: &'static str| {
        let pool = db.pool.clone();
        async move {
            assert_eq!(
                status_of(&pool, id).await,
                RecordingStatus::Composing,
                "{label}"
            );
            let job = job_of(&pool, id, "compose").await.unwrap();
            assert_eq!((job.status.as_str(), job.fence), ("running", 1), "{label}");
        }
    };

    // No object under the key of this run.
    assert!(matches!(
        ctl.finish_compose(id, 1, result(4096)).await,
        Err(ControlError::Unavailable(_))
    ));
    unchanged("no object").await;

    // An object of another size.
    store.put(&key, 4097);
    assert!(matches!(
        ctl.finish_compose(id, 1, result(4096)).await,
        Err(ControlError::Unavailable(_))
    ));
    unchanged("another size").await;

    // An empty file, and one above the limit: refused before the store is asked.
    let asked = store.calls().len();
    assert!(matches!(
        ctl.finish_compose(id, 1, result(0)).await,
        Err(ControlError::Unavailable(_))
    ));
    store.put(&key, MAX_COMPOSED_BYTES + 1);
    assert_eq!(
        ctl.finish_compose(id, 1, result(MAX_COMPOSED_BYTES + 1))
            .await,
        Err(ControlError::Limit(LimitKind::ObjectTooLarge))
    );
    assert_eq!(store.calls().len(), asked);
    unchanged("an empty and a too large file").await;

    // A store that does not answer.
    store.fail(&key, RecordingStoreError::Unavailable("down".to_owned()));
    assert!(matches!(
        ctl.finish_compose(id, 1, result(4096)).await,
        Err(ControlError::Unavailable(_))
    ));
    unchanged("store down").await;

    // A control that was given no store can not take a file.
    store.put(&key, 4096);
    assert!(matches!(
        control(&db.pool).finish_compose(id, 1, result(4096)).await,
        Err(ControlError::Unavailable(_))
    ));
    unchanged("no store").await;

    // A worker with an old fence is told so, whatever the store holds for its key.
    assert_eq!(
        ctl.finish_compose(id, 0, result(4096)).await,
        Err(ControlError::Lost)
    );
    // The largest file that is allowed goes through.
    store.put(&key, MAX_COMPOSED_BYTES);
    ctl.finish_compose(id, 1, result(MAX_COMPOSED_BYTES))
        .await
        .unwrap();
    assert_eq!(status_of(&db.pool, id).await, RecordingStatus::Processing);

    db.finish().await;
}

/// The wait in seconds after the `run`th failed run with `code`, and whether the failure is
/// remembered as the first one.
async fn fail_run(
    pool: &PgPool,
    ctl: &RecorderControl,
    id: Uuid,
    run: i32,
    code: ComposeFailure,
) -> (f64, bool) {
    // Runs of this code alone came before: full tries for a code that says the file is no
    // good, claims that were no full try for every other code.
    let is_full_try = matches!(
        code,
        ComposeFailure::OutputRejected
            | ComposeFailure::OutputTooLarge
            | ComposeFailure::LogObjectCorrupt
            | ComposeFailure::Internal
    );
    sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET next_at = now(), attempts = $2 - 1, \
             full_tries = CASE WHEN $3 THEN $2 - 1 ELSE 0 END, first_failed_at = NULL \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(id)
    .bind(run)
    .bind(is_full_try)
    .execute(pool)
    .await
    .unwrap();
    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    assert_eq!(grant.recording_id, id);
    ctl.fail_compose(id, grant.lease.fence, code).await.unwrap();
    let job = job_of(pool, id, "compose").await.unwrap();
    assert_eq!(
        (job.status.as_str(), job.attempts, job.last_error.as_deref()),
        ("queued", run, Some(code.as_str())),
        "{code:?} run {run}"
    );
    assert!(!job.has_owner && !job.has_lease);
    (compose_wait_seconds(pool, id).await, job.has_first_failed)
}

fn assert_wait(actual: f64, expected_seconds: f64, label: &str) {
    assert!(
        (actual - expected_seconds).abs() < 10.0,
        "{label}: waits {actual} s, expected {expected_seconds} s"
    );
}

#[tokio::test]
async fn a_failed_compose_run_waits_longer_each_time() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_compose(&db.pool, &fix, 1).await;

    // The file would come out the same again: three more runs, then twice a day.
    for code in [
        ComposeFailure::OutputRejected,
        ComposeFailure::OutputTooLarge,
        ComposeFailure::LogObjectCorrupt,
        ComposeFailure::Internal,
    ] {
        for (run, wait) in [
            (1, MINUTE),
            (2, 5.0 * MINUTE),
            (3, 15.0 * MINUTE),
            (4, 12.0 * HOUR),
            (9, 12.0 * HOUR),
        ] {
            let (waits, is_delayed) = fail_run(&db.pool, &ctl, id, run, code).await;
            assert_wait(waits, wait, &format!("{code:?} run {run}"));
            assert!(is_delayed, "{code:?} run {run}");
        }
    }
    // Something the run needs is not there: it is asked for every hour.
    for code in [
        ComposeFailure::LogObjectMissing,
        ComposeFailure::StoreUnavailable,
        ComposeFailure::OutOfDisk,
    ] {
        for (run, wait) in [
            (1, MINUTE),
            (2, 5.0 * MINUTE),
            (3, 15.0 * MINUTE),
            (4, HOUR),
            (5, HOUR),
            (40, HOUR),
        ] {
            let (waits, is_delayed) = fail_run(&db.pool, &ctl, id, run, code).await;
            assert_wait(waits, wait, &format!("{code:?} run {run}"));
            // A store that is down, or a full disk, says nothing about this recording.
            assert_eq!(
                is_delayed,
                code == ComposeFailure::LogObjectMissing,
                "{code:?} run {run}"
            );
        }
    }
    assert_eq!(status_of(&db.pool, id).await, RecordingStatus::Composing);

    // The first failure is remembered once.
    fail_run(&db.pool, &ctl, id, 1, ComposeFailure::Internal).await;
    let first_failed = "SELECT (extract(epoch FROM first_failed_at) * 1000000)::bigint \
                        FROM meeting_recording_jobs WHERE recording_id = $1 AND kind = 'compose'";
    let first: i64 = scalar(&db.pool, first_failed, id).await;
    make_compose_due(&db.pool, id, 1).await;
    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    ctl.fail_compose(id, grant.lease.fence, ComposeFailure::OutputRejected)
        .await
        .unwrap();
    assert_eq!(scalar::<i64>(&db.pool, first_failed, id).await, first);

    db.finish().await;
}

async fn assert_compose_given_up(pool: &PgPool, id: Uuid, code: &str) {
    assert_eq!(
        recording_status_and_reason(pool, id).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::ProcessingFailed)
        ),
        "{code}"
    );
    let job = job_of(pool, id, "compose").await.unwrap();
    assert_eq!(
        (job.status.as_str(), job.last_error.as_deref()),
        ("failed", Some(code))
    );
    assert!(!job.has_owner && !job.has_lease);
    assert_log_settled(pool, id, 1, code).await;
}

#[tokio::test]
async fn a_compose_that_can_never_work_fails_the_recording_at_once() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);

    for code in [
        ComposeFailure::LogKeyMissing,
        ComposeFailure::DeadlinePassed,
    ] {
        let id = waiting_compose(&db.pool, &fix, 2).await;
        let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
        assert_eq!(grant.recording_id, id);
        ctl.fail_compose(id, 1, code).await.unwrap();
        assert_compose_given_up(&db.pool, id, code.as_str()).await;
        assert_eq!(ctl.renew_compose(id, 1, 0).await, Err(ControlError::Lost));
        assert!(ctl.claim_compose("composer-a").await.unwrap().is_none());
    }

    db.finish().await;
}

#[tokio::test]
async fn nothing_is_tried_again_after_the_deadline() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let past_deadline = "UPDATE meeting_recording_jobs \
                         SET deadline_at = clock_timestamp() - interval '1 second' \
                         WHERE recording_id = $1 AND kind = 'compose'";

    // A run fails after the deadline: there is no next run.
    let id = waiting_compose(&db.pool, &fix, 1).await;
    ctl.claim_compose("composer-a").await.unwrap().unwrap();
    exec(&db.pool, past_deadline, id).await;
    ctl.fail_compose(id, 1, ComposeFailure::StoreUnavailable)
        .await
        .unwrap();
    assert_compose_given_up(&db.pool, id, "deadline_passed").await;

    // A job that waits is not claimed after its deadline, and neither is a run that was lost.
    let waiting = waiting_compose(&db.pool, &fix, 1).await;
    exec(&db.pool, past_deadline, waiting).await;
    assert!(ctl.claim_compose("composer-a").await.unwrap().is_none());
    let lost = waiting_compose(&db.pool, &fix, 1).await;
    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    assert_eq!(grant.recording_id, lost);
    expire_lease(&db.pool, lost, "compose").await;
    exec(&db.pool, past_deadline, lost).await;
    assert!(ctl.claim_compose("composer-b").await.unwrap().is_none());
    assert_eq!(
        status_of(&db.pool, waiting).await,
        RecordingStatus::Composing
    );
    assert_eq!(status_of(&db.pool, lost).await, RecordingStatus::Composing);

    db.finish().await;
}

#[tokio::test]
async fn a_compose_whose_log_key_is_gone_fails_the_recording() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);

    let id = waiting_compose(&db.pool, &fix, 1).await;
    let healthy = waiting_compose(&db.pool, &fix, 1).await;
    exec(
        &db.pool,
        "DELETE FROM meeting_recording_log_keys WHERE recording_id = $1",
        id,
    )
    .await;
    assert!(matches!(
        ctl.claim_compose("composer-a").await,
        Err(ControlError::KeyMissing)
    ));
    assert_compose_given_up(&db.pool, id, "log_key_missing").await;
    // The next claim goes on with the next job.
    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    assert_eq!(grant.recording_id, healthy);
    ctl.fail_compose(healthy, 1, ComposeFailure::Internal)
        .await
        .unwrap();

    // A key row of another master key: this process can not open the log, another one may. The
    // recording keeps its log, and the job stands back for an hour.
    let foreign = {
        let id = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
        add_log_object(&db.pool, id, 1, 0).await;
        assert!(run_to_composing(&db.pool, id, RecordingEndReason::HostStopped, None).await);
        id
    };
    assert!(matches!(
        ctl.claim_compose("composer-a").await,
        Err(ControlError::KeyMissing)
    ));
    assert_eq!(
        status_of(&db.pool, foreign).await,
        RecordingStatus::Composing
    );
    let job = job_of(&db.pool, foreign, "compose").await.unwrap();
    assert_eq!(
        (job.status.as_str(), job.attempts, job.last_error.as_deref()),
        ("queued", 1, Some("log_key_missing"))
    );
    assert_wait(
        compose_wait_seconds(&db.pool, foreign).await,
        3600.0,
        "a foreign key",
    );
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_keys", foreign).await,
        1
    );
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", foreign).await,
        1
    );

    db.finish().await;
}

#[tokio::test]
async fn a_worker_in_a_second_process_gets_the_same_answers() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let id = waiting_compose(&db.pool, &fix, 1).await;

    // Two controls that share nothing but the database: own pools, own keyrings, own stores.
    let other_pool = second_pool(&db.pool).await;
    let (here, _) = control_with_store(&db.pool);
    let (there, store_there) = control_with_store(&other_pool);

    let grant = there
        .claim_compose("composer-there")
        .await
        .unwrap()
        .unwrap();
    assert_eq!((grant.recording_id, grant.lease.fence), (id, 1));
    assert!(here.claim_compose("composer-here").await.unwrap().is_none());
    // The fence is all a call needs: either process may make it.
    assert_eq!(here.renew_compose(id, 1, 500).await.unwrap().fence, 1);
    assert_eq!(there.renew_compose(id, 1, 900).await.unwrap().fence, 1);

    store_there.put(&grant.output_key, 2048);
    there.finish_compose(id, 1, result(2048)).await.unwrap();
    assert_eq!(status_of(&db.pool, id).await, RecordingStatus::Processing);
    assert_eq!(
        here.renew_compose(id, 1, 950).await,
        Err(ControlError::Lost)
    );
    // The job is done under that fence, so the repeated end is accepted from either process.
    here.finish_compose(id, 1, result(2048)).await.unwrap();

    // The same for a capture: claimed there, renewed and ended here.
    let capture = crate::recordings_control_support::waiting_recording(&db.pool, &fix).await;
    let grant = there
        .claim_capture("recorder-there")
        .await
        .unwrap()
        .unwrap();
    assert_eq!((grant.recording_id, grant.lease.fence), (capture, 1));
    here.renew_capture(capture, 1, true).await.unwrap();
    here.record_log_object(capture, 1, crate::recordings_control_support::meta(0), 0)
        .await
        .unwrap();
    here.finish_capture(
        capture,
        1,
        achilles_meetings::CaptureEnd { duration_ms: 1000 },
    )
    .await
    .unwrap();
    assert_eq!(
        there.renew_capture(capture, 1, false).await,
        Err(ControlError::Lost)
    );
    assert_eq!(
        status_of(&db.pool, capture).await,
        RecordingStatus::Composing
    );

    other_pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn a_compose_worker_hears_lost_once_its_recording_is_deleted() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let (ctl, store) = control_with_store(&db.pool);
    let id = waiting_compose(&db.pool, &fix, 1).await;
    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    store.put(&grant.output_key, 4096);

    exec(&db.pool, "DELETE FROM meeting_recordings WHERE id = $1", id).await;

    assert_eq!(ctl.renew_compose(id, 1, 10).await, Err(ControlError::Lost));
    assert_eq!(
        ctl.finish_compose(id, 1, result(4096)).await,
        Err(ControlError::Lost)
    );
    assert_eq!(
        ctl.fail_compose(id, 1, ComposeFailure::Internal).await,
        Err(ControlError::Lost)
    );
    assert_eq!(
        ctl.fail_compose(id, 1, ComposeFailure::LogKeyMissing).await,
        Err(ControlError::Lost)
    );
    assert!(ctl.claim_compose("composer-a").await.unwrap().is_none());

    db.finish().await;
}
