//! PostgreSQL integration tests for mentions, Urgent/Buzz, and `system` message rules (W2-1 PR3a,
//! behaviours P1-P7).

use super::{Fixture, caller};
use achilles_auth::OrgRole;
use achilles_message::{CreateChannelInput, MessageError, SendMessageInput};
use serde_json::json;
use uuid::Uuid;

struct DirectMessage<'a> {
    conversation_id: Uuid,
    seq: i64,
    sender_org_id: Uuid,
    sender_id: Uuid,
    kind: &'a str,
    body: &'a str,
    payload: Option<serde_json::Value>,
    thread_root_id: Option<Uuid>,
    mention_user_ids: &'a [Uuid],
    has_mention_all: bool,
    buzzed_now: bool,
}

async fn insert_direct_message(
    pool: &sqlx::PgPool,
    msg: DirectMessage<'_>,
) -> Result<Uuid, sqlx::Error> {
    let msg_id = Uuid::now_v7();
    let client_key = format!("sys.{msg_id}");
    let hash = vec![0_u8; 32];
    sqlx::query(
        "INSERT INTO messages \
         (id, conversation_id, seq, sender_org_id, sender_id, client_msg_id, request_hash, \
          kind, body, payload, thread_root_id, mention_user_ids, has_mention_all, buzzed_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, \
                 CASE WHEN $14 THEN clock_timestamp() ELSE NULL END)",
    )
    .bind(msg_id)
    .bind(msg.conversation_id)
    .bind(msg.seq)
    .bind(msg.sender_org_id)
    .bind(msg.sender_id)
    .bind(client_key)
    .bind(hash)
    .bind(msg.kind)
    .bind(msg.body)
    .bind(msg.payload)
    .bind(msg.thread_root_id)
    .bind(msg.mention_user_ids)
    .bind(msg.has_mention_all)
    .bind(msg.buzzed_now)
    .execute(pool)
    .await?;
    Ok(msg_id)
}

#[tokio::test]
async fn p5_system_message_rejects_react_pin_and_reply() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_actor = f.create_user(org_id, "member", "Actor").await;
    let u_other = f.create_user(org_id, "admin", "Other").await;
    let c_actor = caller(org_id, u_actor, OrgRole::Member);
    let c_other = caller(org_id, u_other, OrgRole::Admin);

    let room = f
        .service
        .create_channel(
            &c_actor,
            CreateChannelInput {
                name: "system-rules".to_owned(),
                description: String::new(),
                member_ids: vec![u_other.to_string()],
            },
        )
        .await
        .unwrap();

    sqlx::query("UPDATE chat_channel_counters SET last_seq = 1 WHERE conversation_id = $1")
        .bind(room.id)
        .execute(&f.db.pool)
        .await
        .unwrap();

    let sys_id = insert_direct_message(
        &f.db.pool,
        DirectMessage {
            conversation_id: room.id,
            seq: 1,
            sender_org_id: org_id,
            sender_id: u_actor,
            kind: "system",
            body: "Actor added Other",
            payload: Some(json!({ "event": "member_added" })),
            thread_root_id: None,
            mention_user_ids: &[],
            has_mention_all: false,
            buzzed_now: false,
        },
    )
    .await
    .unwrap();

    assert!(matches!(
        f.service.react(&c_other, room.id, sys_id, "👍").await,
        Err(MessageError::Conflict(_))
    ));
    assert!(matches!(
        f.service.pin_message(&c_other, room.id, sys_id).await,
        Err(MessageError::Conflict(_))
    ));

    let reply_err = f
        .service
        .send_message(
            &c_other,
            room.id,
            SendMessageInput {
                body: "replying to system".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("sys-reply".to_owned()),
                thread_root_id: Some(sys_id.to_string()),
            },
        )
        .await
        .unwrap_err();
    match reply_err {
        MessageError::Invalid(errs) => assert_eq!(errs[0].field, "/threadRootId"),
        other => panic!("expected Invalid on /threadRootId, got {other:?}"),
    }

    f.finish().await;
}

