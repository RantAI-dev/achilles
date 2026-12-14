//! PostgreSQL tests for the recording comparing task (`reconcile_once`): adoption during
//! blocked start, timed-out start settlement, hard-kill 25 s vs normal-stop 95 s grace,
//! `observed_at` and mid-flight state re-checks, LiveKit-unreachable fallbacks, and lost webhooks.

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_meetings::{
    EgressFile, EgressJob, EgressPlane, EgressStatus, MediaError, ReconcileReport,
    RecordingEndReason, RecordingReconcileDeps, RecordingStatus, RecordingWakes,
    apply_livekit_webhook_event, reconcile_once,
};
use serde_json::json;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_support::{
    EgressCall, FakeEgressPlane, create_recording_in_status, default_recording_config,
    make_recording_service, recording_status_and_reason, setup_live_meeting,
};
use crate::support::caller;

fn storage_key_of(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.mp4",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

async fn latest_recording_id(pool: &sqlx::PgPool, meeting_id: Uuid) -> Uuid {
    sqlx::query_scalar(
        "SELECT id FROM meeting_recordings WHERE meeting_id = $1 ORDER BY created_at DESC LIMIT 1",
    )
    .bind(meeting_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn egress_id_of(pool: &sqlx::PgPool, recording_id: Uuid) -> Option<String> {
    sqlx::query_scalar("SELECT egress_id FROM meeting_recordings WHERE id = $1")
        .bind(recording_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

fn make_deps(
    pool: sqlx::PgPool,
    fake: &Arc<FakeEgressPlane>,
    enabled: bool,
    wakes: RecordingWakes,
) -> RecordingReconcileDeps {
    RecordingReconcileDeps {
        pool,
        egress: Arc::clone(fake) as Arc<dyn EgressPlane>,
        enabled,
        wakes,
    }
}

#[tokio::test]
async fn reconcile_adopts_job_while_start_blocked_and_settles_timed_out_start() {
    let db = TestDb::new().await;
    let fix1 = setup_live_meeting(&db.pool, false).await;
    let fix2 = setup_live_meeting(&db.pool, false).await;
    let host1 = caller(fix1.org_id, fix1.host_id, OrgRole::Member);
    let host2 = caller(fix2.org_id, fix2.host_id, OrgRole::Member);

    let fake = FakeEgressPlane::new();
    let wakes = RecordingWakes::new(None);
    let rec_svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        wakes.clone(),
    );
    let deps = make_deps(db.pool.clone(), &fake, false, wakes.clone());

    // 1. Reconcile pass sees the Active job while `egress.start` is blocked: adopts without stop.
    let mut start_gate = fake.push_start_gate();
    let svc1 = rec_svc.clone();
    let h1 = host1.clone();
    let start_task = tokio::spawn(async move { svc1.start(&h1, fix1.meeting_id).await });
    start_gate.wait_entered().await;

    let rec1 = latest_recording_id(&db.pool, fix1.meeting_id).await;
    let key1 = storage_key_of(fix1.org_id, rec1);
    let active_job = EgressJob {
        egress_id: "EG_adopt_rec".to_owned(),
        room_name: fix1.room_name.clone(),
        requested_key: Some(key1.clone()),
        status: EgressStatus::Active,
        file: None,
    };
    fake.push_start_answer(Ok(active_job.clone()));
    fake.push_list_room_answer(Ok(vec![active_job]));
    fake.push_has_recorder_answer(Ok(true));

    let rep = reconcile_once(&deps).await.unwrap();
    assert_eq!(rep.active_checked, 1);
    assert_eq!(rep.active_updated, 1);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec1).await,
        (RecordingStatus::Recording, None)
    );
    assert_eq!(
        egress_id_of(&db.pool, rec1).await.as_deref(),
        Some("EG_adopt_rec")
    );

    start_gate.release();
    let started = start_task.await.unwrap().unwrap();
    assert_eq!(started.status, RecordingStatus::Recording);
    let calls = fake.calls();
    assert!(calls.contains(&EgressCall::ListRoom {
        room: fix1.room_name.clone(),
    }));
    assert!(calls.contains(&EgressCall::HasRecorder {
        room: fix1.room_name.clone(),
    }));
    assert!(
        !calls.iter().any(|c| matches!(c, EgressCall::Stop { .. })),
        "adopted job must not be stopped: {calls:?}"
    );
    let _ = fake.take_calls();

    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec1)
        .execute(&db.pool)
        .await
        .unwrap();

    // 2. Timed-out start whose job actually runs on LiveKit: meeting 2 gets RecordingBusy until
    //    passes find, stop, and settle it.
    fake.push_start_answer(Err(MediaError::Timeout));
    let err = rec_svc.start(&host1, fix1.meeting_id).await.unwrap_err();
    assert_eq!(ApiError::from(err).code(), ErrorCode::Timeout);

    let rec2 = latest_recording_id(&db.pool, fix1.meeting_id).await;
    assert_eq!(
        recording_status_and_reason(&db.pool, rec2).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::StartTimeout)
        )
    );
    let err2 = rec_svc.start(&host2, fix2.meeting_id).await.unwrap_err();
    assert_eq!(ApiError::from(err2).code(), ErrorCode::RecordingBusy);

    let key2 = storage_key_of(fix1.org_id, rec2);
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_timed_out_runs".to_owned(),
        room_name: fix1.room_name.clone(),
        requested_key: Some(key2.clone()),
        status: EgressStatus::Active,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(true));
    let rep_stop = reconcile_once(&deps).await.unwrap();
    assert_eq!(rep_stop.active_updated, 1);
    assert_eq!(
        egress_id_of(&db.pool, rec2).await.as_deref(),
        Some("EG_timed_out_runs")
    );
    assert!(fake.take_calls().contains(&EgressCall::Stop {
        egress_id: "EG_timed_out_runs".to_owned(),
    }));

    // Still stopping -> meeting 2 still gets RecordingBusy.
    let err2_still = rec_svc.start(&host2, fix2.meeting_id).await.unwrap_err();
    assert_eq!(ApiError::from(err2_still).code(), ErrorCode::RecordingBusy);

    // Next pass sees Complete with finished file -> processing -> lock free -> meeting 2 starts.
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_timed_out_runs".to_owned(),
        room_name: fix1.room_name.clone(),
        requested_key: Some(key2.clone()),
        status: EgressStatus::Complete,
        file: Some(EgressFile {
            filename: key2,
            location: "s3://recordings/out.mp4".to_owned(),
            size_bytes: 8_192,
            duration_ms: Some(15_000),
        }),
    }]));
    fake.push_has_recorder_answer(Ok(false));
    let hash_notified = wakes.hash.notified();
    let rep_done = reconcile_once(&deps).await.unwrap();
    assert_eq!(rep_done.active_updated, 1);
    hash_notified.await;
    assert_eq!(
        recording_status_and_reason(&db.pool, rec2).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::StartTimeout)
        )
    );

    let started2 = rec_svc.start(&host2, fix2.meeting_id).await.unwrap();
    assert_eq!(started2.status, RecordingStatus::Recording);

    db.finish().await;
}

