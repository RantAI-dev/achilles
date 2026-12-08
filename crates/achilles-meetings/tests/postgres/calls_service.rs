//! PostgreSQL tests for `CallService`, `PgActiveCallReader`, and the call-meeting rules in meetings (host admission, join, host controls, reads).

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::calls::ActiveCallReader;
use achilles_meetings::calls::{
    CallEndReason, CallMediaKind, CallParticipantState, CallScope, CallService, CallState,
    PgActiveCallReader, StartCallInput, register_call_card,
};
use achilles_meetings::{MediaPlane, MeetingError};
use achilles_message::CardRegistry;
use achilles_perm::PgPermissionService;
use sqlx::{PgPool, Row};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

pub fn make_call_service(pool: PgPool, media: Option<Arc<dyn MediaPlane>>) -> CallService {
    let perm = Arc::new(PgPermissionService::new(pool.clone()));
    let notify = Arc::new(Notify::new());
    let mut cards = CardRegistry::with_builtins();
    register_call_card(&mut cards).unwrap();
    CallService::new(pool, perm, media, notify, Arc::new(cards))
}

pub async fn insert_dm(pool: &PgPool, org_id: Uuid, u1: Uuid, u2: Uuid) -> Uuid {
    let conv_id = Uuid::now_v7();
    let (a, b) = if u1 < u2 { (u1, u2) } else { (u2, u1) };
    let dm_key = format!("org:{org_id}:{a}:{b}");
    sqlx::query(
        "INSERT INTO conversations (id, org_id, kind, dm_key, created_by) \
         VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(conv_id)
    .bind(org_id)
    .bind(dm_key)
    .bind(u1)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO chat_channel_counters (conversation_id) VALUES ($1)")
        .bind(conv_id)
        .execute(pool)
        .await
        .unwrap();
    for uid in [u1, u2] {
        add_conv_member(pool, conv_id, org_id, uid, "user").await;
    }
    conv_id
}

pub async fn insert_channel(
    pool: &PgPool,
    org_id: Uuid,
    name: &str,
    creator: Uuid,
    members: &[(Uuid, &str)],
    is_external: bool,
) -> Uuid {
    let conv_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO conversations (id, org_id, kind, name, is_external, created_by) \
         VALUES ($1, $2, 'channel', $3, $4, $5)",
    )
    .bind(conv_id)
    .bind(org_id)
    .bind(name)
    .bind(is_external)
    .bind(creator)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO chat_channel_counters (conversation_id) VALUES ($1)")
        .bind(conv_id)
        .execute(pool)
        .await
        .unwrap();
    for (uid, subj_type) in members {
        add_conv_member(pool, conv_id, org_id, *uid, subj_type).await;
    }
    conv_id
}

pub async fn insert_ext_dm(pool: &PgPool, org1: Uuid, u1: Uuid, org2: Uuid, u2: Uuid) -> Uuid {
    let conv_id = Uuid::now_v7();
    let p1 = format!("{org1}/{u1}");
    let p2 = format!("{org2}/{u2}");
    let dm_key = if p1 < p2 {
        format!("ext:{p1}:{p2}")
    } else {
        format!("ext:{p2}:{p1}")
    };
    sqlx::query(
        "INSERT INTO conversations (id, org_id, kind, dm_key, created_by) \
         VALUES ($1, NULL, 'ext_dm', $2, $3)",
    )
    .bind(conv_id)
    .bind(dm_key)
    .bind(u1)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO chat_channel_counters (conversation_id) VALUES ($1)")
        .bind(conv_id)
        .execute(pool)
        .await
        .unwrap();
    add_conv_member(pool, conv_id, org1, u1, "user").await;
    add_conv_member(pool, conv_id, org2, u2, "user").await;
    conv_id
}

