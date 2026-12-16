//! PostgreSQL tests for the start retry (W4-16). An Egress job that fails before its recording
//! became active gets one new start for the same recording. A retry that fails too ends the
//! recording with `start_failed`. A recording that was active and then lost still ends with
//! `egress_lost`, and it gets no retry.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_meetings::recordings_for_test::{
    ReconcileTimings, run_recording_reconcile_with_timings,
};
use achilles_meetings::{
    EgressJob, EgressPlane, EgressStatus, MediaError, RecordingEndReason, RecordingStatus,
    RecordingWakes, apply_livekit_webhook_event, reconcile_once,
};
use serde_json::json;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_support::{
    EgressCall, FakeEgressPlane, default_recording_config, egress_id_of, make_reconcile_deps,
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

/// A job as LiveKit lists it: no finished file.
fn job(egress_id: &str, room: &str, status: EgressStatus) -> EgressJob {
    EgressJob {
        egress_id: egress_id.to_owned(),
        room_name: room.to_owned(),
        requested_key: None,
        status,
        file: None,
    }
}

/// The starts and stops the fake saw since the last call, in order.
fn starts_and_stops(fake: &FakeEgressPlane) -> Vec<EgressCall> {
    fake.take_calls()
        .into_iter()
        .filter(|c| matches!(c, EgressCall::Start { .. } | EgressCall::Stop { .. }))
        .collect()
}

async fn retry_is_recorded(pool: &sqlx::PgPool, recording_id: Uuid) -> bool {
    sqlx::query_scalar(
        "SELECT start_retry_started_at IS NOT NULL FROM meeting_recordings WHERE id = $1",
    )
    .bind(recording_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn recordings_of_meeting(pool: &sqlx::PgPool, meeting_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM meeting_recordings WHERE meeting_id = $1")
        .bind(meeting_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn first_start_failure_is_retried_once_and_the_recording_becomes_active() {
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
    let deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());

    // The host's start answers STARTING, then the job fails while the composite page loads.
    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    let key = storage_key_of(fix.org_id, rec);

    // Pass 1: the first job failed before it was active. The row keeps waiting, and the one retry
    // starts a new job for the same storage key.
    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    fake.push_start_answer(Ok(job("EG_retry", &fix.room_name, EgressStatus::Starting)));
    reconcile_once(&deps).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (RecordingStatus::Starting, None)
    );
    assert_eq!(
        egress_id_of(&db.pool, rec).await.as_deref(),
        Some("EG_retry")
    );
    assert!(retry_is_recorded(&db.pool, rec).await);

    // Pass 2: the retry is active, so the recording becomes active, once.
    fake.push_list_room_answer(Ok(vec![job(
        "EG_retry",
        &fix.room_name,
        EgressStatus::Active,
    )]));
    fake.push_has_recorder_answer(Ok(true));
    reconcile_once(&deps).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (RecordingStatus::Recording, None)
    );

    assert_eq!(
        recordings_of_meeting(&db.pool, fix.meeting_id).await,
        1,
        "the retry reuses the recording row"
    );
    assert_eq!(
        starts_and_stops(&fake),
        vec![
            EgressCall::Start {
                room: fix.room_name.clone(),
                storage_key: key.clone(),
            },
            EgressCall::Start {
                room: fix.room_name.clone(),
                storage_key: key,
            },
        ],
        "one retry, same storage key, nothing stopped"
    );
}

#[tokio::test]
async fn a_retry_that_fails_too_ends_the_recording_as_start_failed() {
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
    let deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;

    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    fake.push_start_answer(Ok(job("EG_retry", &fix.room_name, EgressStatus::Starting)));
    reconcile_once(&deps).await.unwrap();

    // Pass 2: the retry failed the same way. Nothing is left to retry.
    fake.push_list_room_answer(Ok(vec![
        job("EG_first", &fix.room_name, EgressStatus::Failed),
        job("EG_retry", &fix.room_name, EgressStatus::Failed),
    ]));
    fake.push_has_recorder_answer(Ok(false));
    reconcile_once(&deps).await.unwrap();

    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::StartFailed)
        )
    );
    let starts = starts_and_stops(&fake)
        .into_iter()
        .filter(|c| matches!(c, EgressCall::Start { .. }))
        .count();
    assert_eq!(starts, 2, "the first start and one retry, no third start");
}

#[tokio::test]
async fn a_refused_retry_ends_the_recording_as_start_failed() {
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
    let deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;

    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    fake.push_start_answer(Err(MediaError::Upstream(400)));
    reconcile_once(&deps).await.unwrap();

    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::StartFailed)
        )
    );
}