#[tokio::test]
async fn reconcile_hard_kill_late_ended_recovery_and_normal_stop_grace() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let fake = FakeEgressPlane::new();
    let deps = make_deps(db.pool.clone(), &fake, false, RecordingWakes::new(None));

    // 1. Hard kill: ListEgress keeps saying Active while recorder is absent.
    let rec_kill = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_kill' WHERE id = $1")
        .bind(rec_kill)
        .execute(&db.pool)
        .await
        .unwrap();

    let active_kill = EgressJob {
        egress_id: "EG_kill".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    };
    fake.push_list_room_answer(Ok(vec![active_kill.clone()]));
    fake.push_has_recorder_answer(Ok(false));
    reconcile_once(&deps).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_kill).await,
        (RecordingStatus::Recording, None)
    );
    let left_set: bool = sqlx::query_scalar(
        "SELECT recorder_left_at IS NOT NULL FROM meeting_recordings WHERE id = $1",
    )
    .bind(rec_kill)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(left_set);

    // Move `recorder_left_at` past 25 s -> failed `egress_lost`.
    sqlx::query(
        "UPDATE meeting_recordings SET recorder_left_at = now() - interval '26 seconds' WHERE id = $1",
    )
    .bind(rec_kill)
    .execute(&db.pool)
    .await
    .unwrap();
    fake.push_list_room_answer(Ok(vec![active_kill]));
    fake.push_has_recorder_answer(Ok(false));
    reconcile_once(&deps).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_kill).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::EgressLost)
        )
    );

    // Late `egress_ended` with a file recovers `failed -> processing` (`egress_interrupted`).
    let key_kill = storage_key_of(fix.org_id, rec_kill);
    let hook = serde_json::to_vec(&json!({
        "id": "evt_late_recover",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_kill",
            "roomName": fix.room_name,
            "status": "EGRESS_COMPLETE",
            "fileResults": [{
                "filename": key_kill,
                "location": "s3://recordings/late.mp4",
                "size": "4096",
                "duration": "9000000000"
            }]
        }
    }))
    .unwrap();
    let applied = apply_livekit_webhook_event(&db.pool, &hook).await.unwrap();
    assert!(applied.wake_hash);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_kill).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::EgressInterrupted)
        )
    );

    // 2. Normal stop with recorder gone inside 95 s -> nothing happens; past 95 s -> egress_lost.
    let rec_norm = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Stopping,
    )
    .await;
    sqlx::query(
        "UPDATE meeting_recordings \
         SET egress_id = 'EG_norm', recorder_left_at = now() - interval '60 seconds' \
         WHERE id = $1",
    )
    .bind(rec_norm)
    .execute(&db.pool)
    .await
    .unwrap();

    fake.push_list_room_answer(Ok(Vec::new()));
    fake.push_has_recorder_answer(Ok(false));
    let rep_inside = reconcile_once(&deps).await.unwrap();
    assert_eq!(rep_inside.active_updated, 0);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_norm).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::HostStopped)
        )
    );

    sqlx::query(
        "UPDATE meeting_recordings SET recorder_left_at = now() - interval '96 seconds' WHERE id = $1",
    )
    .bind(rec_norm)
    .execute(&db.pool)
    .await
    .unwrap();
    fake.push_list_room_answer(Ok(Vec::new()));
    fake.push_has_recorder_answer(Ok(false));
    let rep_past = reconcile_once(&deps).await.unwrap();
    assert_eq!(rep_past.active_updated, 1);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_norm).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::EgressLost)
        )
    );

    db.finish().await;
}

