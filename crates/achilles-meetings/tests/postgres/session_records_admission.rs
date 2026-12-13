//! PostgreSQL tests for session records across lobby toggles, admit, deny, kick, invite, and
//! knocking in later sessions.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_meetings::{
    AddParticipantsInput, CreateMeetingInput, MediaPlane, MeetingError, ReadableSessions,
    UpdateMeetingSettingsInput, apply_livekit_webhook,
};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

async fn participant_id(pool: &PgPool, meeting_id: Uuid, user_id: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2")
        .bind(meeting_id)
        .bind(user_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn send_webhook_join(pool: &PgPool, event_id: &str, room: &str, pid: Uuid, sid: &str) {
    let body = serde_json::to_vec(&json!({
        "id": event_id,
        "event": "participant_joined",
        "room": { "name": room },
        "participant": { "identity": pid.to_string(), "sid": sid },
    }))
    .unwrap();
    apply_livekit_webhook(pool, &body).await.unwrap();
}

async fn send_webhook_left(pool: &PgPool, event_id: &str, room: &str, pid: Uuid, sid: &str) {
    let body = serde_json::to_vec(&json!({
        "id": event_id,
        "event": "participant_left",
        "room": { "name": room },
        "participant": { "identity": pid.to_string(), "sid": sid },
    }))
    .unwrap();
    apply_livekit_webhook(pool, &body).await.unwrap();
}

#[tokio::test]
async fn lobby_toggle_keeps_connected_and_previously_connected_and_drops_never_connected() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let stayed_conn = insert_member(&db.pool, org, "Connected", OrgRole::Member).await;
    let left_early = insert_member(&db.pool, org, "LeftEarly", OrgRole::Member).await;
    let never_conn = insert_member(&db.pool, org, "NeverConn", OrgRole::Member).await;
    let waiting_later = insert_member(&db.pool, org, "WaitingLater", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let conn_c = caller(org, stayed_conn, OrgRole::Member);
    let left_c = caller(org, left_early, OrgRole::Member);
    let never_c = caller(org, never_conn, OrgRole::Member);
    let wait_c = caller(org, waiting_later, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Lobby Toggle".to_owned(),
                participant_ids: vec![
                    stayed_conn.to_string(),
                    left_early.to_string(),
                    never_conn.to_string(),
                ],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;
    let room = format!("m_{mid}");

    svc.join_meeting(&host_c, mid).await.unwrap();

    let conn_pid = participant_id(&db.pool, mid, stayed_conn).await;
    let left_pid = participant_id(&db.pool, mid, left_early).await;
    send_webhook_join(&db.pool, "evt_conn_1", &room, conn_pid, "PA_conn").await;
    send_webhook_join(&db.pool, "evt_left_1", &room, left_pid, "PA_left").await;
    send_webhook_left(&db.pool, "evt_left_2", &room, left_pid, "PA_left").await;

    let first_joined_at: Option<String> = sqlx::query_scalar(
        "SELECT to_char(joined_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
         FROM meeting_participant_sessions \
         WHERE meeting_id = $1 AND user_id = $2 AND session_number = 1",
    )
    .bind(mid)
    .bind(left_early)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(first_joined_at.is_some());

    // Turn lobby on: connected & left_early keep session 1; never_conn loses it.
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );
    assert_eq!(
        svc.readable_sessions(&conn_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        svc.readable_sessions(&left_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        svc.readable_sessions(&never_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );

    // Lobby is on and left_early is pending, so the webhook join is refused before any sync:
    // the session 1 record is untouched and keeps its first joined_at.
    send_webhook_join(&db.pool, "evt_left_3", &room, left_pid, "PA_left2").await;
    let after_reconnect_joined_at: Option<String> = sqlx::query_scalar(
        "SELECT to_char(joined_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
         FROM meeting_participant_sessions \
         WHERE meeting_id = $1 AND user_id = $2 AND session_number = 1",
    )
    .bind(mid)
    .bind(left_early)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(after_reconnect_joined_at, first_joined_at);

    // Invite a new person while lobby is on and let them knock to `waiting`.
    svc.add_participants(
        &host_c,
        mid,
        AddParticipantsInput {
            user_ids: vec![waiting_later.to_string()],
        },
    )
    .await
    .unwrap();
    let err = svc.join_meeting(&wait_c, mid).await.unwrap_err();
    assert!(matches!(err, MeetingError::MeetingNotAdmitted));
    assert_eq!(
        svc.readable_sessions(&wait_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );

    // Turn lobby off: both pending (`never_conn`) and waiting (`waiting_later`) get session 1.
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(false),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );
    assert_eq!(
        svc.readable_sessions(&never_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        svc.readable_sessions(&wait_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        svc.readable_sessions(&conn_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );

    db.finish().await;
}

#[tokio::test]
async fn reconnect_in_running_session_without_lobby_keeps_first_joined_at() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let person = insert_member(&db.pool, org, "Rejoiner", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Reconnect".to_owned(),
                participant_ids: vec![person.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;
    let room = format!("m_{mid}");
    let pid = participant_id(&db.pool, mid, person).await;

    svc.join_meeting(&host_c, mid).await.unwrap();
    send_webhook_join(&db.pool, "evt_re_1", &room, pid, "PA_re_1").await;
    send_webhook_left(&db.pool, "evt_re_2", &room, pid, "PA_re_1").await;

    // Pin joined_at to a fixed past time, so a reconnect can only keep it or move it to now().
    sqlx::query(
        "UPDATE meeting_participant_sessions \
         SET joined_at = '2016-05-20T10:00:00Z'::timestamptz \
         WHERE meeting_id = $1 AND user_id = $2 AND session_number = 1",
    )
    .bind(mid)
    .bind(person)
    .execute(&db.pool)
    .await
    .unwrap();

    send_webhook_join(&db.pool, "evt_re_3", &room, pid, "PA_re_2").await;
    let joined_at: Option<String> = sqlx::query_scalar(
        "SELECT to_char(joined_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
         FROM meeting_participant_sessions \
         WHERE meeting_id = $1 AND user_id = $2 AND session_number = 1",
    )
    .bind(mid)
    .bind(person)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(joined_at.as_deref(), Some("2016-05-20T10:00:00.000000Z"));

    db.finish().await;
}

#[tokio::test]
async fn admit_during_session_gives_running_only_and_admit_while_idle_waits_for_next_start() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let p_live = insert_member(&db.pool, org, "LiveAdmit", OrgRole::Member).await;
    let p_idle = insert_member(&db.pool, org, "IdleAdmit", OrgRole::Member).await;
    let bystander = insert_member(&db.pool, org, "Bystander", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let live_c = caller(org, p_live, OrgRole::Member);
    let idle_c = caller(org, p_idle, OrgRole::Member);
    let by_c = caller(org, bystander, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Admit Test".to_owned(),
                participant_ids: vec![
                    p_live.to_string(),
                    p_idle.to_string(),
                    bystander.to_string(),
                ],
                is_lobby_enabled: true,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    // Session 1: admit bystander only.
    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.admit_participant(&host_c, mid, bystander)
        .await
        .unwrap();
    assert_eq!(
        svc.readable_sessions(&by_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        svc.readable_sessions(&live_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );

    // End -> session 2 starts: admit p_live during session 2 -> gets [2], not [1].
    svc.end_meeting(&host_c, mid).await.unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.admit_participant(&host_c, mid, p_live).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&live_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![2])
    );
    assert_eq!(
        svc.readable_sessions(&by_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );

    // End back to idle: admit p_idle while idle -> gets nothing until session 3 starts.
    svc.end_meeting(&host_c, mid).await.unwrap();
    svc.admit_participant(&host_c, mid, p_idle).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&idle_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&idle_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![3])
    );
    assert_eq!(
        svc.readable_sessions(&live_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![2])
    );
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );

    db.finish().await;
}

#[tokio::test]
async fn deny_during_session_blocks_all_until_reset_then_restores_earlier_only() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let target = insert_member(&db.pool, org, "Target", OrgRole::Member).await;
    let bystander = insert_member(&db.pool, org, "Bystander", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let target_c = caller(org, target, OrgRole::Member);
    let by_c = caller(org, bystander, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Deny Test".to_owned(),
                participant_ids: vec![target.to_string(), bystander.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    // Session 1: both target and bystander admitted -> both read [1].
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&target_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    svc.end_meeting(&host_c, mid).await.unwrap();

    // Enable lobby, start session 2, target waits, host denies target.
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    let _ = svc.join_meeting(&target_c, mid).await.unwrap_err();
    svc.deny_participant(&host_c, mid, target).await.unwrap();

    // While rejected, target reads nothing; bystander reads [1] and host reads All.
    assert_eq!(
        svc.readable_sessions(&target_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    assert_eq!(
        svc.readable_sessions(&by_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );

    // Close and reset -> target reads earlier session [1], not denied session 2.
    svc.end_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&target_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );

    db.finish().await;
}

#[tokio::test]
async fn kick_during_session_and_reinvite_and_kick_while_idle() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let kicked = insert_member(&db.pool, org, "Kicked", OrgRole::Member).await;
    let idle_kicked = insert_member(&db.pool, org, "IdleKicked", OrgRole::Member).await;
    let bystander = insert_member(&db.pool, org, "Bystander", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let kicked_c = caller(org, kicked, OrgRole::Member);
    let idle_kicked_c = caller(org, idle_kicked, OrgRole::Member);
    let by_c = caller(org, bystander, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Kick Test".to_owned(),
                participant_ids: vec![
                    kicked.to_string(),
                    idle_kicked.to_string(),
                    bystander.to_string(),
                ],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;
    let room = format!("m_{mid}");

    // Session 1: everyone admitted.
    svc.join_meeting(&host_c, mid).await.unwrap();
    let kicked_pid = participant_id(&db.pool, mid, kicked).await;
    send_webhook_join(&db.pool, "evt_k1", &room, kicked_pid, "PA_k1").await;
    svc.end_meeting(&host_c, mid).await.unwrap();

    // Session 2: kicked connects, then host kicks them while connected.
    svc.join_meeting(&host_c, mid).await.unwrap();
    send_webhook_join(
        &db.pool,
        "evt_k2",
        &format!("m_{mid}_1"),
        kicked_pid,
        "PA_k2",
    )
    .await;
    svc.kick_participant(&host_c, mid, kicked).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&kicked_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    assert_eq!(
        svc.readable_sessions(&by_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );

    // Kicked then invited again without lobby during the same session: reads [1, 2] again.
    svc.add_participants(
        &host_c,
        mid,
        AddParticipantsInput {
            user_ids: vec![kicked.to_string()],
        },
    )
    .await
    .unwrap();
    assert_eq!(
        svc.readable_sessions(&kicked_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );

    // Close session 2, then kick `kicked` again in session 3 and don't reinvite -> after close reads [1, 2], not 3.
    svc.end_meeting(&host_c, mid).await.unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.kick_participant(&host_c, mid, kicked).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&kicked_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    svc.end_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&kicked_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );

    // Kick while idle: `idle_kicked` has [1, 2, 3], is kicked while idle -> reads nothing until
    // reset after the next session (session 4), then reads [1, 2, 3] (not 4).
    assert_eq!(
        svc.readable_sessions(&idle_kicked_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2, 3])
    );
    svc.kick_participant(&host_c, mid, idle_kicked)
        .await
        .unwrap();
    assert_eq!(
        svc.readable_sessions(&idle_kicked_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&idle_kicked_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    svc.end_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&idle_kicked_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2, 3])
    );

    db.finish().await;
}

#[tokio::test]
async fn invite_during_session_with_and_without_lobby() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bystander = insert_member(&db.pool, org, "Bystander", OrgRole::Member).await;
    let late_open = insert_member(&db.pool, org, "LateOpen", OrgRole::Member).await;
    let late_lobby = insert_member(&db.pool, org, "LateLobby", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let by_c = caller(org, bystander, OrgRole::Member);
    let open_c = caller(org, late_open, OrgRole::Member);
    let lobby_c = caller(org, late_lobby, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Invite Test".to_owned(),
                participant_ids: vec![bystander.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    // Session 1 runs and ends.
    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.end_meeting(&host_c, mid).await.unwrap();

    // Session 2 runs: invite `late_open` with lobby off -> reads [2], not 1.
    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.add_participants(
        &host_c,
        mid,
        AddParticipantsInput {
            user_ids: vec![late_open.to_string()],
        },
    )
    .await
    .unwrap();
    assert_eq!(
        svc.readable_sessions(&open_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![2])
    );
    assert_eq!(
        svc.readable_sessions(&by_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );

    // Turn lobby on, invite `late_lobby` -> reads nothing until admitted.
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    svc.add_participants(
        &host_c,
        mid,
        AddParticipantsInput {
            user_ids: vec![late_lobby.to_string()],
        },
    )
    .await
    .unwrap();
    assert_eq!(
        svc.readable_sessions(&lobby_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    svc.admit_participant(&host_c, mid, late_lobby)
        .await
        .unwrap();
    assert_eq!(
        svc.readable_sessions(&lobby_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![2])
    );

    db.finish().await;
}

#[tokio::test]
async fn lobby_wait_in_session_3_keeps_sessions_1_and_2_and_knock_changes_nothing() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let p2 = insert_member(&db.pool, org, "P2", OrgRole::Member).await;
    let bystander = insert_member(&db.pool, org, "Bystander", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let p2_c = caller(org, p2, OrgRole::Member);
    let by_c = caller(org, bystander, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Session 3 Lobby".to_owned(),
                participant_ids: vec![p2.to_string(), bystander.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    // Sessions 1 and 2 with lobby off.
    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.end_meeting(&host_c, mid).await.unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.end_meeting(&host_c, mid).await.unwrap();

    // Enable lobby while idle, start session 3, p2 knocks (`waiting`).
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: None,
            is_lobby_enabled: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );

    let err = svc.join_meeting(&p2_c, mid).await.unwrap_err();
    assert!(matches!(err, MeetingError::MeetingNotAdmitted));
    let state: String = sqlx::query_scalar(
        "SELECT admission_state FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(mid)
    .bind(p2)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(state, "waiting");

    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );
    assert_eq!(
        svc.readable_sessions(&by_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );

    // Ensure no session 3 record row exists for p2.
    let count_s3: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM meeting_participant_sessions \
         WHERE meeting_id = $1 AND user_id = $2 AND session_number = 3",
    )
    .bind(mid)
    .bind(p2)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(count_s3, 0);

    db.finish().await;
}
