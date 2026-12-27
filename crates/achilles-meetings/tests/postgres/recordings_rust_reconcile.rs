//! PostgreSQL tests of the comparing pass for `rust` recordings: which of them it stops, ends or
//! gives up on, what that leaves in the job rows, and that it never asks the Egress plane.

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_auth::OrgRole;
use achilles_meetings::recordings_for_test::{
    ReconcileMemory, ReconcileTimings, reconcile_once_with_memory,
    run_recording_reconcile_with_timings,
};
use achilles_meetings::{
    EgressJob, EgressPlane, EgressStatus, ReconcileReport, RecordingEndReason,
    RecordingReconcileDeps, RecordingStatus, RecordingWakes, reconcile_once,
};
use sqlx::{AssertSqlSafe, PgPool};
use tokio::sync::watch;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{
    add_log_object, assert_log_settled, composing_recording, job_of, purge_of, rows_of,
    rust_recording_in,
};
use crate::recordings_hash_support::wait_for_blocked_lock_on_current_db;
use crate::recordings_support::{
    EgressCall, FakeEgressPlane, create_recording_in_status, default_recording_config,
    make_reconcile_deps, make_recording_service, recording_status_and_reason, setup_live_meeting,
};
use crate::support::caller;

/// A sighting is confirmed by the next pass when it is this old.
const CONFIRM: Duration = Duration::from_secs(5);

struct Stage {
    pool: PgPool,
    fake: Arc<FakeEgressPlane>,
    deps: RecordingReconcileDeps,
    memory: ReconcileMemory,
}

impl Stage {
    fn new(pool: &PgPool, sweeps: bool) -> Self {
        let fake = FakeEgressPlane::new();
        let deps = make_reconcile_deps(pool.clone(), &fake, sweeps, RecordingWakes::new(None));
        Self {
            pool: pool.clone(),
            fake,
            deps,
            memory: ReconcileMemory::default(),
        }
    }

    /// One pass of the loop. The plane must not hear of it.
    async fn pass(&mut self) -> ReconcileReport {
        let report = reconcile_once_with_memory(&self.deps, &mut self.memory)
            .await
            .unwrap();
        assert_eq!(self.fake.take_calls(), vec![], "calls to the Egress plane");
        assert_eq!(report.active_errors, 0);
        report
    }

    /// The next pass, at the usual distance from the one before it.
    async fn later_pass(&mut self) -> ReconcileReport {
        self.memory.backdate(Duration::from_secs(10));
        self.pass().await
    }

    async fn state(&self, recording_id: Uuid) -> (RecordingStatus, Option<RecordingEndReason>) {
        recording_status_and_reason(&self.pool, recording_id).await
    }

    /// Status, fence and `last_error` of a job.
    async fn job(&self, recording_id: Uuid, kind: &str) -> Option<(String, i64, Option<String>)> {
        job_of(&self.pool, recording_id, kind)
            .await
            .map(|job| (job.status, job.fence, job.last_error))
    }

    /// The recording failed: nothing of its log is left and the purge is asked for once.
    async fn assert_failed(&self, recording_id: Uuid, reason: RecordingEndReason, label: &str) {
        assert_eq!(
            self.state(recording_id).await,
            (RecordingStatus::Failed, Some(reason)),
            "{label}"
        );
        assert_log_settled(&self.pool, recording_id, 1, label).await;
    }

    /// The capture ended with a log: a compose job waits with its deadline, and the key and the
    /// log are still there.
    async fn assert_composing(&self, recording_id: Uuid, reason: RecordingEndReason, label: &str) {
        assert_eq!(
            self.state(recording_id).await,
            (RecordingStatus::Composing, Some(reason)),
            "{label}"
        );
        let compose = job_of(&self.pool, recording_id, "compose").await.unwrap();
        assert_eq!(
            (compose.status.as_str(), compose.fence, compose.last_error),
            ("queued", 0, None),
            "{label}"
        );
        assert_eq!(compose.deadline_is_end_plus_72h, Some(true), "{label}");
        for table in [
            "meeting_recording_log_keys",
            "meeting_recording_log_objects",
        ] {
            assert_eq!(
                rows_of(&self.pool, table, recording_id).await,
                1,
                "{label}: {table}"
            );
        }
        assert_eq!(purge_of(&self.pool, recording_id).await, None, "{label}");
    }
}