#[tokio::test]
async fn p6_db_checks_enforce_kind_mentions_and_buzz_invariants() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_member = f.create_user(org_id, "member", "Alice").await;
    let c_member = caller(org_id, u_member, OrgRole::Member);

    let room = f
        .service
        .create_channel(
            &c_member,
            CreateChannelInput {
                name: "checks".to_owned(),
                description: String::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();

    // Existing text rows remain valid with default PR3a columns.
    let existing = f
        .service
        .send_message(
            &c_member,
            room.id,
            SendMessageInput {
                body: "plain text".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("ok-text".to_owned()),
                thread_root_id: None,
            },
        )
        .await
        .unwrap();

    let (kind, mentions, mention_all, buzzed_at): (String, Vec<Uuid>, bool, Option<String>) =
        sqlx::query_as(
            "SELECT kind, mention_user_ids, has_mention_all, buzzed_at::text \
             FROM messages WHERE id = $1",
        )
        .bind(existing.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(kind, "text");
    assert!(mentions.is_empty());
    assert!(!mention_all);
    assert!(buzzed_at.is_none());

    // 1. A system row with a thread_root_id is rejected.
    assert!(
        insert_direct_message(
            &f.db.pool,
            DirectMessage {
                conversation_id: room.id,
                seq: 2,
                sender_org_id: org_id,
                sender_id: u_member,
                kind: "system",
                body: "bad sys reply",
                payload: Some(json!({ "kind": "info" })),
                thread_root_id: Some(existing.id),
                mention_user_ids: &[],
                has_mention_all: false,
                buzzed_now: false,
            },
        )
        .await
        .is_err()
    );

    // 2. A system row with buzzed_at set is rejected.
    assert!(
        insert_direct_message(
            &f.db.pool,
            DirectMessage {
                conversation_id: room.id,
                seq: 3,
                sender_org_id: org_id,
                sender_id: u_member,
                kind: "system",
                body: "bad sys buzzed",
                payload: Some(json!({ "kind": "info" })),
                thread_root_id: None,
                mention_user_ids: &[],
                has_mention_all: false,
                buzzed_now: true,
            },
        )
        .await
        .is_err()
    );

    // 3. A text row with a payload is rejected.
    assert!(
        insert_direct_message(
            &f.db.pool,
            DirectMessage {
                conversation_id: room.id,
                seq: 4,
                sender_org_id: org_id,
                sender_id: u_member,
                kind: "text",
                body: "bad text payload",
                payload: Some(json!({ "extra": true })),
                thread_root_id: None,
                mention_user_ids: &[],
                has_mention_all: false,
                buzzed_now: false,
            },
        )
        .await
        .is_err()
    );

    // 4. A card row with has_mention_all = true is rejected.
    assert!(
        insert_direct_message(
            &f.db.pool,
            DirectMessage {
                conversation_id: room.id,
                seq: 5,
                sender_org_id: org_id,
                sender_id: u_member,
                kind: "card",
                body: "bad card mention all",
                payload: Some(json!({ "card": 1 })),
                thread_root_id: None,
                mention_user_ids: &[],
                has_mention_all: true,
                buzzed_now: false,
            },
        )
        .await
        .is_err()
    );

    // 5. 51 mention ids on a text row is rejected.
    let too_many_mentions: Vec<Uuid> = (0..51).map(|_| Uuid::now_v7()).collect();
    assert!(
        insert_direct_message(
            &f.db.pool,
            DirectMessage {
                conversation_id: room.id,
                seq: 6,
                sender_org_id: org_id,
                sender_id: u_member,
                kind: "text",
                body: "too many mentions",
                payload: None,
                thread_root_id: None,
                mention_user_ids: &too_many_mentions,
                has_mention_all: false,
                buzzed_now: false,
            },
        )
        .await
        .is_err()
    );

    f.finish().await;
}

#[tokio::test]
async fn p7_buzz_recipient_row_survives_recipient_leave() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_sender = f.create_user(org_id, "member", "Sender").await;
    let u_recipient = f.create_user(org_id, "member", "Recipient").await;
    let c_sender = caller(org_id, u_sender, OrgRole::Member);
    let c_recipient = caller(org_id, u_recipient, OrgRole::Member);

    let room = f
        .service
        .create_channel(
            &c_sender,
            CreateChannelInput {
                name: "buzz-leave".to_owned(),
                description: String::new(),
                member_ids: vec![u_recipient.to_string()],
            },
        )
        .await
        .unwrap();

    let msg = f
        .service
        .send_message(
            &c_sender,
            room.id,
            SendMessageInput {
                body: "urgent".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("b-leave".to_owned()),
                thread_root_id: None,
            },
        )
        .await
        .unwrap();

    let buzz_id = Uuid::now_v7();
    let rec_row_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO message_buzzes \
         (id, conversation_id, message_id, sender_org_id, sender_id, is_all, client_key, request_hash) \
         VALUES ($1, $2, $3, $4, $5, false, 'k-1', $6)",
    )
    .bind(buzz_id)
    .bind(room.id)
    .bind(msg.id)
    .bind(org_id)
    .bind(u_sender)
    .bind(vec![1_u8; 32])
    .execute(&f.db.pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO message_buzz_recipients \
         (id, buzz_id, conversation_id, message_id, org_id, user_id) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(rec_row_id)
    .bind(buzz_id)
    .bind(room.id)
    .bind(msg.id)
    .bind(org_id)
    .bind(u_recipient)
    .execute(&f.db.pool)
    .await
    .unwrap();

    f.service
        .leave_conversation(&c_recipient, room.id)
        .await
        .unwrap();

    let member_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 \
         )",
    )
    .bind(room.id)
    .bind(u_recipient)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert!(!member_exists);

    let recipient_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM message_buzz_recipients WHERE id = $1 AND acknowledged_at IS NULL \
         )",
    )
    .bind(rec_row_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert!(recipient_exists);

    f.finish().await;
}

