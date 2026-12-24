//! PostgreSQL tests for the tries of a compose job: which runs count as a full try, and what a
//! run that is not one waits for.

use achilles_meetings::{ComposeFailure, RecorderControl};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::job_of;
use crate::recordings_control_support::{
    compose_wait_seconds, control, expire_lease, make_compose_due, scalar, waiting_compose,
};
use crate::recordings_support::setup_live_meeting;

pub const MINUTE: f64 = 60.0;
pub const HOUR: f64 = 3600.0;

/// The claims and the full tries of a compose job.
pub async fn tries_of(pool: &PgPool, recording_id: Uuid) -> (i32, i32) {
    let attempts = "SELECT attempts FROM meeting_recording_jobs \
                    WHERE recording_id = $1 AND kind = 'compose'";
    let full_tries = "SELECT full_tries FROM meeting_recording_jobs \
                      WHERE recording_id = $1 AND kind = 'compose'";
    (
        scalar(pool, attempts, recording_id).await,
        scalar(pool, full_tries, recording_id).await,
    )
}

/// Lets the job run once more and fail with `code`. Returns the wait in seconds.
pub async fn fail_next_run(
    pool: &PgPool,
    ctl: &RecorderControl,
    id: Uuid,
    code: ComposeFailure,
) -> f64 {
    make_compose_due(pool, id, 1).await;
    let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
    assert_eq!(grant.recording_id, id);
    ctl.fail_compose(id, grant.lease.fence, code).await.unwrap();
    let job = job_of(pool, id, "compose").await.unwrap();
    assert_eq!(
        (job.status.as_str(), job.last_error.as_deref()),
        ("queued", Some(code.as_str()))
    );
    compose_wait_seconds(pool, id).await
}

pub fn assert_wait(actual: f64, expected_seconds: f64, label: &str) {
    assert!(
        (actual - expected_seconds).abs() < 10.0,
        "{label}: waits {actual} s, expected {expected_seconds} s"
    );
}

#[tokio::test]
async fn a_run_that_could_not_do_its_work_is_not_a_full_try() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_compose(&db.pool, &fix, 1).await;

    // Three runs find the store down. They wait by their own count.
    for (run, wait) in [(1, MINUTE), (2, 5.0 * MINUTE), (3, 15.0 * MINUTE)] {
        let waits = fail_next_run(&db.pool, &ctl, id, ComposeFailure::StoreUnavailable).await;
        assert_wait(waits, wait, &format!("store down, run {run}"));
    }
    assert_eq!(tries_of(&db.pool, id).await, (3, 0));

    // The first run that goes all the way is the first full try, and so on to the third.
    for (code, full_tries, wait) in [
        (ComposeFailure::Internal, 1, MINUTE),
        (ComposeFailure::OutputRejected, 2, 5.0 * MINUTE),
        (ComposeFailure::LogObjectCorrupt, 3, 15.0 * MINUTE),
        (ComposeFailure::OutputTooLarge, 4, 12.0 * HOUR),
        (ComposeFailure::Internal, 5, 12.0 * HOUR),
    ] {
        let waits = fail_next_run(&db.pool, &ctl, id, code).await;
        assert_wait(waits, wait, &format!("{code:?}, full try {full_tries}"));
        assert_eq!(tries_of(&db.pool, id).await, (3 + full_tries, full_tries));
    }

    // The full tries do not count for a run that could not do its work: the store is down for
    // the fourth time, and from then on such a run waits an hour.
    for code in [
        ComposeFailure::StoreUnavailable,
        ComposeFailure::OutOfDisk,
        ComposeFailure::LogObjectMissing,
    ] {
        let waits = fail_next_run(&db.pool, &ctl, id, code).await;
        assert_wait(waits, HOUR, &format!("{code:?} after the full tries"));
    }
    assert_eq!(tries_of(&db.pool, id).await, (11, 5));

    db.finish().await;
}

#[tokio::test]
async fn the_full_tries_do_not_make_a_missing_store_wait_longer() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_compose(&db.pool, &fix, 1).await;

    for _ in 0..3 {
        fail_next_run(&db.pool, &ctl, id, ComposeFailure::Internal).await;
    }
    assert_eq!(tries_of(&db.pool, id).await, (3, 3));
    for (code, wait) in [
        (ComposeFailure::LogObjectMissing, MINUTE),
        (ComposeFailure::StoreUnavailable, 5.0 * MINUTE),
        (ComposeFailure::OutOfDisk, 15.0 * MINUTE),
        (ComposeFailure::StoreUnavailable, HOUR),
    ] {
        let waits = fail_next_run(&db.pool, &ctl, id, code).await;
        assert_wait(waits, wait, &format!("{code:?} after three full tries"));
    }
    assert_eq!(tries_of(&db.pool, id).await, (7, 3));

    db.finish().await;
}

#[tokio::test]
async fn a_claim_whose_worker_died_is_not_a_full_try() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ctl = control(&db.pool);
    let id = waiting_compose(&db.pool, &fix, 1).await;

    // Three workers take the job and die.
    for fence in 1..=3 {
        let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
        assert_eq!((grant.recording_id, grant.lease.fence), (id, fence));
        expire_lease(&db.pool, id, "compose").await;
    }
    // The fourth one goes all the way: its file is the first one that is rejected.
    let grant = ctl.claim_compose("composer-b").await.unwrap().unwrap();
    ctl.fail_compose(id, grant.lease.fence, ComposeFailure::OutputRejected)
        .await
        .unwrap();
    assert_wait(
        compose_wait_seconds(&db.pool, id).await,
        MINUTE,
        "the first full try",
    );
    assert_eq!(tries_of(&db.pool, id).await, (4, 1));

    // A run that could not do its work counts from the claims that were no full try, the
    // three lost ones included: this is the fourth.
    let waits = fail_next_run(&db.pool, &ctl, id, ComposeFailure::StoreUnavailable).await;
    assert_wait(waits, HOUR, "the store is down after three lost runs");
    assert_eq!(tries_of(&db.pool, id).await, (5, 1));

    db.finish().await;
}