#[tokio::test]
async fn an_active_recording_that_is_lost_still_ends_as_egress_lost_without_a_retry() {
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
    let deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());

    // The start answers ACTIVE, so the recording is active before the job is lost.
    fake.push_start_answer(Ok(job("EG_active", &fix.room_name, EgressStatus::Active)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (RecordingStatus::Recording, None)
    );

    fake.push_list_room_answer(Ok(vec![job(
        "EG_active",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    reconcile_once(&deps).await.unwrap();

    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::EgressLost)
        )
    );
    assert!(!retry_is_recorded(&db.pool, rec).await);
    let starts = starts_and_stops(&fake)
        .into_iter()
        .filter(|c| matches!(c, EgressCall::Start { .. }))
        .count();
    assert_eq!(starts, 1, "a lost recording is not restarted");
}

#[tokio::test]
async fn a_webhook_failure_before_active_waits_for_the_retry_instead_of_ending_the_recording() {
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
    let deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());

    fake.push_start_answer(Ok(job("EG_hook", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    let key = storage_key_of(fix.org_id, rec);

    // LiveKit reports the failed job by webhook. The row is still starting, so the event only asks
    // for a comparing pass instead of ending the recording.
    let failed = serde_json::to_vec(&json!({
        "id": "evt_hook_failed",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_hook",
            "roomName": fix.room_name,
            "status": "EGRESS_FAILED",
            "roomComposite": { "fileOutputs": [{ "filepath": key }] }
        }
    }))
    .unwrap();
    let applied = apply_livekit_webhook_event(&db.pool, &failed)
        .await
        .unwrap();
    assert!(applied.wake_reconcile);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (RecordingStatus::Starting, None)
    );

    // The comparing pass retries the start.
    fake.push_list_room_answer(Ok(vec![job(
        "EG_hook",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    fake.push_start_answer(Ok(job(
        "EG_hook_retry",
        &fix.room_name,
        EgressStatus::Starting,
    )));
    reconcile_once(&deps).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (RecordingStatus::Starting, None)
    );
    assert_eq!(
        egress_id_of(&db.pool, rec).await.as_deref(),
        Some("EG_hook_retry")
    );
}

/// A job as LiveKit lists it when it carries the recording's storage key.
fn job_with_key(egress_id: &str, room: &str, status: EgressStatus, key: &str) -> EgressJob {
    EgressJob {
        egress_id: egress_id.to_owned(),
        room_name: room.to_owned(),
        requested_key: Some(key.to_owned()),
        status,
        file: None,
    }
}

#[tokio::test]
async fn a_failed_first_job_found_only_by_its_key_is_retried_not_left_starting() {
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
    let deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    let key = storage_key_of(fix.org_id, rec);
    // The server stopped before it saved the egress id, so the row names no job.
    sqlx::query("UPDATE meeting_recordings SET egress_id = NULL WHERE id = $1")
        .bind(rec)
        .execute(&db.pool)
        .await
        .unwrap();
    fake.take_calls();

    fake.push_list_room_answer(Ok(vec![job_with_key(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
        &key,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    fake.push_start_answer(Ok(job("EG_retry", &fix.room_name, EgressStatus::Starting)));
    reconcile_once(&deps).await.unwrap();

    assert_eq!(
        egress_id_of(&db.pool, rec).await.as_deref(),
        Some("EG_retry")
    );
    assert!(retry_is_recorded(&db.pool, rec).await);
    assert_eq!(
        starts_and_stops(&fake),
        vec![EgressCall::Start {
            room: fix.room_name.clone(),
            storage_key: key.clone(),
        }]
    );

    fake.push_list_room_answer(Ok(vec![job(
        "EG_retry",
        &fix.room_name,
        EgressStatus::Active,
    )]));
    fake.push_has_recorder_answer(Ok(true));
    reconcile_once(&deps).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (RecordingStatus::Recording, None)
    );

    db.finish().await;
}

#[tokio::test]
async fn a_retry_answer_is_recorded_even_when_the_pass_is_cancelled_mid_call() {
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

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    fake.take_calls();

    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(job("EG_retry", &fix.room_name, EgressStatus::Starting)));
    let pass_deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());
    let pass = tokio::spawn(async move { reconcile_once(&pass_deps).await });
    gate.wait_entered().await;

    // Production never drops a pass on purpose. A shutdown does not cut the retry's start short:
    // the pass waits for the task that records the answer. This drops the future anyway, so the
    // answer must not depend on the pass staying alive.
    pass.abort();
    gate.release();

    // The start still completes and records its answer on its own.
    let mut bound = None;
    for _ in 0..100 {
        bound = egress_id_of(&db.pool, rec).await;
        if bound.as_deref() == Some("EG_retry") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(bound.as_deref(), Some("EG_retry"));

    db.finish().await;
}

#[tokio::test]
async fn a_retry_claimed_before_a_crash_ends_start_failed_without_a_second_start() {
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
    let deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    // The retry was claimed, and then the server crashed before it issued the start.
    sqlx::query("UPDATE meeting_recordings SET start_retry_started_at = now() WHERE id = $1")
        .bind(rec)
        .execute(&db.pool)
        .await
        .unwrap();
    fake.take_calls();

    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    reconcile_once(&deps).await.unwrap();

    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::StartFailed)
        )
    );
    assert!(starts_and_stops(&fake).is_empty());

    db.finish().await;
}

#[tokio::test]
async fn an_ambiguous_retry_stops_the_recording_and_a_late_file_from_its_job_becomes_an_orphan_key()
{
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
    let deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    let key = storage_key_of(fix.org_id, rec);
    fake.take_calls();

    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    fake.push_start_answer(Err(MediaError::Timeout));
    reconcile_once(&deps).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::StartTimeout)
        )
    );

    // The timed-out start did create a job, EG_late. Nothing names it yet, and it finishes with
    // a file under the recording's storage key.
    let late_ended = serde_json::to_vec(&json!({
        "id": "evt_late_file",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_late",
            "roomName": fix.room_name,
            "status": "EGRESS_COMPLETE",
            "roomComposite": { "fileOutputs": [{ "filepath": key }] },
            "fileResults": [{
                "filename": key,
                "location": "https://s3.local/late.mp4",
                "size": 2048,
                "duration": "1000000000"
            }]
        }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &late_ended)
        .await
        .unwrap();

    let orphans: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM meeting_recording_orphan_keys WHERE storage_key = $1",
    )
    .bind(&key)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(orphans, 1);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::StartTimeout)
        )
    );

    db.finish().await;
}

