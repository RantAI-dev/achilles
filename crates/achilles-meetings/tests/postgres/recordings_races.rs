//! PostgreSQL race, guard-order, start/stop lifecycle, and close tests for meeting recordings.

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_core::config::RecordingConfig;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::meetings::ConferenceProvisioner;
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_meetings::calls::{CallMediaKind, StartCallInput};
use achilles_meetings::recordings_for_test::{
    NewRecording, ProcessingInput, ReasonRule, insert_starting, to_failed, to_processing, to_ready,
    to_recording, to_stopping,
};
use achilles_meetings::{
    CreateMeetingInput, EgressJob, EgressPlane, EgressStatus, KIND_REAP, MediaError, MediaPlane,
    MeetingError, MeetingsConferenceProvisioner, RecordingEndReason, RecordingStatus,
    RecordingWakes, WebhookOutcome, apply_livekit_webhook_event, register_job_handlers,
};
use serde_json::{Value, json};
use sqlx::Row;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::calls_service::{insert_dm, make_call_service};
use crate::pg::TestDb;
use crate::recordings_support::{
    EgressCall, RecordingFixture, create_recording_in_status, default_recording_config,
    make_recording_service, recording_status_and_reason, setup_live_meeting,
};
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org};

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

fn storage_key_of(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.mp4",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

fn assert_err_code(err: MeetingError, expected: ErrorCode, expected_status: u16) {
    let api = ApiError::from(err);
    assert_eq!(api.code(), expected);
    assert_eq!(api.status(), expected_status);
}

#[tokio::test]
async fn race_webhook_adopts_job_while_start_blocked() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let fake = crate::recordings_support::FakeEgressPlane::new();
    let wakes = RecordingWakes::new(None);
    let rec_svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        wakes,
    );

    // 1. `egress_started` (Active) arrives while `egress.start` is blocked on a gate -> adopted.
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(EgressJob {
        egress_id: "EG_adopt_1".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }));
    let svc_a = rec_svc.clone();
    let host_a = host_c.clone();
    let start_task = tokio::spawn(async move { svc_a.start(&host_a, fix.meeting_id).await });
    gate.wait_entered().await;

    let rec_id = latest_recording_id(&db.pool, fix.meeting_id).await;
    let hook = serde_json::to_vec(&json!({
        "id": "evt_adopt_active",
        "event": "egress_started",
        "egressInfo": {
            "egressId": "EG_adopt_1",
            "roomName": fix.room_name,
            "status": "EGRESS_ACTIVE",
            "roomComposite": {
                "fileOutputs": [{ "filepath": storage_key_of(fix.org_id, rec_id) }]
            }
        }
    }))
    .unwrap();
    let applied = apply_livekit_webhook_event(&db.pool, &hook).await.unwrap();
    assert_eq!(applied.outcome, WebhookOutcome::Handled);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (RecordingStatus::Recording, None)
    );
    assert_eq!(
        egress_id_of(&db.pool, rec_id).await.as_deref(),
        Some("EG_adopt_1")
    );

    gate.release();
    let started = start_task.await.unwrap().unwrap();
    assert_eq!(started.id, rec_id);
    assert_eq!(started.status, RecordingStatus::Recording);
    assert_eq!(
        fake.take_calls(),
        vec![EgressCall::Start {
            room: fix.room_name.clone(),
            storage_key: storage_key_of(fix.org_id, rec_id),
        }]
    );

    // Clean up before next subcase.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // 2. `egress_ended` with finished file arrives while `egress.start` is blocked -> `processing`,
    //    and a non-terminal answer from `egress.start` is stopped so the recorder cannot run on.
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(EgressJob {
        egress_id: "EG_adopt_2".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }));
    let svc_b = rec_svc.clone();
    let host_b = host_c.clone();
    let start_task = tokio::spawn(async move { svc_b.start(&host_b, fix.meeting_id).await });
    gate.wait_entered().await;

    let rec_id2 = latest_recording_id(&db.pool, fix.meeting_id).await;
    let ended_hook = serde_json::to_vec(&json!({
        "id": "evt_adopt_ended_file",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_adopt_2",
            "roomName": fix.room_name,
            "status": "EGRESS_COMPLETE",
            "roomComposite": {
                "fileOutputs": [{ "filepath": storage_key_of(fix.org_id, rec_id2) }]
            },
            "fileResults": [{
                "filename": storage_key_of(fix.org_id, rec_id2),
                "location": "https://s3.local/file.mp4",
                "size": "4096",
                "duration": "12000000000"
            }]
        }
    }))
    .unwrap();
    let applied = apply_livekit_webhook_event(&db.pool, &ended_hook)
        .await
        .unwrap();
    assert!(applied.wake_hash);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id2).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::EgressInterrupted)
        )
    );

    gate.release();
    let res2 = start_task.await.unwrap().unwrap();
    assert_eq!(res2.status, RecordingStatus::Processing);
    assert_eq!(
        fake.take_calls(),
        vec![
            EgressCall::Start {
                room: fix.room_name.clone(),
                storage_key: storage_key_of(fix.org_id, rec_id2),
            },
            EgressCall::Stop {
                egress_id: "EG_adopt_2".to_owned(),
            },
        ]
    );

    // 3. `egress_ended` without file arrives while `egress.start` is blocked. The job failed before
    //    it was active, so the webhook binds it and marks it as the failed first start. The row
    //    stays starting. The start's own answer is still ACTIVE for that job, and it must not make
    //    the recording active. The comparing pass then retries once, and the retry's job becomes
    //    the recording.
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(EgressJob {
        egress_id: "EG_adopt_3".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }));
    let svc_c = rec_svc.clone();
    let host_c2 = host_c.clone();
    let start_task = tokio::spawn(async move { svc_c.start(&host_c2, fix.meeting_id).await });
    gate.wait_entered().await;

    let rec_id3 = latest_recording_id(&db.pool, fix.meeting_id).await;
    let failed_hook = serde_json::to_vec(&json!({
        "id": "evt_adopt_ended_nofile",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_adopt_3",
            "roomName": fix.room_name,
            "status": "EGRESS_FAILED",
            "roomComposite": {
                "fileOutputs": [{ "filepath": storage_key_of(fix.org_id, rec_id3) }]
            }
        }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &failed_hook)
        .await
        .unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id3).await,
        (RecordingStatus::Starting, None)
    );

    gate.release();
    let started = start_task.await.unwrap().unwrap();
    assert_eq!(started.id, rec_id3);
    assert_eq!(started.status, RecordingStatus::Starting);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id3).await,
        (RecordingStatus::Starting, None)
    );
    assert_eq!(
        egress_id_of(&db.pool, rec_id3).await.as_deref(),
        Some("EG_adopt_3")
    );
    assert_eq!(
        fake.take_calls(),
        vec![EgressCall::Start {
            room: fix.room_name.clone(),
            storage_key: storage_key_of(fix.org_id, rec_id3),
        }]
    );

    // The comparing pass retries once. The retry's job replaces the failed one and becomes active.
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_adopt_3".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Failed,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(false));
    fake.push_start_answer(Ok(EgressJob {
        egress_id: "EG_retry_3".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Starting,
        file: None,
    }));
    let pass_deps = crate::recordings_support::make_reconcile_deps(
        db.pool.clone(),
        &fake,
        false,
        RecordingWakes::new(None),
    );
    achilles_meetings::reconcile_once(&pass_deps).await.unwrap();
    assert_eq!(
        egress_id_of(&db.pool, rec_id3).await.as_deref(),
        Some("EG_retry_3")
    );

    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_retry_3".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(true));
    achilles_meetings::reconcile_once(&pass_deps).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id3).await,
        (RecordingStatus::Recording, None)
    );
    let calls = fake.take_calls();
    assert!(
        !calls.iter().any(|c| matches!(c, EgressCall::Stop { .. })),
        "nothing is stopped, got {calls:?}"
    );

    db.finish().await;
}