fn job_row(
    status: &str,
    fence: i64,
    last_error: Option<&str>,
) -> Option<(String, i64, Option<String>)> {
    Some((status.to_owned(), fence, last_error.map(str::to_owned)))
}

/// Runs an update of one recording (`$1`), as time or a worker would.
async fn set(pool: &PgPool, table: &str, change: &str, recording_id: Uuid) {
    let (table, id) = match table {
        "recording" => ("meeting_recordings", "id = $1"),
        "capture" => (
            "meeting_recording_jobs",
            "recording_id = $1 AND kind = 'capture'",
        ),
        "compose" => (
            "meeting_recording_jobs",
            "recording_id = $1 AND kind = 'compose'",
        ),
        other => panic!("unknown table {other}"),
    };
    let done = sqlx::query(AssertSqlSafe(format!(
        "UPDATE {table} SET {change} WHERE {id}"
    )))
    .bind(recording_id)
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(done.rows_affected(), 1);
}

/// A worker claims a job, as its claim call will. The lease ends `lease_seconds` from now.
async fn claim(pool: &PgPool, kind: &str, recording_id: Uuid, lease_seconds: i64) {
    set(
        pool,
        kind,
        &format!(
            "status = 'running', fence = fence + 1, attempts = attempts + 1, owner = 'worker', \
             lease_until = now() + interval '{lease_seconds} seconds'"
        ),
        recording_id,
    )
    .await;
}

async fn started_ago(pool: &PgPool, recording_id: Uuid, seconds: i64) {
    let change = format!("started_at = now() - interval '{seconds} seconds'");
    set(pool, "recording", &change, recording_id).await;
}

async fn stop_requested_ago(pool: &PgPool, recording_id: Uuid, minutes: i64) {
    let change = format!("stop_requested_at = now() - interval '{minutes} minutes'");
    set(pool, "recording", &change, recording_id).await;
}

/// The next recording needs the one active place.
async fn delete(pool: &PgPool, recording_id: Uuid) {
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(recording_id)
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_rust_recording_stops_when_its_meeting_ends_or_it_runs_too_long() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let mut stage = Stage::new(&db.pool, false);

    let long = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    claim(&db.pool, "capture", long, 15).await;
    started_ago(&db.pool, long, 4 * 3600 + 4 * 60).await;
    assert_eq!(stage.pass().await.active_updated, 0);
    assert_eq!(stage.state(long).await, (RecordingStatus::Recording, None));
    started_ago(&db.pool, long, 4 * 3600 + 6 * 60).await;
    let report = stage.pass().await;
    assert_eq!((report.active_checked, report.active_updated), (1, 1));
    assert_eq!(
        stage.state(long).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MaxDuration)
        )
    );
    // The worker keeps its claim: it learns of the stop from its next call and ends the capture.
    assert_eq!(
        stage.job(long, "capture").await,
        job_row("running", 1, None)
    );
    assert_eq!(stage.job(long, "compose").await, None);
    delete(&db.pool, long).await;

    for status in [RecordingStatus::Starting, RecordingStatus::Recording] {
        let fix = setup_live_meeting(&db.pool, false).await;
        let rec = rust_recording_in(&db.pool, &fix, status).await;
        claim(&db.pool, "capture", rec, 15).await;
        sqlx::query(
            "UPDATE meetings SET status = 'ended', ended_at = now(), end_reason = 'host_ended' \
             WHERE id = $1",
        )
        .bind(fix.meeting_id)
        .execute(&db.pool)
        .await
        .unwrap();
        assert_eq!(stage.pass().await.active_updated, 1);
        assert_eq!(
            stage.state(rec).await,
            (
                RecordingStatus::Stopping,
                Some(RecordingEndReason::MeetingEnded)
            ),
            "{status:?}"
        );
        assert_eq!(stage.job(rec, "capture").await, job_row("running", 1, None));
        assert_eq!(stage.pass().await.active_updated, 0);
        delete(&db.pool, rec).await;
    }

    db.finish().await;
}