// =================================================================================================
// Pending PR3a service-API tests (behaviours P1-P4 and the buzz checks of P5).
// Uncomment once PR3a adds `mention_user_ids` / `has_mention_all` on `SendMessageInput` and the
// `buzz_message` / `ack_buzz` methods on `MessageService` (adjusting names if needed).
// =================================================================================================
// PR3a-PENDING: #[tokio::test(flavor = "multi_thread")]
// PR3a-PENDING: async fn p1_leave_racing_mention_all_never_targets_leaver_after_leave() {
// PR3a-PENDING:     use std::sync::Arc;
// PR3a-PENDING:     use tokio::sync::Barrier;
// PR3a-PENDING:
// PR3a-PENDING:     let f = Fixture::new().await;
// PR3a-PENDING:     let org_id = f.create_org("Org").await;
// PR3a-PENDING:     let u_sender = f.create_user(org_id, "member", "Sender").await;
// PR3a-PENDING:     let u_leaver = f.create_user(org_id, "member", "Leaver").await;
// PR3a-PENDING:     let c_sender = caller(org_id, u_sender, OrgRole::Member);
// PR3a-PENDING:     let c_leaver = caller(org_id, u_leaver, OrgRole::Member);
// PR3a-PENDING:
// PR3a-PENDING:     for round in 0..25 {
// PR3a-PENDING:         let room = f
// PR3a-PENDING:             .service
// PR3a-PENDING:             .create_channel(
// PR3a-PENDING:                 &c_sender,
// PR3a-PENDING:                 CreateChannelInput {
// PR3a-PENDING:                     name: format!("race-{round}"),
// PR3a-PENDING:                     description: String::new(),
// PR3a-PENDING:                     member_ids: vec![u_leaver.to_string()],
// PR3a-PENDING:                 },
// PR3a-PENDING:             )
// PR3a-PENDING:             .await
// PR3a-PENDING:             .unwrap();
// PR3a-PENDING:         let barrier = Arc::new(Barrier::new(2));
// PR3a-PENDING:         let svc1 = f.service.clone();
// PR3a-PENDING:         let svc2 = f.service.clone();
// PR3a-PENDING:         let b1 = barrier.clone();
// PR3a-PENDING:         let b2 = barrier.clone();
// PR3a-PENDING:         let cs = c_sender.clone();
// PR3a-PENDING:         let cl = c_leaver.clone();
// PR3a-PENDING:
// PR3a-PENDING:         let h_leave = tokio::spawn(async move {
// PR3a-PENDING:             b1.wait().await;
// PR3a-PENDING:             svc1.leave_conversation(&cl, room.id).await
// PR3a-PENDING:         });
// PR3a-PENDING:         let h_send = tokio::spawn(async move {
// PR3a-PENDING:             b2.wait().await;
// PR3a-PENDING:             svc2.send_message(
// PR3a-PENDING:                 &cs,
// PR3a-PENDING:                 room.id,
// PR3a-PENDING:                 SendMessageInput {
// PR3a-PENDING:                     body: "@all race".to_owned(),
// PR3a-PENDING:                     attachment_ids: Vec::new(),
// PR3a-PENDING:                     idempotency_key: Some(format!("race-{round}")),
// PR3a-PENDING:                     thread_root_id: None,
// PR3a-PENDING:                     mention_user_ids: Vec::new(),
// PR3a-PENDING:                     has_mention_all: true,
// PR3a-PENDING:                 },
// PR3a-PENDING:             )
// PR3a-PENDING:             .await
// PR3a-PENDING:         });
// PR3a-PENDING:
// PR3a-PENDING:         let (leave_res, send_res) = tokio::join!(h_leave, h_send);
// PR3a-PENDING:         leave_res.unwrap().unwrap();
// PR3a-PENDING:         let racing_msg = send_res.unwrap().unwrap();
// PR3a-PENDING:
// PR3a-PENDING:         // Any @all send strictly after the leave commits must never emit message.mentioned to leaver.
// PR3a-PENDING:         let after_msg = f
// PR3a-PENDING:             .service
// PR3a-PENDING:             .send_message(
// PR3a-PENDING:                 &c_sender,
// PR3a-PENDING:                 room.id,
// PR3a-PENDING:                 SendMessageInput {
// PR3a-PENDING:                     body: "@all after".to_owned(),
// PR3a-PENDING:                     attachment_ids: Vec::new(),
// PR3a-PENDING:                     idempotency_key: Some(format!("after-{round}")),
// PR3a-PENDING:                     thread_root_id: None,
// PR3a-PENDING:                     mention_user_ids: Vec::new(),
// PR3a-PENDING:                     has_mention_all: true,
// PR3a-PENDING:                 },
// PR3a-PENDING:             )
// PR3a-PENDING:             .await
// PR3a-PENDING:             .unwrap();
// PR3a-PENDING:         assert!(after_msg.seq > racing_msg.seq);
// PR3a-PENDING:         let post_leave_mentions: i64 = sqlx::query_scalar(
// PR3a-PENDING:             "SELECT count(*) FROM outbox_events \
// PR3a-PENDING:              WHERE aggregate_id = $1 AND event_type = 'message.mentioned' \
// PR3a-PENDING:                AND target_user_id = $2 AND (payload->>'messageId')::uuid = $3",
// PR3a-PENDING:         )
// PR3a-PENDING:         .bind(room.id)
// PR3a-PENDING:         .bind(u_leaver)
// PR3a-PENDING:         .bind(after_msg.id)
// PR3a-PENDING:         .fetch_one(&f.db.pool)
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:         assert_eq!(post_leave_mentions, 0);
// PR3a-PENDING:     }
// PR3a-PENDING:     f.finish().await;
// PR3a-PENDING: }
// PR3a-PENDING:
// PR3a-PENDING: #[tokio::test(flavor = "multi_thread")]
// PR3a-PENDING: async fn p2_buzz_racing_sender_leave_never_writes_buzz_after_leave() {
// PR3a-PENDING:     let f = Fixture::new().await;
// PR3a-PENDING:     let org_id = f.create_org("Org").await;
// PR3a-PENDING:     let u_sender = f.create_user(org_id, "member", "Sender").await;
// PR3a-PENDING:     let u_peer = f.create_user(org_id, "member", "Peer").await;
// PR3a-PENDING:     let c_sender = caller(org_id, u_sender, OrgRole::Member);
// PR3a-PENDING:     let room = f
// PR3a-PENDING:         .service
// PR3a-PENDING:         .create_channel(
// PR3a-PENDING:             &c_sender,
// PR3a-PENDING:             CreateChannelInput {
// PR3a-PENDING:                 name: "buzz-leave-race".to_owned(),
// PR3a-PENDING:                 description: String::new(),
// PR3a-PENDING:                 member_ids: vec![u_peer.to_string()],
// PR3a-PENDING:             },
// PR3a-PENDING:         )
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:     let msg = f
// PR3a-PENDING:         .service
// PR3a-PENDING:         .send_message(
// PR3a-PENDING:             &c_sender,
// PR3a-PENDING:             room.id,
// PR3a-PENDING:             SendMessageInput {
// PR3a-PENDING:                 body: "race".to_owned(),
// PR3a-PENDING:                 attachment_ids: Vec::new(),
// PR3a-PENDING:                 idempotency_key: Some("m".to_owned()),
// PR3a-PENDING:                 thread_root_id: None,
// PR3a-PENDING:                 mention_user_ids: Vec::new(),
// PR3a-PENDING:                 has_mention_all: false,
// PR3a-PENDING:             },
// PR3a-PENDING:         )
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:
// PR3a-PENDING:     let mut lock_tx = f.db.pool.begin().await.unwrap();
// PR3a-PENDING:     sqlx::query(
// PR3a-PENDING:         "SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 FOR UPDATE",
// PR3a-PENDING:     )
// PR3a-PENDING:     .bind(room.id)
// PR3a-PENDING:     .bind(u_sender)
// PR3a-PENDING:     .fetch_one(&mut *lock_tx)
// PR3a-PENDING:     .await
// PR3a-PENDING:     .unwrap();
// PR3a-PENDING:
// PR3a-PENDING:     let svc = f.service.clone();
// PR3a-PENDING:     let cs = c_sender.clone();
// PR3a-PENDING:     let buzz_handle = tokio::spawn(async move {
// PR3a-PENDING:         svc.buzz_message(&cs, room.id, msg.id, vec![u_peer.to_string()], false, Some("b1".to_owned())).await
// PR3a-PENDING:     });
// PR3a-PENDING:     tokio::time::sleep(std::time::Duration::from_millis(150)).await;
// PR3a-PENDING:     sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
// PR3a-PENDING:         .bind(room.id)
// PR3a-PENDING:         .bind(u_sender)
// PR3a-PENDING:         .execute(&mut *lock_tx)
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:     lock_tx.commit().await.unwrap();
// PR3a-PENDING:
// PR3a-PENDING:     assert!(matches!(buzz_handle.await.unwrap(), Err(MessageError::NotFound)));
// PR3a-PENDING:     let count: i64 = sqlx::query_scalar("SELECT count(*) FROM message_buzzes WHERE message_id = $1")
// PR3a-PENDING:         .bind(msg.id)
// PR3a-PENDING:         .fetch_one(&f.db.pool)
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:     assert_eq!(count, 0);
// PR3a-PENDING:     f.finish().await;
// PR3a-PENDING: }
// PR3a-PENDING:
// PR3a-PENDING: #[tokio::test(flavor = "multi_thread")]
// PR3a-PENDING: async fn p3_ack_racing_second_buzz_leaves_second_buzz_pending() {
// PR3a-PENDING:     let f = Fixture::new().await;
// PR3a-PENDING:     let org_id = f.create_org("Org").await;
// PR3a-PENDING:     let u_sender = f.create_user(org_id, "member", "Sender").await;
// PR3a-PENDING:     let u_peer = f.create_user(org_id, "member", "Peer").await;
// PR3a-PENDING:     let c_sender = caller(org_id, u_sender, OrgRole::Member);
// PR3a-PENDING:     let c_peer = caller(org_id, u_peer, OrgRole::Member);
// PR3a-PENDING:     let room = f
// PR3a-PENDING:         .service
// PR3a-PENDING:         .create_channel(
// PR3a-PENDING:             &c_sender,
// PR3a-PENDING:             CreateChannelInput {
// PR3a-PENDING:                 name: "ack-race".to_owned(),
// PR3a-PENDING:                 description: String::new(),
// PR3a-PENDING:                 member_ids: vec![u_peer.to_string()],
// PR3a-PENDING:             },
// PR3a-PENDING:         )
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:     let msg = f
// PR3a-PENDING:         .service
// PR3a-PENDING:         .send_message(
// PR3a-PENDING:             &c_sender,
// PR3a-PENDING:             room.id,
// PR3a-PENDING:             SendMessageInput {
// PR3a-PENDING:                 body: "wake".to_owned(),
// PR3a-PENDING:                 attachment_ids: Vec::new(),
// PR3a-PENDING:                 idempotency_key: Some("m".to_owned()),
// PR3a-PENDING:                 thread_root_id: None,
// PR3a-PENDING:                 mention_user_ids: Vec::new(),
// PR3a-PENDING:                 has_mention_all: false,
// PR3a-PENDING:             },
// PR3a-PENDING:         )
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:     let first_buzz = f
// PR3a-PENDING:         .service
// PR3a-PENDING:         .buzz_message(&c_sender, room.id, msg.id, vec![u_peer.to_string()], false, Some("b1".to_owned()))
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:
// PR3a-PENDING:     // Hold FOR UPDATE on the first recipient row so ack waits until the second buzz commits.
// PR3a-PENDING:     let mut lock_tx = f.db.pool.begin().await.unwrap();
// PR3a-PENDING:     sqlx::query("SELECT 1 FROM message_buzz_recipients WHERE buzz_id = $1 AND user_id = $2 FOR UPDATE")
// PR3a-PENDING:         .bind(first_buzz.id)
// PR3a-PENDING:         .bind(u_peer)
// PR3a-PENDING:         .fetch_one(&mut *lock_tx)
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:     let svc_ack = f.service.clone();
// PR3a-PENDING:     let cp = c_peer.clone();
// PR3a-PENDING:     let ack_handle = tokio::spawn(async move { svc_ack.ack_buzz(&cp, room.id, msg.id).await });
// PR3a-PENDING:     tokio::time::sleep(std::time::Duration::from_millis(100)).await;
// PR3a-PENDING:     lock_tx.commit().await.unwrap();
// PR3a-PENDING:     let second_buzz = f
// PR3a-PENDING:         .service
// PR3a-PENDING:         .buzz_message(&c_sender, room.id, msg.id, vec![u_peer.to_string()], false, Some("b2".to_owned()))
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:     ack_handle.await.unwrap().unwrap();
// PR3a-PENDING:
// PR3a-PENDING:     let second_ack: Option<String> = sqlx::query_scalar(
// PR3a-PENDING:         "SELECT acknowledged_at::text FROM message_buzz_recipients WHERE buzz_id = $1 AND user_id = $2",
// PR3a-PENDING:     )
// PR3a-PENDING:     .bind(second_buzz.id)
// PR3a-PENDING:     .bind(u_peer)
// PR3a-PENDING:     .fetch_one(&f.db.pool)
// PR3a-PENDING:     .await
// PR3a-PENDING:     .unwrap();
// PR3a-PENDING:     assert!(second_ack.is_none());
// PR3a-PENDING:     f.finish().await;
// PR3a-PENDING: }
// PR3a-PENDING:
// PR3a-PENDING: #[tokio::test]
// PR3a-PENDING: async fn p4_targeted_outbox_rows_use_recipient_roster_org_id() {
// PR3a-PENDING:     use achilles_message::ConversationOutcome;
// PR3a-PENDING:     let f = Fixture::new().await;
// PR3a-PENDING:     let org_a = f.create_org("OrgA").await;
// PR3a-PENDING:     let org_b = f.create_org("OrgB").await;
// PR3a-PENDING:     let u_a = f.create_user(org_a, "member", "Alice").await;
// PR3a-PENDING:     let u_b = f.create_user(org_b, "member", "Bob").await;
// PR3a-PENDING:     f.accept_external_contact(org_a, u_a, "a@a.test", org_b, u_b, "b@b.test").await;
// PR3a-PENDING:     let c_a = caller(org_a, u_a, OrgRole::Member);
// PR3a-PENDING:     let ext = match f.service.create_ext_dm_with_id(&c_a, Uuid::now_v7(), u_b).await.unwrap() {
// PR3a-PENDING:         ConversationOutcome::Created(c) | ConversationOutcome::Existing(c) => c,
// PR3a-PENDING:     };
// PR3a-PENDING:     let msg = f
// PR3a-PENDING:         .service
// PR3a-PENDING:         .send_message(
// PR3a-PENDING:             &c_a,
// PR3a-PENDING:             ext.id,
// PR3a-PENDING:             SendMessageInput {
// PR3a-PENDING:                 body: "hi @Bob".to_owned(),
// PR3a-PENDING:                 attachment_ids: Vec::new(),
// PR3a-PENDING:                 idempotency_key: Some("ext-m".to_owned()),
// PR3a-PENDING:                 thread_root_id: None,
// PR3a-PENDING:                 mention_user_ids: vec![u_b.to_string()],
// PR3a-PENDING:                 has_mention_all: false,
// PR3a-PENDING:             },
// PR3a-PENDING:         )
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:     f.service
// PR3a-PENDING:         .buzz_message(&c_a, ext.id, msg.id, vec![u_b.to_string()], false, Some("ext-b".to_owned()))
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:     let targets: Vec<(String, Uuid)> = sqlx::query_as(
// PR3a-PENDING:         "SELECT event_type, target_org_id FROM outbox_events \
// PR3a-PENDING:          WHERE aggregate_id = $1 AND event_type IN ('message.mentioned', 'message.buzzed')",
// PR3a-PENDING:     )
// PR3a-PENDING:     .bind(ext.id)
// PR3a-PENDING:     .fetch_all(&f.db.pool)
// PR3a-PENDING:     .await
// PR3a-PENDING:     .unwrap();
// PR3a-PENDING:     assert_eq!(targets, vec![("message.mentioned".to_owned(), org_b), ("message.buzzed".to_owned(), org_b)]);
// PR3a-PENDING:     f.finish().await;
// PR3a-PENDING: }
// PR3a-PENDING:
// PR3a-PENDING: #[tokio::test]
// PR3a-PENDING: async fn p5_system_message_buzz_actor_is_conflict_and_other_is_permission_denied() {
// PR3a-PENDING:     let f = Fixture::new().await;
// PR3a-PENDING:     let org_id = f.create_org("Org").await;
// PR3a-PENDING:     let u_actor = f.create_user(org_id, "member", "Actor").await;
// PR3a-PENDING:     let u_other = f.create_user(org_id, "admin", "Other").await;
// PR3a-PENDING:     let c_actor = caller(org_id, u_actor, OrgRole::Member);
// PR3a-PENDING:     let c_other = caller(org_id, u_other, OrgRole::Admin);
// PR3a-PENDING:     let room = f
// PR3a-PENDING:         .service
// PR3a-PENDING:         .create_channel(
// PR3a-PENDING:             &c_actor,
// PR3a-PENDING:             CreateChannelInput {
// PR3a-PENDING:                 name: "sys-buzz".to_owned(),
// PR3a-PENDING:                 description: String::new(),
// PR3a-PENDING:                 member_ids: vec![u_other.to_string()],
// PR3a-PENDING:             },
// PR3a-PENDING:         )
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:     sqlx::query("UPDATE chat_channel_counters SET last_seq = 1 WHERE conversation_id = $1")
// PR3a-PENDING:         .bind(room.id)
// PR3a-PENDING:         .execute(&f.db.pool)
// PR3a-PENDING:         .await
// PR3a-PENDING:         .unwrap();
// PR3a-PENDING:     let sys_id = insert_direct_message(
// PR3a-PENDING:         &f.db.pool,
// PR3a-PENDING:         room.id,
// PR3a-PENDING:         1,
// PR3a-PENDING:         org_id,
// PR3a-PENDING:         u_actor,
// PR3a-PENDING:         "system",
// PR3a-PENDING:         "Actor joined",
// PR3a-PENDING:         Some(json!({ "event": "joined" })),
// PR3a-PENDING:         None,
// PR3a-PENDING:         &[],
// PR3a-PENDING:         false,
// PR3a-PENDING:         false,
// PR3a-PENDING:     )
// PR3a-PENDING:     .await
// PR3a-PENDING:     .unwrap();
// PR3a-PENDING:     assert!(matches!(
// PR3a-PENDING:         f.service.buzz_message(&c_actor, room.id, sys_id, vec![u_other.to_string()], false, Some("b-act".to_owned())).await,
// PR3a-PENDING:         Err(MessageError::Conflict(_))
// PR3a-PENDING:     ));
// PR3a-PENDING:     assert!(matches!(
// PR3a-PENDING:         f.service.buzz_message(&c_other, room.id, sys_id, vec![u_actor.to_string()], false, Some("b-oth".to_owned())).await,
// PR3a-PENDING:         Err(MessageError::PermissionDenied)
// PR3a-PENDING:     ));
// PR3a-PENDING:     f.finish().await;
// PR3a-PENDING: }