#[tokio::test]
async fn reconcile_uses_observed_at_and_rechecks_locked_row_state() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let fake = FakeEgressPlane::new();
    let deps = make_deps(db.pool.clone(), &fake, false, RecordingWakes::new(None));

    // 1. Re-reads locked row timestamps and compares against `observed_at`:
    //    `started_at` starts at 65 s ago at `observed_at`, then changes to 10 s ago while
    //    `list_room` is blocked -> decided on locked row's `started_at` vs `observed_at` (10 s),
    //    so nothing happens.
    let rec_old = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;
    sqlx::query(
        "UPDATE meeting_recordings SET started_at = now() - interval '65 seconds' WHERE id = $1",
    )
    .bind(rec_old)
    .execute(&db.pool)
    .await
    .unwrap();

    let mut gate = fake.push_list_room_gate();
    fake.push_list_room_answer(Ok(Vec::new()));
    fake.push_has_recorder_answer(Ok(false));
    let deps1 = deps.clone();
    let pass1 = tokio::spawn(async move { reconcile_once(&deps1).await });
    gate.wait_entered().await;

    sqlx::query(
        "UPDATE meeting_recordings SET started_at = now() - interval '10 seconds' WHERE id = $1",
    )
    .bind(rec_old)
    .execute(&db.pool)
    .await
    .unwrap();
    gate.release();
    pass1.await.unwrap().unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_old).await,
        (RecordingStatus::Starting, None)
    );

    // Move `started_at` back to 65 s ago before part 2.
    sqlx::query(
        "UPDATE meeting_recordings SET started_at = now() - interval '65 seconds' WHERE id = $1",
    )
    .bind(rec_old)
    .execute(&db.pool)
    .await
    .unwrap();

    // 2. While `list_room` blocks, row gets `egress_id` and transitions to `stopping` -> Rule 4
    //    ("no job, no id") sees the locked row's new `egress_id` and does NOT fail it.
    let mut gate2 = fake.push_list_room_gate();
    fake.push_list_room_answer(Ok(Vec::new()));
    fake.push_has_recorder_answer(Ok(false));
    let deps2 = deps.clone();
    let pass2 = tokio::spawn(async move { reconcile_once(&deps2).await });
    gate2.wait_entered().await;

    sqlx::query(
        "UPDATE meeting_recordings \
         SET status = 'stopping', end_reason = 'host_stopped', stop_requested_at = now(), \
             egress_id = 'EG_midflight' \
         WHERE id = $1",
    )
    .bind(rec_old)
    .execute(&db.pool)
    .await
    .unwrap();
    gate2.release();
    pass2.await.unwrap().unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_old).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::HostStopped)
        )
    );

    // 3. `recorder_left_at` set AFTER `observed_at` (simulated with `observed_at` earlier) is not
    //    > 25 s.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_old)
        .execute(&db.pool)
        .await
        .unwrap();
    let rec_left = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_rec_left' WHERE id = $1")
        .bind(rec_left)
        .execute(&db.pool)
        .await
        .unwrap();

    let mut gate3 = fake.push_list_room_gate();
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_rec_left".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(false));
    let deps3 = deps.clone();
    let pass3 = tokio::spawn(async move { reconcile_once(&deps3).await });
    gate3.wait_entered().await;

    sqlx::query(
        "UPDATE meeting_recordings SET recorder_left_at = now() + interval '5 seconds' WHERE id = $1",
    )
    .bind(rec_left)
    .execute(&db.pool)
    .await
    .unwrap();
    gate3.release();
    pass3.await.unwrap().unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_left).await,
        (RecordingStatus::Recording, None)
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_left)
        .execute(&db.pool)
        .await
        .unwrap();

    // 4. The decision compares against `observed_at` (captured before the LiveKit calls), never
    //    against the time of the decision: hold the pass in `list_room` until the database clock
    //    is past the 30 s edge (polling `now()`, no fixed sleep) and the row must still be
    //    `starting`.
    let rec_edge = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;
    sqlx::query(
        "UPDATE meeting_recordings SET started_at = now() - interval '29 seconds' WHERE id = $1",
    )
    .bind(rec_edge)
    .execute(&db.pool)
    .await
    .unwrap();

    let mut gate4 = fake.push_list_room_gate();
    fake.push_list_room_answer(Ok(Vec::new()));
    fake.push_has_recorder_answer(Ok(false));
    let deps4 = deps.clone();
    let pass4 = tokio::spawn(async move { reconcile_once(&deps4).await });
    gate4.wait_entered().await;

    // The pass captured `observed_at` when it entered `list_room`. Re-stamp `started_at` to 29 s
    // before NOW so the `observed_at`-vs-`started_at` gap stays safely below the 30 s edge even
    // when the capture was delayed under load, then hold until a decision made at decision time
    // would cross the edge.
    sqlx::query(
        "UPDATE meeting_recordings SET started_at = now() - interval '29 seconds' WHERE id = $1",
    )
    .bind(rec_edge)
    .execute(&db.pool)
    .await
    .unwrap();
    loop {
        let age_secs: f64 = sqlx::query_scalar(
            "SELECT extract(epoch FROM (now() - started_at))::float8 \
             FROM meeting_recordings \
             WHERE id = $1",
        )
        .bind(rec_edge)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        if age_secs > 31.0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    gate4.release();
    pass4.await.unwrap().unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_edge).await,
        (RecordingStatus::Starting, None)
    );

    db.finish().await;
}

