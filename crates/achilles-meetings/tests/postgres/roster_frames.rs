//! `meeting.roster_changed` frames for roster writes beyond lobby admission: LiveKit webhook
//! connect, disconnect and room finish, the host kick, and the calendar attendee sync. One frame
//! per participant row after the write, inside the writing transaction; no-op paths write none.

use std::collections::BTreeMap;
use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::meetings::{ConferenceProvisioner, ProvisionConferenceRequest};
use achilles_meetings::calls::{CallMediaKind, StartCallInput};
use achilles_meetings::{
    MediaPlane, MeetingError, MeetingsConferenceProvisioner, WebhookOutcome, apply_livekit_webhook,
};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::calls_service::{insert_dm, make_call_service};
use crate::pg::TestDb;
use crate::status_events::{
    FrameRow, assert_frame_targets, create_meeting, frames, participant_targets,
};
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

async fn roster(pool: &PgPool, meeting_id: Uuid) -> Vec<FrameRow> {
    frames(pool, meeting_id, "meeting.roster_changed").await
}

fn counts(rows: &[FrameRow]) -> BTreeMap<(Uuid, Uuid), usize> {
    let mut map: BTreeMap<(Uuid, Uuid), usize> = BTreeMap::new();
    for row in rows {
        *map.entry((row.target_org_id.unwrap(), row.target_user_id.unwrap()))
            .or_default() += 1;
    }
    map
}

async fn assert_roster_to_all(pool: &PgPool, meeting_id: Uuid) {
    let expected = participant_targets(pool, meeting_id).await;
    let rows = roster(pool, meeting_id).await;
    assert_frame_targets(&rows, meeting_id, &expected);
}