/// A retry is in flight when the host's start answers with the failed first job, ACTIVE. That
/// stale answer must not make the recording active, and the retry's job must not be stopped.
#[tokio::test]
async fn race_stale_first_answer_while_the_retry_is_in_flight_is_refused() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let fake = crate::recordings_support::FakeEgressPlane::new();
    let wakes = RecordingWakes::new(None);
    let rec_svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        wakes.clone(),
    );

    // Gate order matches call order: the host's start, then the retry's start.
    let mut host_gate = fake.push_start_gate();
    fake.push_start_answer(Ok(EgressJob {
        egress_id: "EG_stale_b".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }));
    let mut retry_gate = fake.push_start_gate();
    fake.push_start_answer(Ok(EgressJob {
        egress_id: "EG_retry_b".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Starting,
        file: None,
    }));

    let svc_c = rec_svc.clone();
    let host_c = host.clone();
    let start_task = tokio::spawn(async move { svc_c.start(&host_c, fix.meeting_id).await });
    host_gate.wait_entered().await;
    let rec_id = latest_recording_id(&db.pool, fix.meeting_id).await;

    // The first job fails before it was active. The webhook binds it and marks it as failed.
    let failed_hook = serde_json::to_vec(&json!({
        "id": "evt_stale_b_ended",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_stale_b",
            "roomName": fix.room_name,
            "status": "EGRESS_FAILED",
            "roomComposite": {
                "fileOutputs": [{ "filepath": storage_key_of(fix.org_id, rec_id) }]
            }
        }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &failed_hook)
        .await
        .unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (RecordingStatus::Starting, None)
    );

    // The comparing pass claims the one retry, and its start blocks.
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_stale_b".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Failed,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(false));
    let pass_deps = crate::recordings_support::make_reconcile_deps(
        db.pool.clone(),
        &fake,
        false,
        RecordingWakes::new(None),
    );
    let pass = tokio::spawn(async move { achilles_meetings::reconcile_once(&pass_deps).await });
    retry_gate.wait_entered().await;

    // The host's stale ACTIVE answer for the failed job arrives while the retry is in flight.
    host_gate.release();
    let started = start_task.await.unwrap().unwrap();
    assert_eq!(started.status, RecordingStatus::Starting);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (RecordingStatus::Starting, None)
    );

    // The retry answers. Its job replaces the failed one, and nothing is stopped.
    retry_gate.release();
    pass.await.unwrap().unwrap();
    assert_eq!(
        egress_id_of(&db.pool, rec_id).await.as_deref(),
        Some("EG_retry_b")
    );

    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_retry_b".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(true));
    achilles_meetings::reconcile_once(&crate::recordings_support::make_reconcile_deps(
        db.pool.clone(),
        &fake,
        false,
        RecordingWakes::new(None),
    ))
    .await
    .unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (RecordingStatus::Recording, None)
    );
    let calls = fake.take_calls();
    assert!(
        !calls.iter().any(|c| matches!(c, EgressCall::Stop { .. })),
        "nothing is stopped, got {calls:?}"
    );

    db.finish().await;
}

