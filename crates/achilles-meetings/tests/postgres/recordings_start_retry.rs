//! PostgreSQL tests for the start retry (W4-16). An Egress job that fails before its recording
//! became active gets one new start for the same recording. A retry that fails too ends the
//! recording with `start_failed`. A recording that was active and then lost still ends with
//! `egress_lost`, and it gets no retry.

use std::sync::Arc;

use achilles_auth::OrgRole;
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