pub async fn add_conv_member(
    pool: &PgPool,
    conv_id: Uuid,
    org_id: Uuid,
    user_id: Uuid,
    subject_type: &str,
) {
    sqlx::query(
        "INSERT INTO conversation_members (id, conversation_id, org_id, user_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(conv_id)
    .bind(org_id)
    .bind(user_id)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO permission_tuples \
         (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
         VALUES ($1, $2, 'conversation', $3, 'member', $4, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(conv_id)
    .bind(subject_type)
    .bind(user_id)
    .execute(pool)
    .await
    .unwrap();
}

pub async fn remove_conv_member(pool: &PgPool, conv_id: Uuid, org_id: Uuid, user_id: Uuid) {
    sqlx::query(
        "DELETE FROM conversation_members WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
    )
    .bind(conv_id)
    .bind(org_id)
    .bind(user_id)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'conversation' AND object_id = $2 AND subject_id = $3",
    )
    .bind(org_id)
    .bind(conv_id)
    .bind(user_id)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn two_devices_accept_stops_ring_and_rejects_competing_client() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let dm = insert_dm(&db.pool, org, alice, bob).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    let alice_client = Uuid::now_v7();
    let started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: alice_client,
            },
        )
        .await
        .unwrap();
    assert!(started.created);
    assert_eq!(started.call.snapshot.state, CallState::Ringing);
    assert_eq!(started.call.my_state, Some(CallParticipantState::Joined));
    let call_id = started.call.snapshot.id;

    // Accept on Bob's first device.
    let bob_dev1 = Uuid::now_v7();
    let accepted = svc.accept(&bob_c, call_id, bob_dev1).await.unwrap();
    assert_eq!(accepted.snapshot.state, CallState::Active);
    assert_eq!(accepted.my_state, Some(CallParticipantState::Joined));

    let ring_stopped = sqlx::query(
        "SELECT delivery_mode, target_user_id, payload \
         FROM outbox_events \
         WHERE aggregate_id = $1 AND event_type = 'call.ring_stopped'",
    )
    .bind(dm)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        ring_stopped.try_get::<String, _>("delivery_mode").unwrap(),
        "targeted"
    );
    assert_eq!(
        ring_stopped.try_get::<Uuid, _>("target_user_id").unwrap(),
        bob
    );
    let payload: serde_json::Value = ring_stopped.try_get("payload").unwrap();
    assert_eq!(payload["reason"], "answered");
    assert_eq!(
        payload["answeredClientId"],
        bob_dev1.hyphenated().to_string()
    );

    let outbox_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox_events WHERE aggregate_id = $1")
            .bind(dm)
            .fetch_one(&db.pool)
            .await
            .unwrap();

    // Same clientId again: idempotent 200, no new outbox rows.
    let again = svc.accept(&bob_c, call_id, bob_dev1).await.unwrap();
    assert_eq!(again.my_state, Some(CallParticipantState::Joined));
    let outbox_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox_events WHERE aggregate_id = $1")
            .bind(dm)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(outbox_before, outbox_after);

    // Competing clientId: CallAlreadyAnswered.
    let bob_dev2 = Uuid::now_v7();
    let err = svc.accept(&bob_c, call_id, bob_dev2).await.unwrap_err();
    assert!(matches!(err, MeetingError::CallAlreadyAnswered), "{err:?}");
}

pub async fn insert_accepted_contact(pool: &PgPool, org1: Uuid, u1: Uuid, org2: Uuid, u2: Uuid) {
    for (o_a, u_a, o_b, u_b) in [(org1, u1, org2, u2), (org2, u2, org1, u1)] {
        let email = format!("{u_b}@test.local");
        sqlx::query(
            "INSERT INTO contact_connections \
             (id, org_id, user_id, contact_org_id, contact_user_id, contact_email, contact_email_normalized, direction, status) \
             VALUES ($1, $2, $3, $4, $5, $6, $6, 'outgoing', 'accepted')",
        )
        .bind(Uuid::now_v7())
        .bind(o_a)
        .bind(u_a)
        .bind(o_b)
        .bind(u_b)
        .bind(email)
        .execute(pool)
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn cross_org_ext_dm_and_external_group_calls_work_across_orgs() {
    let db = TestDb::new().await;
    let org1 = insert_org(&db.pool, "Org1").await;
    let org2 = insert_org(&db.pool, "Org2").await;
    let alice = insert_member(&db.pool, org1, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org2, "Bob", OrgRole::Member).await;
    let ext_dm = insert_ext_dm(&db.pool, org1, alice, org2, bob).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media.clone() as Arc<dyn MediaPlane>));
    let alice_c = caller(org1, alice, OrgRole::Member);
    let bob_c = caller(org2, bob, OrgRole::Member);

    // Without accepted contacts, ext_dm start returns PermissionDenied.
    let err1 = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: ext_dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err1, MeetingError::PermissionDenied), "{err1:?}");

    insert_accepted_contact(&db.pool, org1, alice, org2, bob).await;

    let started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: ext_dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    assert!(started.created);
    assert_eq!(started.call.snapshot.scope, CallScope::Direct);
    assert_eq!(started.call.snapshot.state, CallState::Ringing);

    // Bob accepts, then cancels/leaves.
    let accepted = svc
        .accept(&bob_c, started.call.snapshot.id, Uuid::now_v7())
        .await
        .unwrap();
    assert_eq!(accepted.snapshot.state, CallState::Active);

    let ended = svc.leave(&bob_c, started.call.snapshot.id).await.unwrap();
    assert_eq!(ended.snapshot.state, CallState::Ended);
    assert_eq!(ended.snapshot.end_reason, Some(CallEndReason::Completed));

    // External group: if the only other member is blocked, it starts active with a card (no ring).
    let carol = insert_member(&db.pool, org2, "Carol", OrgRole::Member).await;
    let ext_group =
        insert_channel(&db.pool, org1, "ext-chan", alice, &[(alice, "user")], true).await;
    add_conv_member(&db.pool, ext_group, org2, carol, "user").await;
    let alice_email = format!("{alice}@test.local");
    sqlx::query(
        "INSERT INTO contact_connections \
         (id, org_id, user_id, contact_org_id, contact_user_id, contact_email, contact_email_normalized, direction, status) \
         VALUES ($1, $2, $3, $4, $5, $6, $6, 'outgoing', 'blocked')",
    )
    .bind(Uuid::now_v7())
    .bind(org2)
    .bind(carol)
    .bind(org1)
    .bind(alice)
    .bind(alice_email)
    .execute(&db.pool)
    .await
    .unwrap();

    let group_started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: ext_group,
                media_kind: CallMediaKind::Video,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    assert_eq!(group_started.call.snapshot.state, CallState::Active);
    assert!(!group_started.call.snapshot.is_ringing_group);
    assert_eq!(group_started.call.snapshot.participants.len(), 1);
}