#[tokio::test]
async fn race_stop_and_meeting_close_while_start_blocked() {
    let db = TestDb::new().await;
    let fake = crate::recordings_support::FakeEgressPlane::new();
    let wakes = RecordingWakes::new(None);
    let rec_svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        wakes,
    );

    // 1. Host stop while `egress.start` is blocked.
    let fix1 = setup_live_meeting(&db.pool, false).await;
    let host1 = caller(fix1.org_id, fix1.host_id, OrgRole::Member);
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(EgressJob {
        egress_id: "EG_stop_1".to_owned(),
        room_name: fix1.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }));
    let svc1 = rec_svc.clone();
    let h1 = host1.clone();
    let start_task = tokio::spawn(async move { svc1.start(&h1, fix1.meeting_id).await });
    gate.wait_entered().await;

    let rec1 = latest_recording_id(&db.pool, fix1.meeting_id).await;
    let stopped = rec_svc.stop(&host1, fix1.meeting_id, rec1).await.unwrap();
    assert_eq!(stopped.status, RecordingStatus::Stopping);
    assert_eq!(stopped.end_reason, Some(RecordingEndReason::HostStopped));

    gate.release();
    let started = start_task.await.unwrap().unwrap();
    assert_eq!(started.status, RecordingStatus::Stopping);
    assert_eq!(started.end_reason, Some(RecordingEndReason::HostStopped));
    assert_eq!(
        egress_id_of(&db.pool, rec1).await.as_deref(),
        Some("EG_stop_1")
    );
    assert_eq!(
        fake.take_calls(),
        vec![
            EgressCall::Start {
                room: fix1.room_name.clone(),
                storage_key: storage_key_of(fix1.org_id, rec1),
            },
            EgressCall::Stop {
                egress_id: "EG_stop_1".to_owned(),
            },
        ]
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec1)
        .execute(&db.pool)
        .await
        .unwrap();

    // 2. Close through `close_meeting_in_tx` (via `end_meeting` on scheduled meeting back to idle,
    //    rotating `livekit_room_name`) while `egress.start` is blocked.
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(EgressJob {
        egress_id: "EG_close_2".to_owned(),
        room_name: fix1.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }));
    let svc2 = rec_svc.clone();
    let h2 = host1.clone();
    let start_task = tokio::spawn(async move { svc2.start(&h2, fix1.meeting_id).await });
    gate.wait_entered().await;

    let rec2 = latest_recording_id(&db.pool, fix1.meeting_id).await;
    fix1.service
        .end_meeting(&host1, fix1.meeting_id)
        .await
        .unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec2).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MeetingEnded)
        )
    );

    gate.release();
    let started = start_task.await.unwrap().unwrap();
    assert_eq!(started.status, RecordingStatus::Stopping);
    assert_eq!(started.end_reason, Some(RecordingEndReason::MeetingEnded));
    assert_eq!(
        fake.take_calls(),
        vec![
            EgressCall::Start {
                room: fix1.room_name.clone(),
                storage_key: storage_key_of(fix1.org_id, rec2),
            },
            EgressCall::Stop {
                egress_id: "EG_close_2".to_owned(),
            },
        ]
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec2)
        .execute(&db.pool)
        .await
        .unwrap();

    // 3. Close through `end_meeting_now_in_tx` (via `MeetingsConferenceProvisioner::cancel` on a
    //    live scheduled meeting) while `egress.start` is blocked.
    let fix3 = setup_live_meeting(&db.pool, false).await;
    let host3 = caller(fix3.org_id, fix3.host_id, OrgRole::Member);
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(EgressJob {
        egress_id: "EG_cancel_3".to_owned(),
        room_name: fix3.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }));
    let svc3 = rec_svc.clone();
    let start_task = tokio::spawn(async move { svc3.start(&host3, fix3.meeting_id).await });
    gate.wait_entered().await;

    let rec3 = latest_recording_id(&db.pool, fix3.meeting_id).await;
    let prov = MeetingsConferenceProvisioner::new(db.pool.clone(), "https://app.test");
    prov.cancel(fix3.org_id, fix3.meeting_id).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec3).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MeetingEnded)
        )
    );

    gate.release();
    let started = start_task.await.unwrap().unwrap();
    assert_eq!(started.status, RecordingStatus::Stopping);
    assert_eq!(started.end_reason, Some(RecordingEndReason::MeetingEnded));
    assert_eq!(
        fake.take_calls(),
        vec![
            EgressCall::Start {
                room: fix3.room_name.clone(),
                storage_key: storage_key_of(fix3.org_id, rec3),
            },
            EgressCall::Stop {
                egress_id: "EG_cancel_3".to_owned(),
            },
        ]
    );

    db.finish().await;
}

