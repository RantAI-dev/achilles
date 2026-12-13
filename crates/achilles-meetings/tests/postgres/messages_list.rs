//! PostgreSQL tests for reading meeting messages: session filtering, pagination across session
//! gaps, empty pages, lobby/rejected/removed/other-org/guest access.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_meetings::{
    AddParticipantsInput, CreateMeetingInput, MediaPlane, MeetingError, SendMeetingMessageInput,
    UpdateMeetingSettingsInput,
};
use achilles_message::MessageListParams;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

fn send_input(body: &str, key: &str) -> SendMeetingMessageInput {
    SendMeetingMessageInput {
        body: body.to_owned(),
        idempotency_key: Some(key.to_owned()),
    }
}

#[tokio::test]
async fn list_filters_sessions_paginates_without_empty_cursor_and_enforces_access() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let host = insert_member(&db.pool, org1, "Host", OrgRole::Member).await;
    let alice = insert_member(&db.pool, org1, "Alice", OrgRole::Member).await;
    let lobby_first = insert_member(&db.pool, org1, "LobbyFirst", OrgRole::Member).await;
    let kicked_u = insert_member(&db.pool, org1, "Kicked", OrgRole::Member).await;
    let removed_u = insert_member(&db.pool, org1, "Removed", OrgRole::Member).await;
    let guest_u = insert_member(&db.pool, org1, "Guest", OrgRole::Guest).await;
    let outsider = insert_member(&db.pool, org2, "Outsider", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org1, host, OrgRole::Member);
    let alice_c = caller(org1, alice, OrgRole::Member);
    let lobby_c = caller(org1, lobby_first, OrgRole::Member);
    let kicked_c = caller(org1, kicked_u, OrgRole::Member);
    let removed_c = caller(org1, removed_u, OrgRole::Member);
    let guest_c = caller(org1, guest_u, OrgRole::Guest);
    let outsider_c = caller(org2, outsider, OrgRole::Member);

    let mid = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Session Reads".to_owned(),
                participant_ids: vec![
                    alice.to_string(),
                    kicked_u.to_string(),
                    removed_u.to_string(),
                    guest_u.to_string(),
                ],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;

    // Session 1: host, alice, kicked_u, removed_u, guest_u are admitted. Send 3 messages (seq 1..=3).
    svc.join_meeting(&host_c, mid).await.unwrap();
    for i in 1..=3 {
        svc.send_meeting_message(
            &host_c,
            mid,
            send_input(&format!("s1-{i}"), &format!("s1-{i}")),
        )
        .await
        .unwrap();
    }
    // Guest can send in session 1 as an admitted member.
    let guest_sent = svc
        .send_meeting_message(&guest_c, mid, send_input("guest s1", "g-1"))
        .await
        .unwrap();
    assert_eq!(guest_sent.seq, 4);

    // End session 1, enable lobby, add `lobby_first`, start session 2.
    svc.end_meeting(&host_c, mid).await.unwrap();
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(true),
            is_chat_enabled: None,
        },
    )
    .await
    .unwrap();
    svc.add_participants(
        &host_c,
        mid,
        AddParticipantsInput {
            user_ids: vec![lobby_first.to_string()],
        },
    )
    .await
    .unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();

    // Session 2: only host is admitted (alice stays pending, lobby_first stays pending/waiting).
    // Host sends 4 messages (seq 5..=8) that alice cannot read.
    assert!(matches!(
        svc.join_meeting(&lobby_c, mid).await,
        Err(MeetingError::MeetingNotAdmitted)
    ));
    for i in 5..=8 {
        svc.send_meeting_message(
            &host_c,
            mid,
            send_input(&format!("s2-{i}"), &format!("s2-{i}")),
        )
        .await
        .unwrap();
    }

    // Lobby_first in lobby of their first session gets an empty page (200, no cursor).
    let lobby_page = svc
        .list_meeting_messages(&lobby_c, mid, &MessageListParams::default())
        .await
        .unwrap();
    assert!(lobby_page.data.is_empty());
    assert!(lobby_page.next_cursor.is_none());

    // End session 2, turn lobby off, start session 3: alice is admitted again. Send 2 messages (seq 9, 10).
    svc.end_meeting(&host_c, mid).await.unwrap();
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(false),
            is_chat_enabled: None,
        },
    )
    .await
    .unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.send_meeting_message(&alice_c, mid, send_input("s3-9", "s3-9"))
        .await
        .unwrap();
    svc.send_meeting_message(&host_c, mid, send_input("s3-10", "s3-10"))
        .await
        .unwrap();

    // Host sees all 10 messages.
    let host_all = svc
        .list_meeting_messages(
            &host_c,
            mid,
            &MessageListParams {
                limit: Some("50".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let host_seqs: Vec<i64> = host_all.data.iter().map(|m| m.seq).collect();
    assert_eq!(host_seqs, (1..=10).collect::<Vec<_>>());
    assert!(host_all.next_cursor.is_none());

    // Alice can read sessions 1 and 3: seqs [1, 2, 3, 4, 9, 10].
    // Walk backward with limit=2 from newest page using cursor.
    let p1 = svc
        .list_meeting_messages(
            &alice_c,
            mid,
            &MessageListParams {
                limit: Some("2".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        p1.data.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![9, 10]
    );
    let c1 = p1.next_cursor.expect("page 2 exists");

    let p2 = svc
        .list_meeting_messages(
            &alice_c,
            mid,
            &MessageListParams {
                limit: Some("2".to_owned()),
                cursor: Some(c1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        p2.data.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![3, 4]
    );
    let c2 = p2.next_cursor.expect("page 3 exists");

    let p3 = svc
        .list_meeting_messages(
            &alice_c,
            mid,
            &MessageListParams {
                limit: Some("2".to_owned()),
                cursor: Some(c2),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        p3.data.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![1, 2]
    );
    assert!(p3.next_cursor.is_none());

    // Walk forward with afterSeq=2, limit=3 -> [3, 4, 9] + cursor -> [10] + None.
    let f1 = svc
        .list_meeting_messages(
            &alice_c,
            mid,
            &MessageListParams {
                after_seq: Some("2".to_owned()),
                limit: Some("3".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        f1.data.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![3, 4, 9]
    );
    let fc1 = f1.next_cursor.expect("forward page 2 exists");

    let f2 = svc
        .list_meeting_messages(
            &alice_c,
            mid,
            &MessageListParams {
                cursor: Some(fc1),
                limit: Some("3".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(f2.data.iter().map(|m| m.seq).collect::<Vec<_>>(), vec![10]);
    assert!(f2.next_cursor.is_none());

    // beforeSeq=9 jumps across hidden session 2 directly to [3, 4].
    let b1 = svc
        .list_meeting_messages(
            &alice_c,
            mid,
            &MessageListParams {
                before_seq: Some("9".to_owned()),
                limit: Some("2".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        b1.data.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![3, 4]
    );
    assert!(b1.next_cursor.is_some());

    // A page never comes back empty with nextCursor when only hidden messages remain.
    // Give `lobby_first` only session 3 (seq 9, 10) — sessions 1 and 2 (seq 1..=8) are hidden.
    // Querying default page with limit=2 returns [9, 10] and next_cursor = None!
    let lobby_s3 = svc
        .list_meeting_messages(
            &lobby_c,
            mid,
            &MessageListParams {
                limit: Some("2".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        lobby_s3.data.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![9, 10]
    );
    assert!(
        lobby_s3.next_cursor.is_none(),
        "nextCursor must be None when only hidden sessions have older messages"
    );

    // Guest reads only their readable sessions (1 and 3).
    let guest_page = svc
        .list_meeting_messages(&guest_c, mid, &MessageListParams::default())
        .await
        .unwrap();
    assert_eq!(
        guest_page.data.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![1, 2, 3, 4, 9, 10]
    );

    // Kick `kicked_u` -> rejected person gets empty page (even though admitted in session 1 & 3).
    svc.kick_participant(&host_c, mid, kicked_u).await.unwrap();
    let kicked_page = svc
        .list_meeting_messages(&kicked_c, mid, &MessageListParams::default())
        .await
        .unwrap();
    assert!(kicked_page.data.is_empty());
    assert!(kicked_page.next_cursor.is_none());

    // Remove `removed_u` (simulate removal from calendar event / participant row + tuple).
    sqlx::query("DELETE FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2")
        .bind(mid)
        .bind(removed_u)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM permission_tuples WHERE object_type = 'meeting' AND object_id = $1 AND subject_id = $2")
        .bind(mid)
        .bind(removed_u)
        .execute(&db.pool)
        .await
        .unwrap();
    assert!(matches!(
        svc.list_meeting_messages(&removed_c, mid, &MessageListParams::default())
            .await,
        Err(MeetingError::NotFound)
    ));

    // Other org gets 404 for both send and list.
    assert!(matches!(
        svc.send_meeting_message(&outsider_c, mid, send_input("x", "k-out"))
            .await,
        Err(MeetingError::NotFound)
    ));
    assert!(matches!(
        svc.list_meeting_messages(&outsider_c, mid, &MessageListParams::default())
            .await,
        Err(MeetingError::NotFound)
    ));

    // Reading continues to work after end and while switch is off.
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
    let off_read = svc
        .list_meeting_messages(&alice_c, mid, &MessageListParams::default())
        .await
        .unwrap();
    assert_eq!(off_read.data.len(), 6);

    db.finish().await;
}