#[tokio::test]
async fn a_rust_start_that_gets_no_recorder_into_the_room_fails() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let mut stage = Stage::new(&db.pool, false);

    // Nobody claims the capture job.
    let unclaimed = rust_recording_in(&db.pool, &fix, RecordingStatus::Starting).await;
    started_ago(&db.pool, unclaimed, 50).await;
    assert_eq!(stage.pass().await.active_updated, 0);
    assert_eq!(
        stage.job(unclaimed, "capture").await,
        job_row("queued", 0, None)
    );
    started_ago(&db.pool, unclaimed, 61).await;
    assert_eq!(stage.pass().await.active_updated, 1);
    stage
        .assert_failed(unclaimed, RecordingEndReason::StartTimeout, "unclaimed")
        .await;
    assert_eq!(
        stage.job(unclaimed, "capture").await,
        job_row("failed", 1, None)
    );
    assert_eq!(stage.job(unclaimed, "compose").await, None);

    // A worker claimed it, renews, and never joins.
    let claimed = rust_recording_in(&db.pool, &fix, RecordingStatus::Starting).await;
    claim(&db.pool, "capture", claimed, 15).await;
    started_ago(&db.pool, claimed, 80).await;
    assert_eq!(stage.pass().await.active_updated, 0);
    assert_eq!(
        stage.job(claimed, "capture").await,
        job_row("running", 1, None)
    );
    started_ago(&db.pool, claimed, 91).await;
    assert_eq!(stage.pass().await.active_updated, 1);
    stage
        .assert_failed(claimed, RecordingEndReason::StartTimeout, "claimed")
        .await;
    assert_eq!(
        stage.job(claimed, "capture").await,
        job_row("failed", 2, None),
        "the worker's fence is no longer the newest"
    );
    assert_eq!(stage.job(claimed, "compose").await, None);

    // It stored a log object all the same: what was captured is kept.
    let with_log = rust_recording_in(&db.pool, &fix, RecordingStatus::Starting).await;
    claim(&db.pool, "capture", with_log, 15).await;
    add_log_object(&db.pool, with_log, 1, 0).await;
    started_ago(&db.pool, with_log, 91).await;
    assert_eq!(stage.pass().await.active_updated, 1);
    stage
        .assert_composing(with_log, RecordingEndReason::StartTimeout, "with a log")
        .await;
    assert_eq!(
        stage.job(with_log, "capture").await,
        job_row("done", 2, None)
    );

    // The host stopped it before anybody claimed it: no wait of 15 minutes, and the reason stays.
    let stopped = rust_recording_in(&db.pool, &fix, RecordingStatus::Stopping).await;
    started_ago(&db.pool, stopped, 61).await;
    assert_eq!(stage.pass().await.active_updated, 1);
    stage
        .assert_failed(stopped, RecordingEndReason::HostStopped, "stopped")
        .await;

    db.finish().await;
}

#[tokio::test]
async fn a_lost_capture_ends_at_the_second_pass_that_sees_it() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let mut stage = Stage::new(&db.pool, false);

    for (status, has_log) in [
        (RecordingStatus::Recording, true),
        (RecordingStatus::Recording, false),
        (RecordingStatus::Stopping, true),
    ] {
        let label = format!("{status:?}, log: {has_log}");
        let rec = rust_recording_in(&db.pool, &fix, status).await;
        claim(&db.pool, "capture", rec, -30).await;
        if has_log {
            add_log_object(&db.pool, rec, 1, 0).await;
        }
        let before = stage.state(rec).await;

        // Inside the grace of 45 seconds nothing is remembered either.
        stage.pass().await;
        stage.later_pass().await;
        assert_eq!(stage.state(rec).await, before, "{label}");

        set(
            &db.pool,
            "capture",
            "lease_until = now() - interval '46 seconds'",
            rec,
        )
        .await;
        // The first sighting, one right behind it, and passes that know nothing of each other.
        stage.pass().await;
        stage.pass().await;
        for _ in 0..3 {
            reconcile_once(&stage.deps).await.unwrap();
        }
        assert_eq!(stage.state(rec).await, before, "{label}");
        assert_eq!(
            stage.job(rec, "capture").await,
            job_row("running", 1, None),
            "{label}"
        );

        stage.memory.backdate(CONFIRM);
        assert_eq!(stage.pass().await.active_updated, 1, "{label}");
        if has_log {
            let reason = if status == RecordingStatus::Stopping {
                RecordingEndReason::HostStopped
            } else {
                RecordingEndReason::EgressInterrupted
            };
            stage.assert_composing(rec, reason, &label).await;
            assert_eq!(
                stage.job(rec, "capture").await,
                job_row("done", 2, None),
                "{label}"
            );
        } else {
            stage
                .assert_failed(rec, RecordingEndReason::EgressLost, &label)
                .await;
            assert_eq!(
                stage.job(rec, "capture").await,
                job_row("failed", 2, None),
                "{label}"
            );
            assert_eq!(stage.job(rec, "compose").await, None, "{label}");
        }
    }

    db.finish().await;
}