#[tokio::test]
async fn reconcile_all_livekit_calls_fail_still_settles_and_continues_past_errors() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let fix2 = setup_live_meeting(&db.pool, false).await;
    let host2 = caller(fix2.org_id, fix2.host_id, OrgRole::Member);
    let fake = FakeEgressPlane::new();
    let deps = make_deps(db.pool.clone(), &fake, false, RecordingWakes::new(None));
    let rec_svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        RecordingWakes::new(None),
    );

    // 1. Starting > 30 s with all LiveKit calls failing -> stopping(start_timeout).
    let rec = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;
    sqlx::query(
        "UPDATE meeting_recordings SET started_at = now() - interval '35 seconds' WHERE id = $1",
    )
    .bind(rec)
    .execute(&db.pool)
    .await
    .unwrap();

    fake.push_list_room_answer(Err(MediaError::Upstream(503)));
    fake.push_has_recorder_answer(Err(MediaError::Transport("down".to_owned())));
    let rep1 = reconcile_once(&deps).await.unwrap();
    assert_eq!(rep1.active_updated, 1);
    assert_eq!(rep1.active_errors, 2);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::StartTimeout)
        )
    );

    // 2. Stopping(start_timeout) > 15 min with all LiveKit calls failing -> failed(start_timeout)
    //    and lock is free!
    sqlx::query(
        "UPDATE meeting_recordings \
         SET stop_requested_at = now() - interval '16 minutes' \
         WHERE id = $1",
    )
    .bind(rec)
    .execute(&db.pool)
    .await
    .unwrap();
    fake.push_list_room_answer(Err(MediaError::Timeout));
    fake.push_has_recorder_answer(Err(MediaError::Timeout));
    let rep2 = reconcile_once(&deps).await.unwrap();
    assert_eq!(rep2.active_updated, 1);
    assert_eq!(rep2.active_errors, 2);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::StartTimeout)
        )
    );

    // 3. Recording > 4 h 5 min with all LiveKit calls failing (including `stop`) ->
    //    stopping(max_duration); then > 15 min -> failed(egress_lost) and another meeting starts.
    let rec_max = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    sqlx::query(
        "UPDATE meeting_recordings \
         SET egress_id = 'EG_maxdur', started_at = now() - interval '246 minutes' \
         WHERE id = $1",
    )
    .bind(rec_max)
    .execute(&db.pool)
    .await
    .unwrap();
    fake.push_list_room_answer(Err(MediaError::Upstream(500)));
    fake.push_has_recorder_answer(Err(MediaError::Upstream(500)));
    fake.push_stop_answer(Err(MediaError::Upstream(500)));
    let rep3 = reconcile_once(&deps).await.unwrap();
    assert_eq!(rep3.active_updated, 1);
    assert_eq!(rep3.active_errors, 3);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_max).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MaxDuration)
        )
    );

    sqlx::query(
        "UPDATE meeting_recordings SET stop_requested_at = now() - interval '16 minutes' WHERE id = $1",
    )
    .bind(rec_max)
    .execute(&db.pool)
    .await
    .unwrap();
    fake.push_list_room_answer(Err(MediaError::Upstream(500)));
    fake.push_has_recorder_answer(Err(MediaError::Upstream(500)));
    let rep4 = reconcile_once(&deps).await.unwrap();
    assert_eq!(rep4.active_updated, 1);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_max).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::EgressLost)
        )
    );

    let started2 = rec_svc.start(&host2, fix2.meeting_id).await.unwrap();
    assert_eq!(started2.status, RecordingStatus::Recording);

    let _ = Duration::from_secs(0);
    let _ = ReconcileReport::default();
    db.finish().await;
}