#[tokio::test]
async fn race_row_rebound_while_start_blocked_stops_answered_job_and_owner_row_keeps_job() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let fake = crate::recordings_support::FakeEgressPlane::new();
    let rec_svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        RecordingWakes::new(None),
    );

    // 1. The row bound ANOTHER id while `egress.start` was blocked: the answered job belongs to no
    //    row we track, so it is stopped after the commit and the row keeps its id.
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(EgressJob {
        egress_id: "EG_answered_1".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }));
    let svc1 = rec_svc.clone();
    let h1 = host_c.clone();
    let start_task = tokio::spawn(async move { svc1.start(&h1, fix.meeting_id).await });
    tokio::time::timeout(Duration::from_secs(10), gate.wait_entered())
        .await
        .expect("egress.start must reach the gate");

    let rec1 = latest_recording_id(&db.pool, fix.meeting_id).await;
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_rebound_1' WHERE id = $1")
        .bind(rec1)
        .execute(&db.pool)
        .await
        .unwrap();

    gate.release();
    let started = start_task.await.unwrap().unwrap();
    assert_eq!(started.id, rec1);
    assert_eq!(started.status, RecordingStatus::Starting);
    assert_eq!(
        egress_id_of(&db.pool, rec1).await.as_deref(),
        Some("EG_rebound_1")
    );
    assert_eq!(
        fake.take_calls(),
        vec![
            EgressCall::Start {
                room: fix.room_name.clone(),
                storage_key: storage_key_of(fix.org_id, rec1),
            },
            EgressCall::Stop {
                egress_id: "EG_answered_1".to_owned(),
            },
        ]
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec1)
        .execute(&db.pool)
        .await
        .unwrap();

    // 2. The answered id belongs to ANOTHER recording row (already finished, but still owning its
    //    `egress_id`): that row owns the job, so nothing is stopped and the starting row keeps
    //    its own id, null or not. The row is not active, so a second `start` is allowed.
    let other_fix = setup_live_meeting(&db.pool, false).await;
    let owner_rec = create_recording_in_status(
        &db.pool,
        other_fix.org_id,
        other_fix.meeting_id,
        other_fix.session_number,
        &other_fix.room_name,
        Some(other_fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_answered_2' WHERE id = $1")
        .bind(owner_rec)
        .execute(&db.pool)
        .await
        .unwrap();

    for own_id in [None, Some("EG_own_2")] {
        let mut gate = fake.push_start_gate();
        fake.push_start_answer(Ok(EgressJob {
            egress_id: "EG_answered_2".to_owned(),
            room_name: fix.room_name.clone(),
            requested_key: None,
            status: EgressStatus::Active,
            file: None,
        }));
        let svc2 = rec_svc.clone();
        let h2 = host_c.clone();
        let start_task = tokio::spawn(async move { svc2.start(&h2, fix.meeting_id).await });
        tokio::time::timeout(Duration::from_secs(10), gate.wait_entered())
            .await
            .expect("egress.start must reach the gate");

        let rec2 = latest_recording_id(&db.pool, fix.meeting_id).await;
        sqlx::query("UPDATE meeting_recordings SET egress_id = $2 WHERE id = $1")
            .bind(rec2)
            .bind(own_id)
            .execute(&db.pool)
            .await
            .unwrap();

        gate.release();
        let started2 = start_task.await.unwrap().unwrap();
        assert_eq!(started2.status, RecordingStatus::Starting);
        assert_eq!(
            egress_id_of(&db.pool, started2.id).await.as_deref(),
            own_id,
            "the row must not steal the other row's id"
        );
        assert_eq!(
            egress_id_of(&db.pool, owner_rec).await.as_deref(),
            Some("EG_answered_2")
        );
        assert_eq!(
            fake.take_calls(),
            vec![EgressCall::Start {
                room: fix.room_name.clone(),
                storage_key: storage_key_of(fix.org_id, started2.id),
            }],
            "a job owned by another row must not be stopped"
        );
        sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
            .bind(rec2)
            .execute(&db.pool)
            .await
            .unwrap();
    }

    db.finish().await;
}

#[tokio::test]
async fn race_concurrent_starts_dropped_future_and_ambiguous_after_webhook() {
    let db = TestDb::new().await;
    let fix1 = setup_live_meeting(&db.pool, false).await;
    let fix2 = setup_live_meeting(&db.pool, false).await;
    let host1 = caller(fix1.org_id, fix1.host_id, OrgRole::Member);
    let host2 = caller(fix2.org_id, fix2.host_id, OrgRole::Member);

    let fake = crate::recordings_support::FakeEgressPlane::new();
    let wakes = RecordingWakes::new(None);
    let rec_svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        wakes.clone(),
    );

    // 1. Two concurrent `start`s on two meetings -> one wins, the other gets `RecordingBusy`.
    let (res1, res2) = tokio::join!(
        rec_svc.start(&host1, fix1.meeting_id),
        rec_svc.start(&host2, fix2.meeting_id)
    );
    let winner = match (res1, res2) {
        (Ok(w), Err(e)) | (Err(e), Ok(w)) => {
            assert_err_code(e, ErrorCode::RecordingBusy, 503);
            w
        }
        other => panic!("expected one win and one RecordingBusy, got {other:?}"),
    };
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(winner.id)
        .execute(&db.pool)
        .await
        .unwrap();
    let _ = fake.take_calls();

    // 2. Dropped `start` future while `egress.start` blocks on a gate -> TX 2 STILL runs!
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Ok(EgressJob {
        egress_id: "EG_dropped_1".to_owned(),
        room_name: fix1.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }));
    let outbox_wake = Arc::new(Notify::new());
    let wakes_drop = RecordingWakes::new(Some(Arc::clone(&outbox_wake)));
    let rec_svc_drop = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        wakes_drop,
    );
    {
        let mut fut = Box::pin(rec_svc_drop.start(&host1, fix1.meeting_id));
        tokio::select! {
            _ = &mut fut => panic!("start should be blocked on gate"),
            () = gate.wait_entered() => {}
        }
        // Dropping `fut` here simulates client disconnect.
    }
    let rec_drop = latest_recording_id(&db.pool, fix1.meeting_id).await;
    // Consume TX 1's wake permit before opening the gate so the next `notified()` waits for TX 2.
    outbox_wake.notified().await;
    let notified = outbox_wake.notified();
    gate.release();
    notified.await;
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_drop).await,
        (RecordingStatus::Recording, None)
    );
    assert_eq!(
        egress_id_of(&db.pool, rec_drop).await.as_deref(),
        Some("EG_dropped_1")
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_drop)
        .execute(&db.pool)
        .await
        .unwrap();

    // 3. Ambiguous error (`Timeout`) after webhook moved the row to `recording` -> stays `recording`
    //    and `start` returns `Ok(recording_row)`.
    let mut gate = fake.push_start_gate();
    fake.push_start_answer(Err(MediaError::Timeout));
    let svc3 = rec_svc.clone();
    let h3 = host1.clone();
    let start_task = tokio::spawn(async move { svc3.start(&h3, fix1.meeting_id).await });
    gate.wait_entered().await;

    let rec_amb = latest_recording_id(&db.pool, fix1.meeting_id).await;
    let hook = serde_json::to_vec(&json!({
        "id": "evt_ambig_recording",
        "event": "egress_started",
        "egressInfo": {
            "egressId": "EG_amb_rec",
            "roomName": fix1.room_name,
            "status": "EGRESS_ACTIVE",
            "roomComposite": {
                "fileOutputs": [{ "filepath": storage_key_of(fix1.org_id, rec_amb) }]
            }
        }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &hook).await.unwrap();

    gate.release();
    let ok_rec = start_task.await.unwrap().unwrap();
    assert_eq!(ok_rec.status, RecordingStatus::Recording);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_amb).await,
        (RecordingStatus::Recording, None)
    );

    db.finish().await;
}