#[tokio::test]
async fn only_two_passes_in_a_row_on_the_same_claim_end_a_capture() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let mut stage = Stage::new(&db.pool, false);
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    let recording = (RecordingStatus::Recording, None);
    claim(&db.pool, "capture", rec, -50).await;

    // Another worker took over between the passes and was lost as well.
    stage.pass().await;
    claim(&db.pool, "capture", rec, -50).await;
    stage.later_pass().await;
    assert_eq!(stage.state(rec).await, recording);
    assert_eq!(stage.job(rec, "capture").await, job_row("running", 2, None));

    // The worker renewed, then its lease lapsed again.
    let renew = "lease_until = now() + interval '15 seconds'";
    set(&db.pool, "capture", renew, rec).await;
    stage.later_pass().await;
    let lapse = "lease_until = now() - interval '50 seconds'";
    set(&db.pool, "capture", lapse, rec).await;
    stage.later_pass().await;
    assert_eq!(stage.state(rec).await, recording);

    // A pass that was skipped, because another server ran one, breaks the row.
    let mut other_server = db.pool.begin().await.unwrap();
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('meeting_recordings_reconcile', 0))",
    )
    .execute(&mut *other_server)
    .await
    .unwrap();
    assert!(stage.later_pass().await.skipped);
    other_server.commit().await.unwrap();
    stage.later_pass().await;
    assert_eq!(stage.state(rec).await, recording);

    // Two in a row on the same claim.
    assert_eq!(stage.later_pass().await.active_updated, 1);
    stage
        .assert_failed(rec, RecordingEndReason::EgressLost, "lost")
        .await;
    assert_eq!(stage.job(rec, "capture").await, job_row("failed", 3, None));

    db.finish().await;
}

#[tokio::test]
async fn a_renewal_that_arrives_while_the_pass_decides_keeps_the_capture() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let mut stage = Stage::new(&db.pool, false);
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    claim(&db.pool, "capture", rec, -50).await;
    stage.pass().await;
    stage.memory.backdate(CONFIRM);

    // The worker's renewal holds the job row when the pass that would end the capture comes.
    let mut renewal = db.pool.begin().await.unwrap();
    sqlx::query(
        "UPDATE meeting_recording_jobs SET lease_until = now() + interval '15 seconds' \
         WHERE recording_id = $1 AND kind = 'capture' AND fence = 1 AND status = 'running'",
    )
    .bind(rec)
    .execute(&mut *renewal)
    .await
    .unwrap();
    let commit = async {
        wait_for_blocked_lock_on_current_db(&db.pool, false).await;
        renewal.commit().await.unwrap();
    };
    let (report, ()) = tokio::join!(stage.pass(), commit);

    assert_eq!(report.active_updated, 0);
    assert_eq!(stage.state(rec).await, (RecordingStatus::Recording, None));
    assert_eq!(stage.job(rec, "capture").await, job_row("running", 1, None));

    db.finish().await;
}

#[tokio::test]
async fn a_stop_that_never_finishes_ends_after_fifteen_minutes() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let mut stage = Stage::new(&db.pool, false);

    for has_log in [true, false] {
        let label = format!("log: {has_log}");
        let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Stopping).await;
        // The worker still renews.
        claim(&db.pool, "capture", rec, 15).await;
        if has_log {
            add_log_object(&db.pool, rec, 1, 0).await;
        }
        stop_requested_ago(&db.pool, rec, 14).await;
        assert_eq!(stage.pass().await.active_updated, 0, "{label}");
        assert_eq!(
            stage.job(rec, "capture").await,
            job_row("running", 1, None),
            "{label}"
        );

        stop_requested_ago(&db.pool, rec, 16).await;
        assert_eq!(stage.pass().await.active_updated, 1, "{label}");
        if has_log {
            stage
                .assert_composing(rec, RecordingEndReason::HostStopped, &label)
                .await;
            assert_eq!(stage.job(rec, "capture").await, job_row("done", 2, None));
        } else {
            stage
                .assert_failed(rec, RecordingEndReason::EgressLost, &label)
                .await;
            assert_eq!(stage.job(rec, "capture").await, job_row("failed", 2, None));
            assert_eq!(stage.job(rec, "compose").await, None);
        }
    }

    db.finish().await;
}

