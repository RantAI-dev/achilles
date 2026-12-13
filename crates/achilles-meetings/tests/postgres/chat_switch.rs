//! PostgreSQL tests for the host's chat switch (`is_chat_enabled`): authorization, persistence
//! across sessions, audit metadata, targeted `meeting.settings_changed` frames, and no-op repeats.

use std::collections::BTreeSet;
use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_meetings::{
    CreateMeetingInput, MediaPlane, MeetingError, SendMeetingMessageInput,
    UpdateMeetingSettingsInput,
};
use achilles_message::MessageListParams;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

#[tokio::test]
async fn chat_switch_controls_send_writes_audit_and_frames_once_per_change_and_persists() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let alice_c = caller(org, alice, OrgRole::Member);

    let created = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Switch".to_owned(),
                participant_ids: vec![alice.to_string(), bob.to_string()],
                is_lobby_enabled: true,
            },
        )
        .await
        .unwrap();
    assert!(created.meeting.is_chat_enabled);
    let mid = created.meeting.id;

    // Kick bob so we cover all admission states (host admitted, alice pending, bob rejected).
    svc.kick_participant(&host_c, mid, bob).await.unwrap();

    // Non-host cannot flip the switch.
    assert!(matches!(
        svc.update_settings(
            &alice_c,
            mid,
            UpdateMeetingSettingsInput {
                is_locked: None,
                is_lobby_enabled: None,
                is_chat_enabled: Some(false),
            }
        )
        .await,
        Err(MeetingError::PermissionDenied)
    ));

    // Repeating the current value (true) is a no-op: no audit row, no settings_changed frame.
    let repeat_true = svc
        .update_settings(
            &host_c,
            mid,
            UpdateMeetingSettingsInput {
                is_locked: None,
                is_lobby_enabled: None,
                is_chat_enabled: Some(true),
            },
        )
        .await
        .unwrap();
    assert!(repeat_true.meeting.is_chat_enabled);
    let audit_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE action = 'meeting.chat_setting_changed' AND object_id = $1",
    )
    .bind(mid)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(audit_count, 0);
    let frame_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE event_type = 'meeting.settings_changed' AND aggregate_id = $1",
    )
    .bind(mid)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(frame_count, 0);

    // Host disables chat (`true -> false`).
    let disabled = svc
        .update_settings(
            &host_c,
            mid,
            UpdateMeetingSettingsInput {
                is_locked: None,
                is_lobby_enabled: Some(false),
                is_chat_enabled: Some(false),
            },
        )
        .await
        .unwrap();
    assert!(!disabled.meeting.is_chat_enabled);

    let audits: Vec<(String, Option<Uuid>, String, Value)> = sqlx::query_as(
        "SELECT object_type, object_id, outcome, metadata \
         FROM audit_logs \
         WHERE action = 'meeting.chat_setting_changed' AND object_id = $1",
    )
    .bind(mid)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0].0, "meeting");
    assert_eq!(audits[0].1, Some(mid));
    assert_eq!(audits[0].2, "succeeded");
    assert_eq!(audits[0].3, json!({ "isChatEnabled": false }));

    type FrameRow = (Option<Uuid>, Option<Uuid>, Option<Uuid>, String, Value);
    let frames: Vec<FrameRow> = sqlx::query_as(
        "SELECT org_id, target_org_id, target_user_id, delivery_mode, payload \
         FROM outbox_events \
         WHERE event_type = 'meeting.settings_changed' AND aggregate_id = $1",
    )
    .bind(mid)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(frames.len(), 3, "every participant row gets a frame");
    let mut recipients = BTreeSet::new();
    for (org_id, t_org, t_user, mode, payload) in frames {
        assert_eq!(org_id, Some(org));
        assert_eq!(t_org, Some(org));
        assert_eq!(mode, "targeted");
        assert_eq!(
            payload,
            json!({
                "meetingId": mid.hyphenated().to_string(),
                "isChatEnabled": false,
            })
        );
        recipients.insert(t_user.unwrap());
    }
    assert_eq!(recipients, [host, alice, bob].into_iter().collect());

    // Start session 1, close it, start session 2: `is_chat_enabled` remains false across sessions.
    svc.join_meeting(&host_c, mid).await.unwrap();
    let host_msg = svc
        .send_meeting_message(
            &host_c,
            mid,
            SendMeetingMessageInput {
                body: "host still sends".to_owned(),
                idempotency_key: Some("host-1".to_owned()),
            },
        )
        .await
        .unwrap();
    assert_eq!(host_msg.seq, 1);

    // Admitted alice is refused while chat is disabled, but can still read.
    let err = svc
        .send_meeting_message(
            &alice_c,
            mid,
            SendMeetingMessageInput {
                body: "blocked".to_owned(),
                idempotency_key: Some("alice-1".to_owned()),
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::MeetingChatDisabled), "{err:?}");
    let read = svc
        .list_meeting_messages(&alice_c, mid, &MessageListParams::default())
        .await
        .unwrap();
    assert_eq!(read.data.len(), 1);

    svc.end_meeting(&host_c, mid).await.unwrap();
    let between_sessions = svc.get_meeting(&host_c, mid).await.unwrap();
    assert!(!between_sessions.meeting.is_chat_enabled);

    // Repeat `false` -> no new audit row or frame.
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: None,
            is_chat_enabled: Some(false),
        },
    )
    .await
    .unwrap();
    let audit_count_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE action = 'meeting.chat_setting_changed' AND object_id = $1",
    )
    .bind(mid)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(audit_count_after, 1);

    // Host turns chat back on -> alice can send in session 2.
    svc.join_meeting(&host_c, mid).await.unwrap();
    let enabled = svc
        .update_settings(
            &host_c,
            mid,
            UpdateMeetingSettingsInput {
                is_locked: None,
                is_lobby_enabled: None,
                is_chat_enabled: Some(true),
            },
        )
        .await
        .unwrap();
    assert!(enabled.meeting.is_chat_enabled);
    let alice_ok = svc
        .send_meeting_message(
            &alice_c,
            mid,
            SendMeetingMessageInput {
                body: "now allowed".to_owned(),
                idempotency_key: Some("alice-2".to_owned()),
            },
        )
        .await
        .unwrap();
    assert_eq!(alice_ok.session_number, 2);
    assert_eq!(alice_ok.seq, 2);

    db.finish().await;
}