#[tokio::test]
async fn start_guards_in_order_flag_off_and_quota_rollback() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let member_id = insert_member(&db.pool, fix.org_id, "Member", OrgRole::Member).await;
    let member_c = caller(fix.org_id, member_id, OrgRole::Member);
    let outsider_admin = insert_member(&db.pool, fix.org_id, "Admin", OrgRole::Admin).await;
    let outsider_c = caller(fix.org_id, outsider_admin, OrgRole::Admin);

    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            achilles_meetings::AddParticipantsInput {
                user_ids: vec![member_id.to_string()],
            },
        )
        .await
        .unwrap();

    let fake = crate::recordings_support::FakeEgressPlane::new();
    let cfg_on = RecordingConfig {
        egress_enabled: true,
        org_quota_bytes: 5_000,
    };
    let cfg_off = RecordingConfig {
        egress_enabled: false,
        org_quota_bytes: 5_000,
    };

    // 1. No egress plane -> Unavailable (even for non-participant).
    let no_egress =
        make_recording_service(db.pool.clone(), None, &cfg_on, RecordingWakes::new(None));
    assert_err_code(
        no_egress
            .start(&outsider_c, fix.meeting_id)
            .await
            .unwrap_err(),
        ErrorCode::Unavailable,
        503,
    );

    // 2. Flag off -> Unavailable (even for non-participant).
    let flag_off = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &cfg_off,
        RecordingWakes::new(None),
    );
    assert_err_code(
        flag_off
            .start(&outsider_c, fix.meeting_id)
            .await
            .unwrap_err(),
        ErrorCode::Unavailable,
        503,
    );

    let svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &cfg_on,
        RecordingWakes::new(None),
    );

    // 3. Not a participant (including org admin outside meeting) -> NotFound.
    assert_err_code(
        svc.start(&outsider_c, fix.meeting_id).await.unwrap_err(),
        ErrorCode::NotFound,
        404,
    );

    // 4. Not the host -> PermissionDenied.
    assert_err_code(
        svc.start(&member_c, fix.meeting_id).await.unwrap_err(),
        ErrorCode::PermissionDenied,
        403,
    );

    // 5. Call meeting -> Conflict (`call_meeting_conflict`).
    let dm = insert_dm(&db.pool, fix.org_id, fix.host_id, member_id).await;
    let call_svc = make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let started_call = call_svc
        .start_call(
            &host_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    assert_err_code(
        svc.start(&host_c, started_call.call.snapshot.meeting_id)
            .await
            .unwrap_err(),
        ErrorCode::Conflict,
        409,
    );

    // 6. Ended meeting -> MeetingEnded.
    let instant = fix
        .service
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Instant".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    fix.service
        .end_meeting(&host_c, instant.meeting.id)
        .await
        .unwrap();
    assert_err_code(
        svc.start(&host_c, instant.meeting.id).await.unwrap_err(),
        ErrorCode::MeetingEnded,
        409,
    );

    // 7. Idle (not live) meeting -> MeetingNotLive.
    let idle = fix
        .service
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Idle".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    assert_err_code(
        svc.start(&host_c, idle.meeting.id).await.unwrap_err(),
        ErrorCode::MeetingNotLive,
        409,
    );

    // 8. Same meeting already has active recording -> RecordingAlreadyActive.
    let active_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    assert_err_code(
        svc.start(&host_c, fix.meeting_id).await.unwrap_err(),
        ErrorCode::RecordingAlreadyActive,
        409,
    );

    // 9. Another meeting holds the active recording lock -> RecordingBusy.
    let fix2 = setup_live_meeting(&db.pool, false).await;
    let host2 = caller(fix2.org_id, fix2.host_id, OrgRole::Member);
    assert_err_code(
        svc.start(&host2, fix2.meeting_id).await.unwrap_err(),
        ErrorCode::RecordingBusy,
        503,
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(active_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // 10. Quota reached (`>= quota`): `failed` rows do NOT count, `processing` + `ready` DO count,
    //     and refusal rolls back row, outbox event, and audit log.
    let failed_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Failed,
    )
    .await;
    sqlx::query("UPDATE meeting_recordings SET size_bytes = 999999 WHERE id = $1")
        .bind(failed_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // `processing` (2048) + `ready` (2952) == 5000 == quota.
    let proc_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let ready_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Ready,
    )
    .await;
    sqlx::query("UPDATE meeting_recordings SET size_bytes = 2952 WHERE id = $1")
        .bind(ready_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let count_recs_before: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recordings")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    let count_outbox_before: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    let count_audit_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE action = 'meeting.recording_started'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();

    assert_err_code(
        svc.start(&host_c, fix.meeting_id).await.unwrap_err(),
        ErrorCode::RecordingStorageLimitReached,
        409,
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM meeting_recordings")
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        count_recs_before
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM outbox_events")
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        count_outbox_before
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM audit_logs WHERE action = 'meeting.recording_started'"
        )
        .fetch_one(&db.pool)
        .await
        .unwrap(),
        count_audit_before
    );
    assert!(fake.take_calls().is_empty());

    // Lower `ready` by 1 byte (`2048 + 2951 = 4999 < 5000`) -> start succeeds and writes audit.
    sqlx::query("UPDATE meeting_recordings SET size_bytes = 2951 WHERE id = $1")
        .bind(ready_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let _ = proc_id;
    let started = svc.start(&host_c, fix.meeting_id).await.unwrap();
    assert_eq!(started.status, RecordingStatus::Recording);

    let audit_row = sqlx::query(
        "SELECT object_type, object_id, metadata \
         FROM audit_logs \
         WHERE action = 'meeting.recording_started' AND object_id = $1",
    )
    .bind(started.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        audit_row
            .try_get::<Option<String>, _>("object_type")
            .unwrap()
            .as_deref(),
        Some("meeting_recording")
    );
    assert_eq!(
        audit_row.try_get::<Option<Uuid>, _>("object_id").unwrap(),
        Some(started.id)
    );
    let meta: Value = audit_row.try_get("metadata").unwrap();
    assert_eq!(
        meta,
        json!({
            "meetingId": fix.meeting_id.hyphenated().to_string(),
            "sessionNumber": started.session_number,
        })
    );

    db.finish().await;
}

#[tokio::test]
async fn stop_guards_in_order_idempotency_flag_off_and_egress_failure() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let member_id = insert_member(&db.pool, fix.org_id, "Member", OrgRole::Member).await;
    let member_c = caller(fix.org_id, member_id, OrgRole::Member);
    let outsider_admin = insert_member(&db.pool, fix.org_id, "Admin", OrgRole::Admin).await;
    let outsider_c = caller(fix.org_id, outsider_admin, OrgRole::Admin);

    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            achilles_meetings::AddParticipantsInput {
                user_ids: vec![member_id.to_string()],
            },
        )
        .await
        .unwrap();

    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_stop_test' WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let fake = crate::recordings_support::FakeEgressPlane::new();
    let cfg_off = RecordingConfig {
        egress_enabled: false,
        org_quota_bytes: 53_687_091_200,
    };

    // 1. No egress plane: the row's recorder is looked at after the access checks, so only the
    // host learns that the plane is missing.
    let no_egress =
        make_recording_service(db.pool.clone(), None, &cfg_off, RecordingWakes::new(None));
    for (who, code, status) in [
        (&host_c, ErrorCode::Unavailable, 503),
        (&outsider_c, ErrorCode::NotFound, 404),
        (&member_c, ErrorCode::PermissionDenied, 403),
    ] {
        assert_err_code(
            no_egress
                .stop(who, fix.meeting_id, rec_id)
                .await
                .unwrap_err(),
            code,
            status,
        );
    }

    let wakes_off = RecordingWakes::new(None);
    let svc_off = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &cfg_off,
        wakes_off.clone(),
    );

    // 2. Not a participant (including org admin outside meeting) -> NotFound.
    assert_err_code(
        svc_off
            .stop(&outsider_c, fix.meeting_id, rec_id)
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );

    // 3. Not the host -> PermissionDenied.
    assert_err_code(
        svc_off
            .stop(&member_c, fix.meeting_id, rec_id)
            .await
            .unwrap_err(),
        ErrorCode::PermissionDenied,
        403,
    );

    // 4. Call meeting -> Conflict.
    let dm = insert_dm(&db.pool, fix.org_id, fix.host_id, member_id).await;
    let call_svc = make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let started_call = call_svc
        .start_call(
            &host_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    assert_err_code(
        svc_off
            .stop(&host_c, started_call.call.snapshot.meeting_id, rec_id)
            .await
            .unwrap_err(),
        ErrorCode::Conflict,
        409,
    );

    // 5. Recording not of this meeting / missing -> NotFound.
    let other_fix = setup_live_meeting(&db.pool, false).await;
    let other_host = caller(other_fix.org_id, other_fix.host_id, OrgRole::Member);
    assert_err_code(
        svc_off
            .stop(&other_host, other_fix.meeting_id, rec_id)
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );
    assert_err_code(
        svc_off
            .stop(&host_c, fix.meeting_id, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );

    // 6. Flag off -> stop STILL works! And idempotent second stop writes only 1 audit + 1 event.
    //    Also test `egress.stop` failing on first stop -> still succeeds and wakes reconcile.
    fake.push_stop_answer(Err(MediaError::Upstream(500)));
    let reconcile_wake = wakes_off.reconcile.notified();
    let events_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events \
         WHERE payload->>'recordingId' = $1 AND target_user_id = $2",
    )
    .bind(rec_id.hyphenated().to_string())
    .bind(fix.host_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();

    let stopped1 = svc_off.stop(&host_c, fix.meeting_id, rec_id).await.unwrap();
    assert_eq!(stopped1.status, RecordingStatus::Stopping);
    assert_eq!(stopped1.end_reason, Some(RecordingEndReason::HostStopped));
    tokio::time::timeout(Duration::from_secs(5), reconcile_wake)
        .await
        .expect("failed egress.stop must wake reconcile");

    let stopped2 = svc_off.stop(&host_c, fix.meeting_id, rec_id).await.unwrap();
    assert_eq!(stopped2.status, RecordingStatus::Stopping);

    let events_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events \
         WHERE payload->>'recordingId' = $1 AND target_user_id = $2",
    )
    .bind(rec_id.hyphenated().to_string())
    .bind(fix.host_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(events_after, events_before + 1);

    let stop_audits: Vec<(Option<String>, Option<Uuid>, Value)> = sqlx::query_as(
        "SELECT object_type, object_id, metadata \
         FROM audit_logs \
         WHERE action = 'meeting.recording_stopped' AND object_id = $1",
    )
    .bind(rec_id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(stop_audits.len(), 1);
    assert_eq!(stop_audits[0].0.as_deref(), Some("meeting_recording"));
    assert_eq!(stop_audits[0].1, Some(rec_id));
    assert_eq!(
        stop_audits[0].2,
        json!({
            "meetingId": fix.meeting_id.hyphenated().to_string(),
            "sessionNumber": fix.session_number,
        })
    );
    assert_eq!(
        fake.take_calls(),
        vec![
            EgressCall::Stop {
                egress_id: "EG_stop_test".to_owned(),
            },
            EgressCall::Stop {
                egress_id: "EG_stop_test".to_owned(),
            },
        ]
    );

    // 7. Scheduled meeting returned to idle -> stop still succeeds on its stopping recording.
    fix.service
        .end_meeting(&host_c, fix.meeting_id)
        .await
        .unwrap();
    let stopped_idle = svc_off.stop(&host_c, fix.meeting_id, rec_id).await.unwrap();
    assert_eq!(stopped_idle.status, RecordingStatus::Stopping);

    // 8. `processing`, `ready`, `failed` -> RecordingNotActive.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();
    for terminal_status in [
        RecordingStatus::Processing,
        RecordingStatus::Ready,
        RecordingStatus::Failed,
    ] {
        let tid = create_recording_in_status(
            &db.pool,
            other_fix.org_id,
            other_fix.meeting_id,
            other_fix.session_number,
            &other_fix.room_name,
            Some(other_fix.host_id),
            terminal_status,
        )
        .await;
        assert_err_code(
            svc_off
                .stop(&other_host, other_fix.meeting_id, tid)
                .await
                .unwrap_err(),
            ErrorCode::RecordingNotActive,
            409,
        );
    }

    // 9. Ended meeting: the recording's own status answers, never `meeting_ended`.
    let instant = fix
        .service
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Instant".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    fix.service
        .end_meeting(&host_c, instant.meeting.id)
        .await
        .unwrap();
    let ended_rec = create_recording_in_status(
        &db.pool,
        fix.org_id,
        instant.meeting.id,
        1,
        "ended-room",
        Some(fix.host_id),
        RecordingStatus::Stopping,
    )
    .await;
    let stopped_ended = svc_off
        .stop(&host_c, instant.meeting.id, ended_rec)
        .await
        .unwrap();
    assert_eq!(stopped_ended.status, RecordingStatus::Stopping);

    db.finish().await;
}

#[tokio::test]
async fn start_refusal_vs_ambiguous_http_classes_and_invalid_egress_ids() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);

    let fake = crate::recordings_support::FakeEgressPlane::new();
    let wakes = RecordingWakes::new(None);
    let svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        wakes,
    );

    // Certain refusals: NotFound and 4xx except 408/429 -> straight to `failed(start_timeout)`,
    // freeing the active lock immediately and returning `UpstreamFailed`.
    for refusal in [
        MediaError::NotFound,
        MediaError::Upstream(400),
        MediaError::Upstream(403),
        MediaError::Upstream(404),
        MediaError::Upstream(422),
    ] {
        fake.push_start_answer(Err(refusal));
        let err = svc.start(&host_c, fix.meeting_id).await.unwrap_err();
        assert_err_code(err, ErrorCode::UpstreamFailed, 502);
        let rec_id = latest_recording_id(&db.pool, fix.meeting_id).await;
        assert_eq!(
            recording_status_and_reason(&db.pool, rec_id).await,
            (
                RecordingStatus::Failed,
                Some(RecordingEndReason::StartTimeout)
            )
        );
    }

    // Ambiguous errors: move `starting` -> `stopping(start_timeout)`, keep lock, wake reconcile,
    // and return Timeout / Unavailable (429, 503) / UpstreamFailed (408, 5xx, Transport, bad id).
    for (answer, expected_code, expected_status) in [
        (Err(MediaError::Timeout), ErrorCode::Timeout, 504),
        (Err(MediaError::Upstream(429)), ErrorCode::Unavailable, 503),
        (Err(MediaError::Upstream(503)), ErrorCode::Unavailable, 503),
        (
            Err(MediaError::Upstream(408)),
            ErrorCode::UpstreamFailed,
            502,
        ),
        (
            Err(MediaError::Upstream(500)),
            ErrorCode::UpstreamFailed,
            502,
        ),
        (
            Err(MediaError::Upstream(502)),
            ErrorCode::UpstreamFailed,
            502,
        ),
        (
            Err(MediaError::Transport("eof".to_owned())),
            ErrorCode::UpstreamFailed,
            502,
        ),
        (
            Ok(EgressJob {
                egress_id: String::new(),
                room_name: fix.room_name.clone(),
                requested_key: None,
                status: EgressStatus::Active,
                file: None,
            }),
            ErrorCode::UpstreamFailed,
            502,
        ),
        (
            Ok(EgressJob {
                egress_id: "x".repeat(129),
                room_name: fix.room_name.clone(),
                requested_key: None,
                status: EgressStatus::Active,
                file: None,
            }),
            ErrorCode::UpstreamFailed,
            502,
        ),
    ] {
        fake.push_start_answer(answer);
        let err = svc.start(&host_c, fix.meeting_id).await.unwrap_err();
        assert_err_code(err, expected_code, expected_status);
        let rec_id = latest_recording_id(&db.pool, fix.meeting_id).await;
        assert_eq!(
            recording_status_and_reason(&db.pool, rec_id).await,
            (
                RecordingStatus::Stopping,
                Some(RecordingEndReason::StartTimeout)
            )
        );
        assert_eq!(egress_id_of(&db.pool, rec_id).await, None);
        // Clean up active lock before next case.
        sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
            .bind(rec_id)
            .execute(&db.pool)
            .await
            .unwrap();
    }

    db.finish().await;
}