#[tokio::test]
async fn a_composing_recording_fails_at_its_deadline() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let mut stage = Stage::new(&db.pool, false);

    for is_running in [true, false] {
        let label = format!("running: {is_running}");
        let rec = composing_recording(&db.pool, &fix).await;
        let fence = i64::from(is_running);
        let open = if is_running { "running" } else { "queued" };
        if is_running {
            claim(&db.pool, "compose", rec, 120).await;
        }

        let soon = "deadline_at = now() + interval '1 minute'";
        set(&db.pool, "compose", soon, rec).await;
        let report = stage.pass().await;
        assert_eq!((report.active_checked, report.active_updated), (0, 0));
        assert_eq!(
            stage.job(rec, "compose").await,
            job_row(open, fence, None),
            "{label}"
        );

        set(&db.pool, "compose", "deadline_at = now()", rec).await;
        let report = stage.pass().await;
        assert_eq!((report.active_checked, report.active_updated), (1, 1));
        stage
            .assert_failed(rec, RecordingEndReason::ProcessingFailed, &label)
            .await;
        assert_eq!(
            stage.job(rec, "compose").await,
            job_row("failed", fence + 1, Some("deadline_passed")),
            "{label}"
        );
        assert_eq!(
            stage.job(rec, "capture").await,
            job_row("done", 0, None),
            "{label}"
        );
        // It is over: the next pass does not look at it again.
        assert_eq!(stage.pass().await.active_checked, 0, "{label}");
    }

    db.finish().await;
}

#[tokio::test]
async fn a_capture_that_renews_is_left_alone_through_a_long_meeting() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let mut stage = Stage::new(&db.pool, false);
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    claim(&db.pool, "capture", rec, 15).await;

    for minute in 0..240 {
        started_ago(&db.pool, rec, minute * 60).await;
        // Now and then a renewal is late, by less than the grace.
        let lease = if minute % 7 == 0 { -20 } else { 15 };
        let change = format!("lease_until = now() + interval '{lease} seconds'");
        set(&db.pool, "capture", &change, rec).await;
        let report = stage.later_pass().await;
        assert_eq!((report.active_checked, report.active_updated), (1, 0));
    }
    assert_eq!(stage.state(rec).await, (RecordingStatus::Recording, None));
    assert_eq!(stage.job(rec, "capture").await, job_row("running", 1, None));
    assert_eq!(purge_of(&db.pool, rec).await, None);

    db.finish().await;
}

#[tokio::test]
async fn a_long_compose_run_is_left_alone_while_the_next_recording_runs() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let mut stage = Stage::new(&db.pool, true);
    let composing = composing_recording(&db.pool, &fix).await;
    claim(&db.pool, "compose", composing, 120).await;
    let composing_key: String =
        sqlx::query_scalar("SELECT storage_key FROM meeting_recordings WHERE id = $1")
            .bind(composing)
            .fetch_one(&db.pool)
            .await
            .unwrap();

    // The same meeting is recorded again.
    let service = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&stage.fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        RecordingWakes::new(None),
    );
    let next = service.start(&host, fix.meeting_id).await.unwrap().id;
    let next_job = EgressJob {
        egress_id: "EG_fake_1".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    };
    let _ = stage.fake.take_calls();

    // Two hours, five minutes at a time.
    for step in 0..24 {
        for (table, change) in [
            (
                "recording",
                "started_at = started_at - interval '5 minutes', \
                 ended_at = ended_at - interval '5 minutes'",
            ),
            (
                "compose",
                "deadline_at = deadline_at - interval '5 minutes', \
                 lease_until = now() + interval '120 seconds', progress_ms = COALESCE(progress_ms, 0) + 1",
            ),
        ] {
            set(&db.pool, table, change, composing).await;
        }
        set(
            &db.pool,
            "recording",
            "started_at = started_at - interval '5 minutes'",
            next,
        )
        .await;
        stage.fake.push_list_room_answer(Ok(vec![next_job.clone()]));
        stage.fake.push_has_recorder_answer(Ok(true));
        // Even a job that names the composing recording is no stray.
        stage.fake.push_list_active_answer(Ok(vec![
            next_job.clone(),
            EgressJob {
                egress_id: "EG_other".to_owned(),
                room_name: fix.room_name.clone(),
                requested_key: Some(composing_key.clone()),
                status: EgressStatus::Active,
                file: None,
            },
        ]));
        let report = reconcile_once_with_memory(&stage.deps, &mut stage.memory)
            .await
            .unwrap();
        assert_eq!(
            report,
            ReconcileReport {
                active_checked: 1,
                stray_sweep_ran: true,
                ..Default::default()
            },
            "{step}"
        );
        // One look at the room, for the running recording.
        let room = fix.room_name.clone();
        assert_eq!(
            stage.fake.take_calls(),
            vec![
                EgressCall::ListRoom { room: room.clone() },
                EgressCall::HasRecorder { room },
                EgressCall::ListActive,
            ],
            "{step}"
        );
    }
    assert_eq!(
        stage.state(composing).await,
        (
            RecordingStatus::Composing,
            Some(RecordingEndReason::HostStopped)
        )
    );
    assert_eq!(
        stage.job(composing, "compose").await,
        job_row("running", 1, None)
    );
    assert_eq!(stage.state(next).await, (RecordingStatus::Recording, None));

    db.finish().await;
}