#[tokio::test]
async fn decline_cancel_and_leave_direct_call() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let dm = insert_dm(&db.pool, org, alice, bob).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    // 1. Decline ends direct ringing call as declined.
    let s1 = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let d1 = svc.decline(&bob_c, s1.call.snapshot.id).await.unwrap();
    assert_eq!(d1.snapshot.state, CallState::Ended);
    assert_eq!(d1.snapshot.end_reason, Some(CallEndReason::Declined));

    // 2. Non-initiator cancel -> PermissionDenied; initiator cancel -> Cancelled.
    let s2 = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let err = svc.cancel(&bob_c, s2.call.snapshot.id).await.unwrap_err();
    assert!(matches!(err, MeetingError::PermissionDenied), "{err:?}");
    let c2 = svc.cancel(&alice_c, s2.call.snapshot.id).await.unwrap();
    assert_eq!(c2.snapshot.state, CallState::Ended);
    assert_eq!(c2.snapshot.end_reason, Some(CallEndReason::Cancelled));

    // 3. Accept then leave ends active direct call as Completed.
    let s3 = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Video,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    svc.accept(&bob_c, s3.call.snapshot.id, Uuid::now_v7())
        .await
        .unwrap();
    let l3 = svc.leave(&bob_c, s3.call.snapshot.id).await.unwrap();
    assert_eq!(l3.snapshot.state, CallState::Ended);
    assert_eq!(l3.snapshot.end_reason, Some(CallEndReason::Completed));
}