async fn participant_id(pool: &PgPool, meeting_id: Uuid, user_id: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2")
        .bind(meeting_id)
        .bind(user_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn is_connected(pool: &PgPool, pid: Uuid) -> bool {
    sqlx::query_scalar("SELECT connected_at IS NOT NULL FROM meeting_participants WHERE id = $1")
        .bind(pid)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn send_webhook(pool: &PgPool, body: &[u8]) {
    assert_eq!(
        apply_livekit_webhook(pool, body).await.unwrap(),
        WebhookOutcome::Handled
    );
}

async fn send_joined(pool: &PgPool, event_id: &str, room: &str, pid: Uuid, sid: &str) {
    let body = serde_json::to_vec(&json!({
        "id": event_id,
        "event": "participant_joined",
        "room": { "name": room },
        "participant": { "identity": pid.to_string(), "sid": sid }
    }))
    .unwrap();
    send_webhook(pool, &body).await;
}

async fn send_left(pool: &PgPool, event_id: &str, room: &str, pid: Uuid, sid: &str) {
    let body = serde_json::to_vec(&json!({
        "id": event_id,
        "event": "participant_left",
        "room": { "name": room },
        "participant": { "identity": pid.to_string(), "sid": sid }
    }))
    .unwrap();
    send_webhook(pool, &body).await;
}

async fn send_finished(pool: &PgPool, event_id: &str, room: &str) {
    let body = serde_json::to_vec(&json!({
        "id": event_id,
        "event": "room_finished",
        "room": { "name": room }
    }))
    .unwrap();
    send_webhook(pool, &body).await;
}

// Behaviour 1: a participant connecting writes one roster frame per participant row; every
// no-op branch (duplicate, unknown room or participant, deactivated, pending, idle, ended)
// writes none.
#[tokio::test]
async fn participant_joined_emits_roster_and_noops_write_none() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org, "Carol", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let mid = create_meeting(&svc, &host_c, "instant", "Join", &[bob, carol], false).await;
    assert_eq!(roster(&db.pool, mid).await.len(), 0);
    svc.join_meeting(&host_c, mid).await.unwrap();
    let room = format!("m_{mid}");
    let bob_pid = participant_id(&db.pool, mid, bob).await;
    let carol_pid = participant_id(&db.pool, mid, carol).await;

    send_joined(&db.pool, "evt_bob_join", &room, bob_pid, "PA_bob").await;
    assert!(is_connected(&db.pool, bob_pid).await);
    assert_roster_to_all(&db.pool, mid).await;

    // Duplicate delivery of the same event id writes no second frame.
    send_joined(&db.pool, "evt_bob_join", &room, bob_pid, "PA_bob").await;
    assert_eq!(roster(&db.pool, mid).await.len(), 3);

    // Unknown room and unknown participant write none.
    send_joined(&db.pool, "evt_unknown_room", "m_unknown", bob_pid, "PA_x").await;
    send_joined(&db.pool, "evt_unknown_pid", &room, Uuid::now_v7(), "PA_x").await;
    assert_eq!(roster(&db.pool, mid).await.len(), 3);

    // A deactivated member is evicted, not connected, and writes no frame.
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org)
        .bind(carol)
        .execute(&db.pool)
        .await
        .unwrap();
    send_joined(&db.pool, "evt_carol_join", &room, carol_pid, "PA_carol").await;
    assert!(!is_connected(&db.pool, carol_pid).await);
    assert_eq!(roster(&db.pool, mid).await.len(), 3);

    // A pending (lobby) participant is not admitted, so its join writes no frame.
    let lobby_mid = create_meeting(&svc, &host_c, "scheduled", "LobbyJoin", &[bob], true).await;
    svc.join_meeting(&host_c, lobby_mid).await.unwrap();
    let pending_pid = participant_id(&db.pool, lobby_mid, bob).await;
    send_joined(
        &db.pool,
        "evt_pending_join",
        &format!("m_{lobby_mid}"),
        pending_pid,
        "PA_pending",
    )
    .await;
    assert!(!is_connected(&db.pool, pending_pid).await);
    assert_eq!(roster(&db.pool, lobby_mid).await.len(), 0);

    // Joining an idle meeting only schedules the room deletion, with no frame.
    let idle_mid = create_meeting(&svc, &host_c, "scheduled", "IdleJoin", &[bob], false).await;
    let idle_host_pid = participant_id(&db.pool, idle_mid, host).await;
    send_joined(
        &db.pool,
        "evt_idle_join",
        &format!("m_{idle_mid}"),
        idle_host_pid,
        "PA_idle",
    )
    .await;
    assert!(!is_connected(&db.pool, idle_host_pid).await);
    assert_eq!(roster(&db.pool, idle_mid).await.len(), 0);

    // Joining an ended meeting writes no frame either.
    let ended_mid = create_meeting(&svc, &host_c, "instant", "EndedJoin", &[bob], false).await;
    svc.end_meeting(&host_c, ended_mid).await.unwrap();
    let ended_host_pid = participant_id(&db.pool, ended_mid, host).await;
    send_joined(
        &db.pool,
        "evt_ended_join",
        &format!("m_{ended_mid}"),
        ended_host_pid,
        "PA_ended",
    )
    .await;
    assert!(!is_connected(&db.pool, ended_host_pid).await);
    assert_eq!(roster(&db.pool, ended_mid).await.len(), 0);

    db.finish().await;
}

// Behaviour 2: a matching participant_left writes one roster frame per participant row; a
// stale sid, an unknown participant and a replay write none.
#[tokio::test]
async fn participant_left_emits_roster_and_mismatch_writes_none() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org, "Carol", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let mid = create_meeting(&svc, &host_c, "instant", "Leave", &[bob, carol], false).await;
    svc.join_meeting(&host_c, mid).await.unwrap();
    let room = format!("m_{mid}");
    let bob_pid = participant_id(&db.pool, mid, bob).await;

    send_joined(&db.pool, "evt_bob_join", &room, bob_pid, "PA_bob").await;
    assert_eq!(roster(&db.pool, mid).await.len(), 3);

    send_left(&db.pool, "evt_stale_left", &room, bob_pid, "PA_old").await;
    assert!(is_connected(&db.pool, bob_pid).await);
    assert_eq!(roster(&db.pool, mid).await.len(), 3);

    send_left(
        &db.pool,
        "evt_unknown_left",
        &room,
        Uuid::now_v7(),
        "PA_bob",
    )
    .await;
    assert_eq!(roster(&db.pool, mid).await.len(), 3);

    send_left(&db.pool, "evt_bob_left", &room, bob_pid, "PA_bob").await;
    assert!(!is_connected(&db.pool, bob_pid).await);
    let rows = roster(&db.pool, mid).await;
    assert_eq!(rows.len(), 6, "join and leave each frame every participant");
    let expected: BTreeMap<(Uuid, Uuid), usize> = participant_targets(&db.pool, mid)
        .await
        .into_iter()
        .map(|target| (target, 2))
        .collect();
    assert_eq!(counts(&rows), expected);

    // A replay, and a second leave with no stored sid, both write no frame.
    send_left(&db.pool, "evt_bob_left", &room, bob_pid, "PA_bob").await;
    send_left(&db.pool, "evt_bob_left2", &room, bob_pid, "PA_bob").await;
    assert_eq!(roster(&db.pool, mid).await.len(), 6);

    db.finish().await;
}