#[tokio::test]
async fn a_host_stop_during_the_retry_stops_the_new_job() {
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

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    fake.take_calls();

    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(job("EG_retry", &fix.room_name, EgressStatus::Starting)));
    let pass_deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());
    let pass = tokio::spawn(async move { reconcile_once(&pass_deps).await });
    gate.wait_entered().await;

    // The host stops the recording while the retry's start is in flight.
    svc.stop(&host, fix.meeting_id, rec).await.unwrap();
    gate.release();
    pass.await.unwrap().unwrap();

    let calls = starts_and_stops(&fake);
    assert!(
        calls.contains(&EgressCall::Stop {
            egress_id: "EG_retry".to_owned(),
        }),
        "the new job must be stopped, got {calls:?}"
    );

    db.finish().await;
}

#[tokio::test]
async fn a_retry_job_the_host_stopped_is_stopped_even_when_the_pass_is_dropped() {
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

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    fake.take_calls();

    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(job("EG_retry", &fix.room_name, EgressStatus::Starting)));
    let pass_deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());
    let pass = tokio::spawn(async move { reconcile_once(&pass_deps).await });
    gate.wait_entered().await;

    // The host stops the recording while the retry's start is in flight, then the pass is dropped.
    svc.stop(&host, fix.meeting_id, rec).await.unwrap();
    pass.abort();
    gate.release();

    // The retry's job is one the row no longer wants, so the retry itself stops it.
    let stop = EgressCall::Stop {
        egress_id: "EG_retry".to_owned(),
    };
    // `starts_and_stops` drains the log, so the polls accumulate what they see.
    let mut calls = Vec::new();
    for _ in 0..100 {
        calls.extend(starts_and_stops(&fake));
        if calls.contains(&stop) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        calls.contains(&stop),
        "the unwanted retry job must be stopped without the pass, got {calls:?}"
    );

    db.finish().await;
}

#[tokio::test]
async fn a_failed_stop_of_an_unwanted_retry_job_counts_as_a_pass_error() {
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

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    fake.take_calls();

    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(job("EG_retry", &fix.room_name, EgressStatus::Starting)));
    let pass_deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());
    let pass = tokio::spawn(async move { reconcile_once(&pass_deps).await });
    gate.wait_entered().await;

    // The host stops the recording while the retry's start is in flight, so its job is unwanted.
    svc.stop(&host, fix.meeting_id, rec).await.unwrap();
    // Queued after the host's stop, so the host's own Egress call does not take this answer.
    fake.push_stop_answer(Err(MediaError::Upstream(500)));
    gate.release();

    let report = pass.await.unwrap().unwrap();
    assert_eq!(
        report.active_errors, 1,
        "a failed stop of the unwanted job is an error of the pass"
    );
    assert!(
        starts_and_stops(&fake).contains(&EgressCall::Stop {
            egress_id: "EG_retry".to_owned(),
        }),
        "the unwanted job must be stopped"
    );

    db.finish().await;
}