#[tokio::test]
async fn group_of_thirteen_starts_active_with_card_and_idle_job() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let mut members = Vec::with_capacity(13);
    for i in 0..13 {
        let uid = insert_member(&db.pool, org, &format!("User{i}"), OrgRole::Member).await;
        members.push((uid, "user"));
    }
    let initiator = members[0].0;
    let chan = insert_channel(&db.pool, org, "all-hands", initiator, &members, false).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let init_c = caller(org, initiator, OrgRole::Member);

    let started = svc
        .start_call(
            &init_c,
            StartCallInput {
                conversation_id: chan,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    assert!(started.created);
    assert_eq!(started.call.snapshot.scope, CallScope::Group);
    assert_eq!(started.call.snapshot.state, CallState::Active);
    assert!(!started.call.snapshot.is_ringing_group);
    assert!(started.call.snapshot.ring_expires_at.is_none());
    assert!(started.call.snapshot.answered_at.is_some());
    assert_eq!(started.call.snapshot.participants.len(), 1);

    let card_msg_id: Option<Uuid> =
        sqlx::query_scalar("SELECT card_message_id FROM calls WHERE id = $1")
            .bind(started.call.snapshot.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    let card_msg_id = card_msg_id.expect("large group call must post a card message");
    let kind: String = sqlx::query_scalar("SELECT kind FROM messages WHERE id = $1")
        .bind(card_msg_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(kind, "card");

    // Leaving ends the call and schedules calls.card_ended.
    let ended = svc.leave(&init_c, started.call.snapshot.id).await.unwrap();
    assert_eq!(ended.snapshot.state, CallState::Ended);
    let card_job_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = 'calls.card_ended'",
    )
    .bind(org)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(card_job_count, 1);
}

#[tokio::test]
async fn meetings_join_and_d5_host_controls_for_call_meetings() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let dm = insert_dm(&db.pool, org, alice, bob).await;

    let media = FakeMediaPlane::new();
    let call_svc = make_call_service(db.pool.clone(), Some(media.clone() as Arc<dyn MediaPlane>));
    let meet_svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    let started = call_svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_id = started.call.snapshot.id;
    let meeting_id = started.call.snapshot.meeting_id;

    // Host controls refuse a call meeting: `end_meeting` on a call meeting answers Conflict.
    let end_err = meet_svc
        .end_meeting(&alice_c, meeting_id)
        .await
        .unwrap_err();
    assert!(matches!(end_err, MeetingError::Conflict(_)), "{end_err:?}");

    // Bob cannot join before accept -> MeetingNotAdmitted.
    let join_before = meet_svc.join_meeting(&bob_c, meeting_id).await.unwrap_err();
    assert!(
        matches!(join_before, MeetingError::MeetingNotAdmitted),
        "{join_before:?}"
    );

    // Bob accepts -> can join; Alice can also join.
    call_svc
        .accept(&bob_c, call_id, Uuid::now_v7())
        .await
        .unwrap();
    let tok = meet_svc.join_meeting(&bob_c, meeting_id).await.unwrap();
    assert!(!tok.token.is_empty());

    // End the call -> join_meeting returns MeetingEnded.
    call_svc.leave(&bob_c, call_id).await.unwrap();
    let join_ended = meet_svc
        .join_meeting(&alice_c, meeting_id)
        .await
        .unwrap_err();
    assert!(
        matches!(join_ended, MeetingError::MeetingEnded),
        "{join_ended:?}"
    );

    // Remove Alice from conversation -> join_meeting and get_meeting return NotFound.
    remove_conv_member(&db.pool, dm, org, alice).await;
    let join_removed = meet_svc
        .join_meeting(&alice_c, meeting_id)
        .await
        .unwrap_err();
    assert!(
        matches!(join_removed, MeetingError::NotFound),
        "{join_removed:?}"
    );
    let get_removed = meet_svc
        .get_meeting(&alice_c, meeting_id)
        .await
        .unwrap_err();
    assert!(
        matches!(get_removed, MeetingError::NotFound),
        "{get_removed:?}"
    );
}

#[tokio::test]
async fn active_call_reader_and_list_active() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let dm = insert_dm(&db.pool, org, alice, bob).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    let started = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();

    let active = svc.list_active(&bob_c).await.unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].snapshot.id, started.call.snapshot.id);
    assert_eq!(active[0].my_state, Some(CallParticipantState::Ringing));

    let reader = PgActiveCallReader::new(db.pool.clone());
    let map = reader.active_calls(org, bob, &[dm]).await.unwrap();
    let summary = map.get(&dm).expect("active call summary present");
    assert_eq!(summary.id, started.call.snapshot.id);
    assert_eq!(summary.joined_count, 1);
    assert_eq!(summary.my_state.as_deref(), Some("ringing"));
}

#[tokio::test]
async fn declined_direct_call_writes_call_declined_and_a_cancel_still_writes_call_missed() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let dm = insert_dm(&db.pool, org, alice, bob).await;

    let media = FakeMediaPlane::new();
    let svc = make_call_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    let declined = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    svc.decline(&bob_c, declined.call.snapshot.id)
        .await
        .unwrap();

    let system_rows = |pool: PgPool| async move {
        sqlx::query(
            "SELECT body, payload->>'type' AS sys_type FROM messages \
             WHERE conversation_id = $1 AND kind = 'system' ORDER BY seq",
        )
        .bind(dm)
        .fetch_all(&pool)
        .await
        .unwrap()
        .into_iter()
        .map(|row| {
            (
                row.try_get::<String, _>("body").unwrap(),
                row.try_get::<String, _>("sys_type").unwrap(),
            )
        })
        .collect::<Vec<_>>()
    };
    assert_eq!(
        system_rows(db.pool.clone()).await,
        vec![(
            "Declined audio call from Alice.".to_owned(),
            "call_declined".to_owned()
        )],
        "a declined call writes one call_declined message and no call_missed"
    );

    let cancelled = svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    svc.cancel(&alice_c, cancelled.call.snapshot.id)
        .await
        .unwrap();

    let after_cancel = system_rows(db.pool.clone()).await;
    assert_eq!(
        after_cancel.last(),
        Some(&(
            "Missed audio call from Alice.".to_owned(),
            "call_missed".to_owned()
        )),
        "a cancelled, unanswered call still writes call_missed"
    );
    assert_eq!(after_cancel.len(), 2);
}
