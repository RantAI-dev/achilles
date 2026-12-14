//! Shared PostgreSQL fixtures and helpers for recording state and access tests.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_meetings::recordings_for_test::{
    NewRecording, ProcessingInput, ReasonRule, insert_starting, to_failed, to_processing, to_ready,
    to_recording, to_stopping,
};
use achilles_meetings::{
    AdmissionState, CreateMeetingInput, MediaPlane, MeetingError, MeetingService,
    RecordingEndReason, RecordingStatus,
};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

pub struct RecordingFixture {
    pub org_id: Uuid,
    pub host_id: Uuid,
    pub meeting_id: Uuid,
    pub room_name: String,
    pub session_number: i32,
    pub service: MeetingService,
}

pub struct RosterMembers {
    pub admitted: Uuid,
    pub pending: Uuid,
    pub waiting: Uuid,
    pub rejected: Uuid,
}

pub async fn setup_live_meeting(pool: &PgPool, lobby: bool) -> RecordingFixture {
    let org_id = insert_org(pool, "RecordingOrg").await;
    let host_id = insert_member(pool, org_id, "Host", OrgRole::Member).await;
    let media = FakeMediaPlane::new();
    let service = make_service(pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org_id, host_id, OrgRole::Member);

    let detail = service
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Recorded Sync".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: lobby,
            },
        )
        .await
        .unwrap();
    let meeting_id = detail.meeting.id;
    let joined = service.join_meeting(&host_c, meeting_id).await.unwrap();

    let session_number: i32 =
        sqlx::query_scalar("SELECT session_number FROM meetings WHERE id = $1")
            .bind(meeting_id)
            .fetch_one(pool)
            .await
            .unwrap();

    RecordingFixture {
        org_id,
        host_id,
        meeting_id,
        room_name: joined.room_name,
        session_number,
        service,
    }
}

pub async fn add_roster_with_all_states(pool: &PgPool, fix: &RecordingFixture) -> RosterMembers {
    let admitted = insert_member(pool, fix.org_id, "Admitted", OrgRole::Member).await;
    let pending = insert_member(pool, fix.org_id, "Pending", OrgRole::Member).await;
    let waiting = insert_member(pool, fix.org_id, "Waiting", OrgRole::Member).await;
    let rejected = insert_member(pool, fix.org_id, "Rejected", OrgRole::Member).await;

    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            achilles_meetings::AddParticipantsInput {
                user_ids: vec![
                    admitted.to_string(),
                    pending.to_string(),
                    waiting.to_string(),
                    rejected.to_string(),
                ],
            },
        )
        .await
        .unwrap();

    fix.service
        .admit_participant(&host_c, fix.meeting_id, admitted)
        .await
        .unwrap();
    let waiting_c = caller(fix.org_id, waiting, OrgRole::Member);
    assert!(matches!(
        fix.service.join_meeting(&waiting_c, fix.meeting_id).await,
        Err(MeetingError::MeetingNotAdmitted)
    ));
    fix.service
        .deny_participant(&host_c, fix.meeting_id, rejected)
        .await
        .unwrap();

    let states: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT user_id, admission_state FROM meeting_participants WHERE meeting_id = $1",
    )
    .bind(fix.meeting_id)
    .fetch_all(pool)
    .await
    .unwrap();
    for (uid, expected) in [
        (admitted, AdmissionState::Admitted),
        (pending, AdmissionState::Pending),
        (waiting, AdmissionState::Waiting),
        (rejected, AdmissionState::Rejected),
    ] {
        let actual = states
            .iter()
            .find(|(id, _)| *id == uid)
            .map(|(_, st)| st.as_str());
        assert_eq!(actual, Some(expected.as_str()));
    }

    RosterMembers {
        admitted,
        pending,
        waiting,
        rejected,
    }
}

pub async fn insert_ready_blob(pool: &PgPool, org_id: Uuid) -> Uuid {
    let blob_id = Uuid::now_v7();
    let storage_key = format!(
        "egress/{}/blob-{}.mp4",
        org_id.hyphenated(),
        blob_id.hyphenated()
    );
    sqlx::query(
        "INSERT INTO blobs \
             (id, org_id, sha256, size, content_type, filename, status, storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 4096, 'video/mp4', 'recording.mp4', 'ready', $4, now() + interval '1 day', now())",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(vec![1_u8; 32])
    .bind(&storage_key)
    .execute(pool)
    .await
    .unwrap();
    blob_id
}

pub async fn create_recording_in_status(
    pool: &PgPool,
    org_id: Uuid,
    meeting_id: Uuid,
    session_number: i32,
    room_name: &str,
    started_by: Option<Uuid>,
    target: RecordingStatus,
) -> Uuid {
    let id = Uuid::now_v7();
    let blob_id = if target == RecordingStatus::Ready {
        Some(insert_ready_blob(pool, org_id).await)
    } else {
        None
    };

    let mut tx = pool.begin().await.unwrap();
    let inserted = insert_starting(
        &mut tx,
        &NewRecording {
            id,
            org_id,
            meeting_id,
            session_number,
            livekit_room_name: room_name.to_owned(),
            started_by,
        },
    )
    .await
    .unwrap();
    assert!(inserted, "expected insert_starting to succeed");

    match target {
        RecordingStatus::Starting => {}
        RecordingStatus::Recording => {
            assert!(to_recording(&mut tx, id).await.unwrap());
        }
        RecordingStatus::Stopping => {
            assert!(to_recording(&mut tx, id).await.unwrap());
            assert!(
                to_stopping(&mut tx, id, RecordingEndReason::HostStopped)
                    .await
                    .unwrap()
            );
        }
        RecordingStatus::Processing => {
            assert!(to_recording(&mut tx, id).await.unwrap());
            assert!(
                to_processing(
                    &mut tx,
                    id,
                    ProcessingInput {
                        size_bytes: 2048,
                        duration_seconds: Some(12),
                        reason_if_unset: RecordingEndReason::EgressInterrupted,
                    },
                )
                .await
                .unwrap()
            );
        }
        RecordingStatus::Ready => {
            assert!(to_recording(&mut tx, id).await.unwrap());
            assert!(
                to_processing(
                    &mut tx,
                    id,
                    ProcessingInput {
                        size_bytes: 2048,
                        duration_seconds: Some(12),
                        reason_if_unset: RecordingEndReason::HostStopped,
                    },
                )
                .await
                .unwrap()
            );
            assert!(
                to_ready(&mut tx, id, blob_id.unwrap(), 4096, 0)
                    .await
                    .unwrap()
            );
        }
        RecordingStatus::Failed => {
            assert!(
                to_failed(
                    &mut tx,
                    id,
                    RecordingEndReason::EgressLost,
                    ReasonRule::KeepFirst,
                )
                .await
                .unwrap()
            );
        }
    }

    tx.commit().await.unwrap();
    id
}

pub async fn recording_status_and_reason(
    pool: &PgPool,
    recording_id: Uuid,
) -> (RecordingStatus, Option<RecordingEndReason>) {
    let row = sqlx::query("SELECT status, end_reason FROM meeting_recordings WHERE id = $1")
        .bind(recording_id)
        .fetch_one(pool)
        .await
        .unwrap();
    let status_raw: String = row.try_get("status").unwrap();
    let reason_raw: Option<String> = row.try_get("end_reason").unwrap();
    (
        RecordingStatus::parse(&status_raw).unwrap(),
        reason_raw.as_deref().and_then(RecordingEndReason::parse),
    )
}