#[tokio::test]
async fn close_meeting_and_end_meeting_now_handle_scheduled_instant_call_and_idle() {
    let db = TestDb::new().await;
    let fake_media = FakeMediaPlane::new();
    let fix: RecordingFixture = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);

    // 1. Reaper `close_meeting_in_tx` on scheduled meeting back to idle stops active recording.
    let rec_sched = create_recording_in_status(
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
        "UPDATE meetings SET started_at = now() - interval '65 seconds', empty_since = now() - interval '65 seconds' WHERE id = $1",
    )
    .bind(fix.meeting_id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE scheduled_jobs SET run_at = now() WHERE org_id = $1 AND kind = $2 AND status = 'pending'")
        .bind(fix.org_id)
        .bind(KIND_REAP)
        .execute(&db.pool)
        .await
        .unwrap();
    let registry = register_job_handlers(
        JobRegistry::new(),
        Some(Arc::clone(&fake_media) as Arc<dyn MediaPlane>),
    )
    .unwrap();
    let report = run_due_jobs_for_org(&db.pool, &registry, fix.org_id, Some(KIND_REAP), 0, 10)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_sched).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MeetingEnded)
        )
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_sched)
        .execute(&db.pool)
        .await
        .unwrap();

    // 2. Instant meeting closed via `end_meeting` -> `close_meeting_in_tx` stops active recording.
    let instant = fix
        .service
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Instant Close".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let joined_inst = fix
        .service
        .join_meeting(&host_c, instant.meeting.id)
        .await
        .unwrap();
    let rec_inst = create_recording_in_status(
        &db.pool,
        fix.org_id,
        instant.meeting.id,
        1,
        &joined_inst.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;
    fix.service
        .end_meeting(&host_c, instant.meeting.id)
        .await
        .unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_inst).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MeetingEnded)
        )
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_inst)
        .execute(&db.pool)
        .await
        .unwrap();

    // 3. Call closes cleanly via `close_meeting_in_tx` with no recording.
    let peer = insert_member(&db.pool, fix.org_id, "Peer", OrgRole::Member).await;
    let dm = insert_dm(&db.pool, fix.org_id, fix.host_id, peer).await;
    let call_svc = make_call_service(db.pool.clone(), Some(fake_media as Arc<dyn MediaPlane>));
    let started_call = call_svc
        .start_call(
            &host_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    call_svc
        .cancel(&host_c, started_call.call.snapshot.id)
        .await
        .unwrap();

    // 4. `end_meeting_now_in_tx` idle branch leaves recordings untouched.
    let idle = fix
        .service
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Idle Cancel".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let prov = MeetingsConferenceProvisioner::new(db.pool.clone(), "https://app.test");
    prov.cancel(fix.org_id, idle.meeting.id).await.unwrap();

    let _ = (
        insert_starting as fn(_, _) -> _,
        to_recording,
        to_stopping,
        to_processing,
        to_failed,
        to_ready,
        NewRecording {
            id: Uuid::nil(),
            org_id: Uuid::nil(),
            meeting_id: Uuid::nil(),
            session_number: 1,
            livekit_room_name: String::new(),
            started_by: None,
        },
        ProcessingInput {
            size_bytes: 1,
            duration_seconds: None,
            reason_if_unset: RecordingEndReason::EgressInterrupted,
        },
        ReasonRule::KeepFirst,
        insert_org,
    );

    db.finish().await;
}
