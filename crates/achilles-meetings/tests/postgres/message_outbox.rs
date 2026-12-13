//! PostgreSQL tests for `meeting.message_created` outbox delivery and `MeetingOutboxHandler`.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};

use achilles_auth::{MembershipHook, OrgRole};
use achilles_core::meetings::{ConferenceProvisioner, ProvisionConferenceRequest};
use achilles_db::outbox::{
    ClaimedOutboxRow, DeliveryMode, Fanout, NewOutboxEvent, OutboxAggregateHandler, OutboxError,
    OutboxRouter, RealtimeEvent, insert_outbox_event, process_one_outbox_row,
};
use achilles_meetings::{
    AddParticipantsInput, CreateMeetingInput, MediaPlane, MeetingError, MeetingMessage,
    MeetingOutboxHandler, MeetingsConferenceProvisioner, MeetingsMembershipHook,
    UpdateMeetingSettingsInput, apply_livekit_webhook, insert_message_created_event_for_test,
    register_outbox_handlers,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

#[derive(Default, Clone)]
struct RecordingFanout {
    events: Arc<Mutex<Vec<(Uuid, Uuid, RealtimeEvent)>>>,
}

impl RecordingFanout {
    fn take(&self) -> Vec<(Uuid, Uuid, RealtimeEvent)> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl Fanout for RecordingFanout {
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: RealtimeEvent) {
        self.events.lock().unwrap().push((org_id, user_id, event));
    }
}

fn meeting_router() -> OutboxRouter {
    register_outbox_handlers(OutboxRouter::new()).unwrap()
}

async fn drain_outbox(pool: &PgPool, router: &OutboxRouter, fanout: &RecordingFanout) {
    while process_one_outbox_row(pool, router, fanout)
        .await
        .unwrap()
        .progressed()
    {}
    fanout.take();
}

async fn insert_raw_message(
    pool: &PgPool,
    org_id: Uuid,
    meeting_id: Uuid,
    session_number: i32,
    seq: i64,
    sender_id: Uuid,
    body: &str,
) -> MeetingMessage {
    let id = Uuid::now_v7();
    let client_msg_id = format!("msg-{seq}-{id}");
    let request_hash = vec![0_u8; 32];
    let created_at: String = sqlx::query_scalar(
        "INSERT INTO meeting_messages \
             (id, org_id, meeting_id, session_number, seq, sender_id, client_msg_id, request_hash, body) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
         RETURNING to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .bind(id)
    .bind(org_id)
    .bind(meeting_id)
    .bind(session_number)
    .bind(seq)
    .bind(sender_id)
    .bind(&client_msg_id)
    .bind(&request_hash)
    .bind(body)
    .fetch_one(pool)
    .await
    .unwrap();

    MeetingMessage {
        id,
        meeting_id,
        session_number,
        seq,
        sender_id,
        body: body.to_owned(),
        created_at,
    }
}

async fn insert_message_and_outbox(
    pool: &PgPool,
    org_id: Uuid,
    meeting_id: Uuid,
    session_number: i32,
    seq: i64,
    sender_id: Uuid,
    body: &str,
) -> (MeetingMessage, Uuid) {
    let msg = insert_raw_message(
        pool,
        org_id,
        meeting_id,
        session_number,
        seq,
        sender_id,
        body,
    )
    .await;
    {
        let mut conn = pool.acquire().await.unwrap();
        insert_message_created_event_for_test(&mut conn, org_id, &msg)
            .await
            .unwrap();
    }
    let outbox_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM outbox_events \
         WHERE event_type = 'meeting.message_created' AND payload->>'messageId' = $1",
    )
    .bind(msg.id.hyphenated().to_string())
    .fetch_one(pool)
    .await
    .unwrap();
    (msg, outbox_id)
}

async fn deactivate_member(pool: &PgPool, org_id: Uuid, user_id: Uuid) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    MeetingsMembershipHook::default()
        .membership_changed(&mut tx, org_id, user_id, false)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

async fn send_webhook_join(pool: &PgPool, room: &str, pid: Uuid, sid: &str) {
    let body = serde_json::to_vec(&json!({
        "id": format!("evt_{pid}_{sid}"),
        "event": "participant_joined",
        "room": { "name": room },
        "participant": { "identity": pid.to_string(), "sid": sid },
    }))
    .unwrap();
    apply_livekit_webhook(pool, &body).await.unwrap();
}

async fn participant_id(pool: &PgPool, meeting_id: Uuid, user_id: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2")
        .bind(meeting_id)
        .bind(user_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn message_reaches_host_and_session_readers_including_sender_with_exact_frame() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let created = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Standup".to_owned(),
                participant_ids: vec![alice.to_string(), bob.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = created.meeting.id;
    svc.join_meeting(&host_c, mid).await.unwrap();

    let router = meeting_router();
    let fanout = RecordingFanout::default();
    drain_outbox(&db.pool, &router, &fanout).await;

    let body = "hello session one";
    let (msg, outbox_id) = insert_message_and_outbox(&db.pool, org, mid, 1, 1, alice, body).await;

    let stored_payload: Value =
        sqlx::query_scalar("SELECT payload FROM outbox_events WHERE id = $1")
            .bind(outbox_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(
        stored_payload,
        json!({
            "meetingId": mid.hyphenated().to_string(),
            "messageId": msg.id.hyphenated().to_string(),
        })
    );
    assert!(!stored_payload.to_string().contains(body));

    let outcome = process_one_outbox_row(&db.pool, &router, &fanout)
        .await
        .unwrap();
    assert!(outcome.progressed());

    let sent = fanout.take();
    assert_eq!(sent.len(), 3);
    let expected_users: BTreeSet<Uuid> = [host, alice, bob].into_iter().collect();
    let actual_users: BTreeSet<Uuid> = sent.iter().map(|(_, u, _)| *u).collect();
    assert_eq!(actual_users, expected_users);

    let expected_frame = json!({
        "meetingId": mid.hyphenated().to_string(),
        "message": {
            "id": msg.id.hyphenated().to_string(),
            "meetingId": mid.hyphenated().to_string(),
            "sessionNumber": 1,
            "seq": 1,
            "senderId": alice.hyphenated().to_string(),
            "body": body,
            "createdAt": msg.created_at,
        }
    });
    for (recv_org, _, event) in sent {
        assert_eq!(recv_org, org);
        assert_eq!(event.id, outbox_id);
        assert_eq!(event.event_type, "meeting.message_created");
        assert_eq!(event.tenant_id, org);
        assert_eq!(event.data, expected_frame);
    }

    db.finish().await;
}

#[tokio::test]
async fn lobby_other_session_deactivated_and_other_org_get_nothing() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let host = insert_member(&db.pool, org1, "Host", OrgRole::Member).await;
    let s1_only = insert_member(&db.pool, org1, "S1Only", OrgRole::Member).await;
    let pending_u = insert_member(&db.pool, org1, "Pending", OrgRole::Member).await;
    let waiting_u = insert_member(&db.pool, org1, "Waiting", OrgRole::Member).await;
    let s2_admitted = insert_member(&db.pool, org1, "S2Admitted", OrgRole::Member).await;
    let deactivated_u = insert_member(&db.pool, org1, "Deactivated", OrgRole::Member).await;
    let _other_org_u = insert_member(&db.pool, org2, "OtherOrg", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org1, host, OrgRole::Member);
    let waiting_c = caller(org1, waiting_u, OrgRole::Member);

    let created = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Session Isolation".to_owned(),
                participant_ids: vec![s1_only.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = created.meeting.id;

    // Session 1: host + s1_only.
    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.end_meeting(&host_c, mid).await.unwrap();

    // Session 2 with lobby enabled: add pending_u, waiting_u, s2_admitted, deactivated_u.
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
            user_ids: vec![
                pending_u.to_string(),
                waiting_u.to_string(),
                s2_admitted.to_string(),
                deactivated_u.to_string(),
            ],
        },
    )
    .await
    .unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert!(matches!(
        svc.join_meeting(&waiting_c, mid).await,
        Err(MeetingError::MeetingNotAdmitted)
    ));
    svc.admit_participant(&host_c, mid, s2_admitted)
        .await
        .unwrap();
    svc.admit_participant(&host_c, mid, deactivated_u)
        .await
        .unwrap();
    deactivate_member(&db.pool, org1, deactivated_u).await;

    let router = meeting_router();
    let fanout = RecordingFanout::default();
    drain_outbox(&db.pool, &router, &fanout).await;

    // Session 2 message: only host + s2_admitted receive it.
    insert_message_and_outbox(&db.pool, org1, mid, 2, 1, host, "session two msg").await;
    assert!(
        process_one_outbox_row(&db.pool, &router, &fanout)
            .await
            .unwrap()
            .progressed()
    );
    let s2_recipients: BTreeSet<(Uuid, Uuid)> =
        fanout.take().into_iter().map(|(o, u, _)| (o, u)).collect();
    assert_eq!(
        s2_recipients,
        [(org1, host), (org1, s2_admitted)].into_iter().collect()
    );

    // Session 1 message: s2_admitted (admitted only in session 2) does not get it.
    insert_message_and_outbox(&db.pool, org1, mid, 1, 2, host, "session one msg").await;
    assert!(
        process_one_outbox_row(&db.pool, &router, &fanout)
            .await
            .unwrap()
            .progressed()
    );
    let s1_recipients: BTreeSet<(Uuid, Uuid)> =
        fanout.take().into_iter().map(|(o, u, _)| (o, u)).collect();
    assert_eq!(
        s1_recipients,
        [(org1, host), (org1, s1_only)].into_iter().collect()
    );

    db.finish().await;
}

#[tokio::test]
async fn late_delivery_respects_kick_deny_removal_deactivation_and_session_transitions() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let kicked_u = insert_member(&db.pool, org, "Kicked", OrgRole::Member).await;
    let denied_u = insert_member(&db.pool, org, "Denied", OrgRole::Member).await;
    let removed_u = insert_member(&db.pool, org, "Removed", OrgRole::Member).await;
    let deact_u = insert_member(&db.pool, org, "Deactivated", OrgRole::Member).await;
    let waiter_s1 = insert_member(&db.pool, org, "WaiterS1", OrgRole::Member).await;
    let s2_only = insert_member(&db.pool, org, "S2Only", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let provisioner = MeetingsConferenceProvisioner::new(db.pool.clone(), "https://work.example");
    let host_c = caller(org, host, OrgRole::Member);
    let waiter_c = caller(org, waiter_s1, OrgRole::Member);

    let event_id = Uuid::now_v7();
    let link = provisioner
        .provision(ProvisionConferenceRequest {
            org_id: org,
            host_user_id: host,
            calendar_event_id: event_id,
            title: "Late Delivery".to_owned(),
            attendee_user_ids: vec![kicked_u, denied_u, removed_u, deact_u, waiter_s1],
        })
        .await
        .unwrap();
    let mid = link.meeting_id;
    let room = format!("m_{mid}");

    // Start session 1: all initial attendees can read session 1. Connect denied_u so session 1
    // survives lobby toggle / session reset before host denies them in session 2.
    svc.join_meeting(&host_c, mid).await.unwrap();
    let denied_pid = participant_id(&db.pool, mid, denied_u).await;
    send_webhook_join(&db.pool, &room, denied_pid, "PA_denied").await;

    let router = meeting_router();
    let fanout = RecordingFanout::default();
    drain_outbox(&db.pool, &router, &fanout).await;

    // Queue a session 1 message while everyone in session 1 may read it.
    let (msg_s1, outbox_s1) =
        insert_message_and_outbox(&db.pool, org, mid, 1, 1, host, "late s1 message").await;

    // Kick `kicked_u` before delivery.
    svc.kick_participant(&host_c, mid, kicked_u).await.unwrap();
    // Deactivate `deact_u` before delivery.
    deactivate_member(&db.pool, org, deact_u).await;
    // Remove `removed_u` from the roster via calendar sync before delivery.
    provisioner
        .sync_roster(
            mid,
            ProvisionConferenceRequest {
                org_id: org,
                host_user_id: host,
                calendar_event_id: event_id,
                title: "Late Delivery".to_owned(),
                attendee_user_ids: vec![kicked_u, denied_u, deact_u, waiter_s1],
            },
        )
        .await
        .unwrap();

    // Close session 1, enable lobby, add `s2_only`, start session 2, have `waiter_s1` knock, and
    // deny `denied_u` before delivering `msg_s1`.
    svc.end_meeting(&host_c, mid).await.unwrap();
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
    provisioner
        .sync_roster(
            mid,
            ProvisionConferenceRequest {
                org_id: org,
                host_user_id: host,
                calendar_event_id: event_id,
                title: "Late Delivery".to_owned(),
                attendee_user_ids: vec![kicked_u, denied_u, deact_u, waiter_s1, s2_only],
            },
        )
        .await
        .unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.admit_participant(&host_c, mid, s2_only).await.unwrap();
    assert!(matches!(
        svc.join_meeting(&waiter_c, mid).await,
        Err(MeetingError::MeetingNotAdmitted)
    ));
    svc.deny_participant(&host_c, mid, denied_u).await.unwrap();

    // Deliver all outbox rows and collect only `meeting.message_created` deliveries for `outbox_s1`.
    while process_one_outbox_row(&db.pool, &router, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let msg_recipients: BTreeSet<Uuid> = fanout
        .take()
        .into_iter()
        .filter(|(_, _, evt)| {
            evt.event_type == "meeting.message_created"
                && evt.id == outbox_s1
                && evt.data["message"]["id"] == msg_s1.id.hyphenated().to_string()
        })
        .map(|(_, u, _)| u)
        .collect();

    // Only host and waiter_s1 (admitted to session 1, waiting in lobby of session 2) receive it.
    assert_eq!(msg_recipients, [host, waiter_s1].into_iter().collect());

    db.finish().await;
}

#[tokio::test]
async fn two_rows_written_in_order_deliver_in_seq_order() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let created = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Order".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = created.meeting.id;
    svc.join_meeting(&host_c, mid).await.unwrap();

    let router = meeting_router();
    let fanout = RecordingFanout::default();
    drain_outbox(&db.pool, &router, &fanout).await;

    let (m1, _) = insert_message_and_outbox(&db.pool, org, mid, 1, 1, host, "first").await;
    let (m2, _) = insert_message_and_outbox(&db.pool, org, mid, 1, 2, host, "second").await;

    let mut delivered_seqs = Vec::new();
    while process_one_outbox_row(&db.pool, &router, &fanout)
        .await
        .unwrap()
        .progressed()
    {
        for (_, _, evt) in fanout.take() {
            delivered_seqs.push(evt.data["message"]["seq"].as_i64().unwrap());
        }
    }
    assert_eq!(delivered_seqs, vec![m1.seq, m2.seq]);

    db.finish().await;
}

#[tokio::test]
async fn deleted_meeting_and_unknown_event_behave_safely_without_leaking_body() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let created = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Errors".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = created.meeting.id;
    svc.join_meeting(&host_c, mid).await.unwrap();

    let router = meeting_router();
    let fanout = RecordingFanout::default();
    drain_outbox(&db.pool, &router, &fanout).await;

    // 1. Deleted meeting's row publishes with no delivery and no message text in payload.
    let secret_deleted = "super-secret-deleted-body";
    let (_, deleted_outbox_id) =
        insert_message_and_outbox(&db.pool, org, mid, 1, 1, host, secret_deleted).await;
    sqlx::query("DELETE FROM meetings WHERE id = $1")
        .bind(mid)
        .execute(&db.pool)
        .await
        .unwrap();

    assert!(
        process_one_outbox_row(&db.pool, &router, &fanout)
            .await
            .unwrap()
            .progressed()
    );
    assert!(fanout.take().is_empty());
    let (deleted_status, deleted_payload): (String, Value) =
        sqlx::query_as("SELECT status, payload FROM outbox_events WHERE id = $1")
            .bind(deleted_outbox_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(deleted_status, "published");
    assert!(!deleted_payload.to_string().contains(secret_deleted));

    // 2. Unknown event type on aggregate `meeting` is retried and not delivered.
    let unknown_id = Uuid::now_v7();
    let secret_unknown = "never-in-payload-or-error";
    {
        let mut conn = db.pool.acquire().await.unwrap();
        insert_outbox_event(
            &mut conn,
            &NewOutboxEvent {
                id: unknown_id,
                org_id: Some(org),
                event_type: "meeting.unknown_event".to_owned(),
                aggregate_type: "meeting".to_owned(),
                aggregate_id: mid,
                delivery_mode: DeliveryMode::Aggregate,
                target: None,
                payload: json!({ "meetingId": mid.hyphenated().to_string() }),
            },
        )
        .await
        .unwrap();
    }

    assert!(
        process_one_outbox_row(&db.pool, &router, &fanout)
            .await
            .unwrap()
            .progressed()
    );
    assert!(fanout.take().is_empty());
    let (unknown_status, attempts, delayed, unknown_payload): (String, i32, bool, Value) =
        sqlx::query_as(
            "SELECT status, attempts, available_at > now(), payload \
             FROM outbox_events WHERE id = $1",
        )
        .bind(unknown_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(unknown_status, "pending");
    assert_eq!(attempts, 1);
    assert!(delayed);
    assert!(!unknown_payload.to_string().contains(secret_unknown));

    // 3. Direct handler checks: unknown event, invalid messageId, and meeting mismatch name only
    //    the event type in `OutboxError::Handler`.
    let handler = MeetingOutboxHandler;
    let secret_marker = "secret-marker-body";
    {
        let mut conn = db.pool.acquire().await.unwrap();
        let unknown_row = ClaimedOutboxRow {
            id: unknown_id,
            org_id: Some(org),
            event_type: "meeting.future_kind".to_owned(),
            aggregate_type: "meeting".to_owned(),
            aggregate_id: mid,
            delivery_mode: DeliveryMode::Aggregate,
            target: None,
            payload: json!({ "body": secret_marker }),
            attempts: 0,
            created_at_ms: 0,
            thread_seq: None,
            quoted_thread_seq: None,
        };
        let err = handler
            .deliveries(&mut conn, &unknown_row)
            .await
            .unwrap_err();
        match err {
            OutboxError::Handler(text) => {
                assert!(text.contains("meeting.future_kind"));
                assert!(!text.contains(secret_marker));
            }
            other => panic!("expected OutboxError::Handler, got {other:?}"),
        }

        let bad_payload_row = ClaimedOutboxRow {
            event_type: "meeting.message_created".to_owned(),
            payload: json!({ "messageId": "not-a-uuid", "body": secret_marker }),
            ..unknown_row
        };
        let err = handler
            .deliveries(&mut conn, &bad_payload_row)
            .await
            .unwrap_err();
        match err {
            OutboxError::Handler(text) => {
                assert!(text.contains("meeting.message_created"));
                assert!(!text.contains("not-a-uuid"));
                assert!(!text.contains(secret_marker));
            }
            other => panic!("expected OutboxError::Handler, got {other:?}"),
        }
    }

    db.finish().await;
}

#[tokio::test]
async fn targeted_meeting_status_and_roster_events_still_go_to_target_only() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    let created = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Targeted".to_owned(),
                participant_ids: vec![bob.to_string()],
                is_lobby_enabled: true,
            },
        )
        .await
        .unwrap();
    let mid = created.meeting.id;

    // Bob knocks -> emits targeted `meeting.roster_changed` rows.
    assert!(matches!(
        svc.join_meeting(&bob_c, mid).await,
        Err(MeetingError::MeetingNotAdmitted)
    ));

    let expected_targets: HashMap<Uuid, (Uuid, Uuid)> = sqlx::query_as::<_, (Uuid, Uuid, Uuid)>(
        "SELECT id, target_org_id, target_user_id FROM outbox_events \
         WHERE aggregate_id = $1 AND aggregate_type = 'meeting'",
    )
    .bind(mid)
    .fetch_all(&db.pool)
    .await
    .unwrap()
    .into_iter()
    .map(|(id, o, u)| (id, (o, u)))
    .collect();
    assert!(!expected_targets.is_empty());

    let router = meeting_router();
    let fanout = RecordingFanout::default();
    while process_one_outbox_row(&db.pool, &router, &fanout)
        .await
        .unwrap()
        .progressed()
    {}

    let sent = fanout.take();
    assert_eq!(sent.len(), expected_targets.len());
    for (recv_org, recv_user, evt) in sent {
        assert!(
            matches!(
                evt.event_type.as_str(),
                "meeting.status_changed" | "meeting.roster_changed"
            ),
            "unexpected event type {}",
            evt.event_type
        );
        assert_eq!(expected_targets.get(&evt.id), Some(&(recv_org, recv_user)));
    }

    db.finish().await;
}