// Behaviour 3: room_finished frames everyone only when it cleared at least one connection;
// a second finish (nobody connected) and a non-live meeting write none.
#[tokio::test]
async fn room_finished_emits_roster_only_when_it_cleared_a_connection() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let mid = create_meeting(&svc, &host_c, "instant", "Finish", &[bob], false).await;
    svc.join_meeting(&host_c, mid).await.unwrap();
    let room = format!("m_{mid}");
    let bob_pid = participant_id(&db.pool, mid, bob).await;

    send_joined(&db.pool, "evt_bob_join", &room, bob_pid, "PA_bob").await;
    assert_eq!(roster(&db.pool, mid).await.len(), 2);

    send_finished(&db.pool, "evt_finished", &room).await;
    assert!(!is_connected(&db.pool, bob_pid).await);
    let rows = roster(&db.pool, mid).await;
    assert_eq!(
        rows.len(),
        4,
        "join and finish each frame every participant"
    );
    let expected: BTreeMap<(Uuid, Uuid), usize> = participant_targets(&db.pool, mid)
        .await
        .into_iter()
        .map(|target| (target, 2))
        .collect();
    assert_eq!(counts(&rows), expected);

    send_finished(&db.pool, "evt_finished2", &room).await;
    assert_eq!(roster(&db.pool, mid).await.len(), 4);

    // A meeting that is not live has its room finish ignored entirely.
    let idle_mid = create_meeting(&svc, &host_c, "scheduled", "IdleFinish", &[bob], false).await;
    send_finished(&db.pool, "evt_idle_finished", &format!("m_{idle_mid}")).await;
    assert_eq!(roster(&db.pool, idle_mid).await.len(), 0);

    db.finish().await;
}

// Behaviour 5: a kick frames every participant row, the kicked user included, in idle and
// live meetings alike; the host target, an unknown target, an ended meeting and a call
// meeting all error before any frame.
#[tokio::test]
async fn kick_emits_roster_idle_and_live_and_errors_write_none() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org, "Carol", OrgRole::Member).await;
    let dave = insert_member(&db.pool, org, "Dave", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(
        db.pool.clone(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    );
    let host_c = caller(org, host, OrgRole::Member);

    let mid = create_meeting(
        &svc,
        &host_c,
        "scheduled",
        "Kick",
        &[bob, carol, dave],
        false,
    )
    .await;
    assert_eq!(roster(&db.pool, mid).await.len(), 0);

    svc.kick_participant(&host_c, mid, bob).await.unwrap();
    assert_roster_to_all(&db.pool, mid).await;

    let err = svc.kick_participant(&host_c, mid, host).await.unwrap_err();
    assert!(matches!(err, MeetingError::Conflict(_)), "{err:?}");
    assert_eq!(roster(&db.pool, mid).await.len(), 4);

    let err = svc
        .kick_participant(&host_c, mid, Uuid::now_v7())
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::NotFound), "{err:?}");
    assert_eq!(roster(&db.pool, mid).await.len(), 4);

    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.kick_participant(&host_c, mid, carol).await.unwrap();
    let rows = roster(&db.pool, mid).await;
    assert_eq!(rows.len(), 8, "idle kick and live kick each frame everyone");
    let expected: BTreeMap<(Uuid, Uuid), usize> = participant_targets(&db.pool, mid)
        .await
        .into_iter()
        .map(|target| (target, 2))
        .collect();
    assert_eq!(counts(&rows), expected);

    // An ended meeting refuses the kick before any frame.
    let ended_mid =
        create_meeting(&svc, &host_c, "instant", "EndedKick", &[bob, carol], false).await;
    svc.kick_participant(&host_c, ended_mid, bob).await.unwrap();
    assert_roster_to_all(&db.pool, ended_mid).await;
    svc.end_meeting(&host_c, ended_mid).await.unwrap();
    let err = svc
        .kick_participant(&host_c, ended_mid, carol)
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::MeetingEnded), "{err:?}");
    assert_eq!(roster(&db.pool, ended_mid).await.len(), 3);

    // A call meeting refuses host controls before any frame.
    let call_svc = make_call_service(
        db.pool.clone(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    );
    let dm = insert_dm(&db.pool, org, host, dave).await;
    let started = call_svc
        .start_call(
            &host_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Video,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_mid = started.call.snapshot.meeting_id;
    let before = roster(&db.pool, call_mid).await.len();
    let err = svc
        .kick_participant(&host_c, call_mid, dave)
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::Conflict(_)), "{err:?}");
    assert_eq!(roster(&db.pool, call_mid).await.len(), before);

    db.finish().await;
}