#[tokio::test]
async fn an_egress_recording_in_the_same_pass_is_compared_as_before() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let mut stage = Stage::new(&db.pool, false);
    let overdue = composing_recording(&db.pool, &fix).await;
    let passed = "deadline_at = now() - interval '1 second'";
    set(&db.pool, "compose", passed, overdue).await;
    let egress = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;
    // Older than any start of a `rust` recording may be. The rule of an `egress` row stops it.
    started_ago(&db.pool, egress, 100).await;
    set(&db.pool, "recording", "egress_id = 'EG_slow'", egress).await;
    stage.fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_slow".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Starting,
        file: None,
    }]));

    let report = reconcile_once_with_memory(&stage.deps, &mut stage.memory)
        .await
        .unwrap();
    assert_eq!(
        (
            report.active_checked,
            report.active_updated,
            report.active_errors
        ),
        (2, 2, 0)
    );
    let room = fix.room_name.clone();
    assert_eq!(
        stage.fake.take_calls(),
        vec![
            EgressCall::ListRoom { room: room.clone() },
            EgressCall::HasRecorder { room },
            EgressCall::Stop {
                egress_id: "EG_slow".to_owned()
            },
        ]
    );
    assert_eq!(
        stage.state(egress).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::StartTimeout)
        )
    );
    assert_eq!(stage.job(egress, "capture").await, None);
    assert_eq!(purge_of(&db.pool, egress).await, None);
    stage
        .assert_failed(overdue, RecordingEndReason::ProcessingFailed, "overdue")
        .await;

    db.finish().await;
}

#[tokio::test]
async fn the_loop_remembers_a_lost_capture_from_pass_to_pass() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let stage = Stage::new(&db.pool, false);
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    claim(&db.pool, "capture", rec, -50).await;
    add_log_object(&db.pool, rec, 1, 0).await;

    let (shutdown, watch_shutdown) = watch::channel(false);
    let timings = ReconcileTimings {
        poll_interval: Duration::from_millis(200),
        stray_sweep_interval: Duration::from_secs(60),
    };
    let began = Instant::now();
    let looping = tokio::spawn(run_recording_reconcile_with_timings(
        stage.deps.clone(),
        timings,
        watch_shutdown,
    ));
    while stage.state(rec).await.0 == RecordingStatus::Recording {
        assert!(
            began.elapsed() < Duration::from_secs(60),
            "the loop never ended the capture"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        began.elapsed() >= CONFIRM,
        "ended after {:?}",
        began.elapsed()
    );
    shutdown.send(true).unwrap();
    looping.await.unwrap();

    stage
        .assert_composing(rec, RecordingEndReason::EgressInterrupted, "loop")
        .await;
    assert_eq!(stage.job(rec, "capture").await, job_row("done", 2, None));
    assert_eq!(stage.fake.take_calls(), vec![]);

    db.finish().await;
}