#[tokio::test]
async fn reconcile_lost_webhook_applies_terminal_job_and_ignores_older_room_jobs() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let fake = FakeEgressPlane::new();
    let wakes = RecordingWakes::new(None);
    let deps = make_deps(db.pool.clone(), &fake, false, wakes.clone());

    let older_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Ready,
    )
    .await;
    let older_key = storage_key_of(fix.org_id, older_id);

    let cur_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;
    let cur_key = storage_key_of(fix.org_id, cur_id);

    let older_job = EgressJob {
        egress_id: "EG_older_ready".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: Some(older_key.clone()),
        status: EgressStatus::Complete,
        file: Some(EgressFile {
            filename: older_key,
            location: "s3://recordings/older.mp4".to_owned(),
            size_bytes: 1_024,
            duration_ms: Some(5_000),
        }),
    };

    // Pass 1: room only has the older recording's ended job -> NOT applied to `cur_id`.
    fake.push_list_room_answer(Ok(vec![older_job.clone()]));
    fake.push_has_recorder_answer(Ok(true));
    let rep1 = reconcile_once(&deps).await.unwrap();
    assert_eq!(rep1.active_updated, 0);
    assert_eq!(
        recording_status_and_reason(&db.pool, cur_id).await,
        (RecordingStatus::Starting, None)
    );
    assert_eq!(egress_id_of(&db.pool, cur_id).await, None);

    // Pass 2: room has both the older ended job and `cur_id`'s ended job (lost `egress_ended`).
    let cur_job = EgressJob {
        egress_id: "EG_cur_done".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: Some(cur_key.clone()),
        status: EgressStatus::Complete,
        file: Some(EgressFile {
            filename: cur_key,
            location: "s3://recordings/cur.mp4".to_owned(),
            size_bytes: 12_345,
            duration_ms: Some(25_000),
        }),
    };
    fake.push_list_room_answer(Ok(vec![older_job, cur_job]));
    fake.push_has_recorder_answer(Ok(false));
    let hash_notified = wakes.hash.notified();
    let rep2 = reconcile_once(&deps).await.unwrap();
    assert_eq!(rep2.active_updated, 1);
    hash_notified.await;

    assert_eq!(
        recording_status_and_reason(&db.pool, cur_id).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::EgressInterrupted)
        )
    );
    assert_eq!(
        egress_id_of(&db.pool, cur_id).await.as_deref(),
        Some("EG_cur_done")
    );
    let size: Option<i64> =
        sqlx::query_scalar("SELECT size_bytes FROM meeting_recordings WHERE id = $1")
            .bind(cur_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(size, Some(12_345));

    db.finish().await;
}
