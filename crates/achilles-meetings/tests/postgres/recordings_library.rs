//! PostgreSQL tests for recording library routes (list, download, delete), stop contract fixes,
//! and `activeRecording`.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_meetings::calls::{CallMediaKind, StartCallInput};
use achilles_meetings::{
    AddParticipantsInput, CreateMeetingInput, EgressPlane, MediaPlane, MeetingError,
    RecordingEndReason, RecordingStatus, RecordingWakes,
};
use uuid::Uuid;

use crate::calls_service::{insert_dm, make_call_service};
use crate::pg::TestDb;
use crate::recordings_support::{
    FakeEgressPlane, create_recording_in_status, default_recording_config, make_recording_service,
    setup_live_meeting,
};
use crate::support::{FakeMediaPlane, caller, insert_member};

fn assert_err_code(err: MeetingError, expected: ErrorCode, expected_status: u16) {
    let api = ApiError::from(err);
    assert_eq!(api.code(), expected);
    assert_eq!(api.status(), expected_status);
}

#[tokio::test]
async fn stop_checks_recording_before_host_and_keeps_call_order() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let other_fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let member_id = insert_member(&db.pool, fix.org_id, "Member", OrgRole::Member).await;
    let member_c = caller(fix.org_id, member_id, OrgRole::Member);
    let outsider_id = insert_member(&db.pool, fix.org_id, "Outsider", OrgRole::Admin).await;
    let outsider_c = caller(fix.org_id, outsider_id, OrgRole::Admin);

    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            AddParticipantsInput {
                user_ids: vec![member_id.to_string()],
            },
        )
        .await
        .unwrap();

    let other_rec_id = create_recording_in_status(
        &db.pool,
        other_fix.org_id,
        other_fix.meeting_id,
        other_fix.session_number,
        &other_fix.room_name,
        Some(other_fix.host_id),
        RecordingStatus::Ready,
    )
    .await;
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

    let fake = FakeEgressPlane::new();
    let svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        RecordingWakes::new(None),
    );

    // Non-host participant stopping a missing recording or another meeting's recording gets 404
    // before the host check runs.
    assert_err_code(
        svc.stop(&member_c, fix.meeting_id, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );
    assert_err_code(
        svc.stop(&member_c, fix.meeting_id, other_rec_id)
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );

    // Non-host participant stopping a recording in this meeting gets 403.
    assert_err_code(
        svc.stop(&member_c, fix.meeting_id, rec_id)
            .await
            .unwrap_err(),
        ErrorCode::PermissionDenied,
        403,
    );

    // Call meetings check the call and host role before looking for a recording:
    // outsider -> 404, non-host participant -> 403, host -> 409.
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
    let call_meeting_id = started_call.call.snapshot.meeting_id;

    assert_err_code(
        svc.stop(&outsider_c, call_meeting_id, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );
    assert_err_code(
        svc.stop(&member_c, call_meeting_id, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::PermissionDenied,
        403,
    );
    assert_err_code(
        svc.stop(&host_c, call_meeting_id, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::Conflict,
        409,
    );

    db.finish().await;
}

#[tokio::test]
async fn stop_on_ended_meeting_never_returns_meeting_ended() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);

    let instant = fix
        .service
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Ended Recording".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let joined = fix
        .service
        .join_meeting(&host_c, instant.meeting.id)
        .await
        .unwrap();
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        instant.meeting.id,
        1,
        &joined.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;

    fix.service
        .end_meeting(&host_c, instant.meeting.id)
        .await
        .unwrap();

    let fake = FakeEgressPlane::new();
    let svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        RecordingWakes::new(None),
    );

    // Stopping a `stopping` recording on an ended meeting succeeds idempotently (200).
    let stopped = svc.stop(&host_c, instant.meeting.id, rec_id).await.unwrap();
    assert_eq!(stopped.status, RecordingStatus::Stopping);
    assert_eq!(stopped.end_reason, Some(RecordingEndReason::MeetingEnded));

    // Delete active row before creating terminal rows in the ended meeting.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // `processing`, `ready`, and `failed` on an ended meeting answer `recording_not_active`,
    // never `meeting_ended`.
    for terminal_status in [
        RecordingStatus::Processing,
        RecordingStatus::Ready,
        RecordingStatus::Failed,
    ] {
        let tid = create_recording_in_status(
            &db.pool,
            fix.org_id,
            instant.meeting.id,
            1,
            &joined.room_name,
            Some(fix.host_id),
            terminal_status,
        )
        .await;
        assert_err_code(
            svc.stop(&host_c, instant.meeting.id, tid)
                .await
                .unwrap_err(),
            ErrorCode::RecordingNotActive,
            409,
        );
    }

    db.finish().await;
}