// Behaviour 6: an attendee sync that inserts or deletes participant rows frames every row
// remaining after the write (a removed attendee gets none); a title-only sync frames none.
#[tokio::test]
async fn conference_sync_emits_roster_on_insert_or_delete_only() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org, "Carol", OrgRole::Member).await;

    let port = MeetingsConferenceProvisioner::new(db.pool.clone(), "https://work.example.test");
    let event = Uuid::now_v7();
    let request = |title: &str, attendees: Vec<Uuid>| ProvisionConferenceRequest {
        org_id: org,
        host_user_id: host,
        calendar_event_id: event,
        title: title.to_owned(),
        attendee_user_ids: attendees,
    };

    // Creation inserts the first roster with status frames only, no roster frame.
    let first = port.provision(request("Weekly", vec![bob])).await.unwrap();
    let mid = first.meeting_id;
    assert_eq!(roster(&db.pool, mid).await.len(), 0);

    // Title only: nothing inserted or deleted, so no roster frame.
    port.provision(request("Weekly (moved)", vec![bob]))
        .await
        .unwrap();
    assert_eq!(roster(&db.pool, mid).await.len(), 0);

    // Carol joins: one frame per participant row after the insert.
    port.provision(request("Weekly (moved)", vec![bob, carol]))
        .await
        .unwrap();
    assert_roster_to_all(&db.pool, mid).await;

    // The same roster again changes neither side, so no new frame.
    port.provision(request("Weekly (moved)", vec![bob, carol]))
        .await
        .unwrap();
    assert_eq!(roster(&db.pool, mid).await.len(), 3);

    // Bob leaves the event: host and Carol are framed again, Bob is not.
    port.provision(request("Weekly (moved)", vec![carol]))
        .await
        .unwrap();
    assert_eq!(
        participant_targets(&db.pool, mid).await,
        [(org, host), (org, carol)].into_iter().collect()
    );
    let rows = roster(&db.pool, mid).await;
    assert_eq!(
        counts(&rows),
        BTreeMap::from([((org, host), 2), ((org, bob), 1), ((org, carol), 2)])
    );

    // Carol leaves too: only the host row remains to frame.
    port.provision(request("Weekly (moved)", vec![]))
        .await
        .unwrap();
    let rows = roster(&db.pool, mid).await;
    assert_eq!(
        counts(&rows),
        BTreeMap::from([((org, host), 3), ((org, bob), 1), ((org, carol), 2)])
    );

    db.finish().await;
}

// Behaviour 7: the roster frame is in the kick transaction, so a kick whose frame insert
// fails rolls its admission write back and leaves no frame behind.
#[tokio::test]
async fn rolled_back_kick_writes_no_roster_frame() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let mid = create_meeting(&svc, &host_c, "scheduled", "Rollback", &[bob], false).await;
    assert_eq!(roster(&db.pool, mid).await.len(), 0);

    sqlx::raw_sql(
        "CREATE FUNCTION fail_outbox_insert() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN RAISE EXCEPTION 'forced outbox insert failure'; END $$; \
         CREATE TRIGGER fail_outbox_insert BEFORE INSERT ON outbox_events \
         FOR EACH ROW EXECUTE FUNCTION fail_outbox_insert();",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    let result = svc.kick_participant(&host_c, mid, bob).await;
    assert!(result.is_err(), "the forced outbox insert fails the kick");

    let admission: String = sqlx::query_scalar(
        "SELECT admission_state FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(mid)
    .bind(bob)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(admission, "admitted", "the rolled-back kick wrote nothing");
    assert_eq!(roster(&db.pool, mid).await.len(), 0);

    // Control: with the forced failure gone the same kick succeeds and frames everyone.
    sqlx::query("DROP TRIGGER fail_outbox_insert ON outbox_events")
        .execute(&db.pool)
        .await
        .unwrap();
    svc.kick_participant(&host_c, mid, bob).await.unwrap();
    assert_roster_to_all(&db.pool, mid).await;

    db.finish().await;
}