#[tokio::test]
async fn a_shutdown_ends_the_stop_of_an_unwanted_retry_job_instead_of_waiting_for_it() {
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

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    fake.take_calls();

    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    let mut start_gate = fake.push_start_gate();
    fake.push_start_answer(Ok(job("EG_retry", &fix.room_name, EgressStatus::Starting)));
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let timings = ReconcileTimings {
        poll_interval: std::time::Duration::from_secs(60),
        stray_sweep_interval: std::time::Duration::from_secs(60),
    };
    let pass_deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());
    let pass = tokio::spawn(async move {
        run_recording_reconcile_with_timings(pass_deps, timings, shutdown_rx).await;
    });
    start_gate.wait_entered().await;

    // The host stops the recording while the retry's start is in flight, so its job is unwanted.
    svc.stop(&host, fix.meeting_id, rec).await.unwrap();
    // Nothing releases this stop, so only a shutdown can end the pass.
    let mut stop_gate = fake.push_stop_gate();
    start_gate.release();
    tokio::time::timeout(std::time::Duration::from_secs(5), stop_gate.wait_entered())
        .await
        .expect("the unwanted job's stop must be called");

    shutdown_tx.send(true).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), pass)
        .await
        .expect("a shutdown must end the stop of the unwanted job instead of waiting for it")
        .unwrap();

    db.finish().await;
}

#[tokio::test]
async fn a_first_start_failure_after_the_meeting_ended_ends_start_failed_in_one_pass() {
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

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    fake.take_calls();

    // The meeting ends, then the first job fails. The meeting is gone, so no retry may start.
    sqlx::query(
        "UPDATE meetings SET status = 'ended', ended_at = now(), end_reason = 'host_ended' \
         WHERE id = $1",
    )
    .bind(fix.meeting_id)
    .execute(&db.pool)
    .await
    .unwrap();
    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    let deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());
    reconcile_once(&deps).await.unwrap();

    // One pass ends the row. It does not pass through Stopping, and no job is left to stop.
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::StartFailed)
        )
    );
    assert!(starts_and_stops(&fake).is_empty());

    db.finish().await;
}

/// The `egress_ended` webhook of a job nothing names yet, with a finished file under `key`.
fn late_ended_with_file(room: &str, key: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "id": "evt_late_file",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_late",
            "roomName": room,
            "status": "EGRESS_COMPLETE",
            "roomComposite": { "fileOutputs": [{ "filepath": key }] },
            "fileResults": [{
                "filename": key,
                "location": "https://s3.local/late.mp4",
                "size": 2048,
                "duration": "1000000000"
            }]
        }
    }))
    .unwrap()
}

async fn orphan_keys_for(pool: &sqlx::PgPool, key: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys WHERE storage_key = $1")
        .bind(key)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_late_file_from_the_retry_while_the_row_is_still_starting_becomes_an_orphan_key() {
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

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    let key = storage_key_of(fix.org_id, rec);
    fake.take_calls();

    fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    fake.push_has_recorder_answer(Ok(false));
    // The retry's start times out. Its job exists, but the timeout is not recorded yet.
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Err(MediaError::Timeout));
    let pass_deps = make_reconcile_deps(db.pool.clone(), &fake, false, wakes.clone());
    let pass = tokio::spawn(async move { reconcile_once(&pass_deps).await });
    gate.wait_entered().await;

    // The retry's job finishes with a file while the row is still starting on the failed first job.
    apply_livekit_webhook_event(&db.pool, &late_ended_with_file(&fix.room_name, &key))
        .await
        .unwrap();
    gate.release();
    pass.await.unwrap().unwrap();

    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::StartTimeout)
        )
    );
    assert_eq!(orphan_keys_for(&db.pool, &key).await, 1);

    db.finish().await;
}

#[tokio::test]
async fn a_file_from_an_unnamed_job_while_the_first_start_is_still_live_is_not_orphaned() {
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

    fake.push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let rec = svc.start(&host, fix.meeting_id).await.unwrap().id;
    let key = storage_key_of(fix.org_id, rec);

    // The first job has not failed, so no retry is claimed and the row may still bind this job.
    apply_livekit_webhook_event(&db.pool, &late_ended_with_file(&fix.room_name, &key))
        .await
        .unwrap();

    assert_eq!(orphan_keys_for(&db.pool, &key).await, 0);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (RecordingStatus::Starting, None)
    );

    db.finish().await;
}
