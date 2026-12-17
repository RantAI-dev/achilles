//! PostgreSQL integration tests for mentions, Urgent/Buzz, and `system` message rules (W2-1 PR3a,
//! behaviours P1-P7).

use super::{Fixture, caller};
use achilles_auth::OrgRole;
use achilles_message::{
    CreateChannelInput, GroupMentionNotice, MessageError, ResolvedMentionGroup, SendMessageInput,
};
use serde_json::json;
use uuid::Uuid;

pub(super) struct DirectMessage<'a> {
    pub(super) conversation_id: Uuid,
    pub(super) seq: i64,
    pub(super) sender_org_id: Uuid,
    pub(super) sender_id: Uuid,
    pub(super) kind: &'a str,
    pub(super) body: &'a str,
    pub(super) payload: Option<serde_json::Value>,
    pub(super) thread_root_id: Option<Uuid>,
    pub(super) mention_user_ids: &'a [Uuid],
    pub(super) has_mention_all: bool,
    pub(super) buzzed_now: bool,
}

pub(super) async fn insert_direct_message(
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
                is_external: false,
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
                ..Default::default()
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
                is_external: false,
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
                ..Default::default()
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
                is_external: false,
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
                ..Default::default()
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
// PR3a service-API tests (behaviours P1-P4 and the buzz checks of P5).
// =================================================================================================
#[tokio::test(flavor = "multi_thread")]
async fn p1_leave_racing_mention_all_never_targets_leaver_after_leave() {
    use std::sync::Arc;
    use tokio::sync::Barrier;

    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_sender = f.create_user(org_id, "member", "Sender").await;
    let u_leaver = f.create_user(org_id, "member", "Leaver").await;
    let c_sender = caller(org_id, u_sender, OrgRole::Member);
    let c_leaver = caller(org_id, u_leaver, OrgRole::Member);

    for round in 0..25 {
        let room = f
            .service
            .create_channel(
                &c_sender,
                CreateChannelInput {
                    is_external: false,
                    name: format!("race-{round}"),
                    description: String::new(),
                    member_ids: vec![u_leaver.to_string()],
                },
            )
            .await
            .unwrap();
        let barrier = Arc::new(Barrier::new(2));
        let svc1 = f.service.clone();
        let svc2 = f.service.clone();
        let b1 = barrier.clone();
        let b2 = barrier.clone();
        let cs = c_sender.clone();
        let cl = c_leaver.clone();

        let h_leave = tokio::spawn(async move {
            b1.wait().await;
            svc1.leave_conversation(&cl, room.id).await
        });
        let h_send = tokio::spawn(async move {
            b2.wait().await;
            svc2.send_message(
                &cs,
                room.id,
                SendMessageInput {
                    body: "@all race".to_owned(),
                    attachment_ids: Vec::new(),
                    idempotency_key: Some(format!("race-{round}")),
                    thread_root_id: None,
                    mention_user_ids: Vec::new(),
                    has_mention_all: true,
                    mention_groups: Vec::new(),
                },
            )
            .await
        });

        let (leave_res, send_res) = tokio::join!(h_leave, h_send);
        leave_res.unwrap().unwrap();
        let racing_msg = send_res.unwrap().unwrap();

        // Any @all send strictly after the leave commits must never emit message.mentioned to leaver.
        let after_msg = f
            .service
            .send_message(
                &c_sender,
                room.id,
                SendMessageInput {
                    body: "@all after".to_owned(),
                    attachment_ids: Vec::new(),
                    idempotency_key: Some(format!("after-{round}")),
                    thread_root_id: None,
                    mention_user_ids: Vec::new(),
                    has_mention_all: true,
                    mention_groups: Vec::new(),
                },
            )
            .await
            .unwrap();
        assert!(after_msg.seq > racing_msg.seq);
        let post_leave_mentions: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM outbox_events \
             WHERE aggregate_id = $1 AND event_type = 'message.mentioned' \
               AND target_user_id = $2 AND (payload->>'messageId')::uuid = $3",
        )
        .bind(room.id)
        .bind(u_leaver)
        .bind(after_msg.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
        assert_eq!(post_leave_mentions, 0);
    }
    f.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn p2_buzz_racing_sender_leave_never_writes_buzz_after_leave() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_sender = f.create_user(org_id, "member", "Sender").await;
    let u_peer = f.create_user(org_id, "member", "Peer").await;
    let c_sender = caller(org_id, u_sender, OrgRole::Member);
    let room = f
        .service
        .create_channel(
            &c_sender,
            CreateChannelInput {
                is_external: false,
                name: "buzz-leave-race".to_owned(),
                description: String::new(),
                member_ids: vec![u_peer.to_string()],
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
                body: "race".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("m".to_owned()),
                thread_root_id: None,
                mention_user_ids: Vec::new(),
                has_mention_all: false,
                mention_groups: Vec::new(),
            },
        )
        .await
        .unwrap();

    let mut lock_tx = f.db.pool.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 FOR UPDATE",
    )
    .bind(room.id)
    .bind(u_sender)
    .fetch_one(&mut *lock_tx)
    .await
    .unwrap();

    let svc = f.service.clone();
    let cs = c_sender.clone();
    let buzz_handle = tokio::spawn(async move {
        svc.buzz_message(
            &cs,
            room.id,
            msg.id,
            vec![u_peer.to_string()],
            false,
            Some("b1".to_owned()),
        )
        .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
        .bind(room.id)
        .bind(u_sender)
        .execute(&mut *lock_tx)
        .await
        .unwrap();
    lock_tx.commit().await.unwrap();

    assert!(matches!(
        buzz_handle.await.unwrap(),
        Err(MessageError::NotFound)
    ));
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message_buzzes WHERE message_id = $1")
            .bind(msg.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(count, 0);
    f.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn p3_ack_racing_second_buzz_leaves_second_buzz_pending() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_sender = f.create_user(org_id, "member", "Sender").await;
    let u_peer = f.create_user(org_id, "member", "Peer").await;
    let c_sender = caller(org_id, u_sender, OrgRole::Member);
    let c_peer = caller(org_id, u_peer, OrgRole::Member);
    let room = f
        .service
        .create_channel(
            &c_sender,
            CreateChannelInput {
                is_external: false,
                name: "ack-race".to_owned(),
                description: String::new(),
                member_ids: vec![u_peer.to_string()],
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
                body: "wake".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("m".to_owned()),
                thread_root_id: None,
                mention_user_ids: Vec::new(),
                has_mention_all: false,
                mention_groups: Vec::new(),
            },
        )
        .await
        .unwrap();
    let first_buzz = f
        .service
        .buzz_message(
            &c_sender,
            room.id,
            msg.id,
            vec![u_peer.to_string()],
            false,
            Some("b1".to_owned()),
        )
        .await
        .unwrap();

    // Hold FOR UPDATE on the first recipient row so ack waits until the second buzz commits.
    let mut lock_tx = f.db.pool.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM message_buzz_recipients WHERE buzz_id = $1 AND user_id = $2 FOR UPDATE",
    )
    .bind(first_buzz.id)
    .bind(u_peer)
    .fetch_one(&mut *lock_tx)
    .await
    .unwrap();
    let svc_ack = f.service.clone();
    let cp = c_peer.clone();
    let ack_handle = tokio::spawn(async move { svc_ack.ack_buzz(&cp, room.id, msg.id).await });
    // Wait until the ack's SELECT is blocked on the row lock, so its snapshot predates the second
    // buzz; a fixed sleep let the SELECT start late under load and see both rows.
    let mut waited = 0;
    loop {
        let blocked: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock' \
               AND query LIKE '%FOR UPDATE OF mbr%'",
        )
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
        if blocked > 0 {
            break;
        }
        waited += 1;
        assert!(
            waited < 500,
            "the ack never blocked on the recipient row lock"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let second_buzz = f
        .service
        .buzz_message(
            &c_sender,
            room.id,
            msg.id,
            vec![u_peer.to_string()],
            false,
            Some("b2".to_owned()),
        )
        .await
        .unwrap();
    lock_tx.commit().await.unwrap();
    ack_handle.await.unwrap().unwrap();

    let second_ack: Option<String> = sqlx::query_scalar(
        "SELECT acknowledged_at::text FROM message_buzz_recipients WHERE buzz_id = $1 AND user_id = $2",
    )
    .bind(second_buzz.id)
    .bind(u_peer)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert!(second_ack.is_none());
    f.finish().await;
}

#[tokio::test]
async fn p4_targeted_outbox_rows_use_recipient_roster_org_id() {
    use achilles_message::ConversationOutcome;
    let f = Fixture::new().await;
    let org_a = f.create_org("OrgA").await;
    let org_b = f.create_org("OrgB").await;
    let u_a = f.create_user(org_a, "member", "Alice").await;
    let u_b = f.create_user(org_b, "member", "Bob").await;
    f.accept_external_contact(org_a, u_a, "a@a.test", org_b, u_b, "b@b.test")
        .await;
    let c_a = caller(org_a, u_a, OrgRole::Member);
    let ext = match f
        .service
        .create_ext_dm_with_id(&c_a, Uuid::now_v7(), u_b)
        .await
        .unwrap()
    {
        ConversationOutcome::Created(c) | ConversationOutcome::Existing(c) => c,
    };
    let msg = f
        .service
        .send_message(
            &c_a,
            ext.id,
            SendMessageInput {
                body: "hi @Bob".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("ext-m".to_owned()),
                thread_root_id: None,
                mention_user_ids: vec![u_b.to_string()],
                has_mention_all: false,
                mention_groups: Vec::new(),
            },
        )
        .await
        .unwrap();
    f.service
        .buzz_message(
            &c_a,
            ext.id,
            msg.id,
            vec![u_b.to_string()],
            false,
            Some("ext-b".to_owned()),
        )
        .await
        .unwrap();
    let targets: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT event_type, target_org_id FROM outbox_events \
         WHERE aggregate_id = $1 AND event_type IN ('message.mentioned', 'message.buzzed')",
    )
    .bind(ext.id)
    .fetch_all(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(
        targets,
        vec![
            ("message.mentioned".to_owned(), org_b),
            ("message.buzzed".to_owned(), org_b)
        ]
    );
    f.finish().await;
}

#[tokio::test]
async fn p5_system_message_buzz_actor_is_conflict_and_other_is_permission_denied() {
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
                is_external: false,
                name: "sys-buzz".to_owned(),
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
            body: "Actor joined",
            payload: Some(json!({ "event": "joined" })),
            thread_root_id: None,
            mention_user_ids: &[],
            has_mention_all: false,
            buzzed_now: false,
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        f.service
            .buzz_message(
                &c_actor,
                room.id,
                sys_id,
                vec![u_other.to_string()],
                false,
                Some("b-act".to_owned())
            )
            .await,
        Err(MessageError::Conflict(_))
    ));
    assert!(matches!(
        f.service
            .buzz_message(
                &c_other,
                room.id,
                sys_id,
                vec![u_actor.to_string()],
                false,
                Some("b-oth".to_owned())
            )
            .await,
        Err(MessageError::PermissionDenied)
    ));
    f.finish().await;
}

/// Inserts a user group row, so a send that names it sees a live group (W2-15: a send re-checks
/// the groups it names).
async fn insert_user_group(pool: &sqlx::PgPool, org_id: Uuid, group_id: Uuid) {
    let handle = format!("grp-{}", group_id.simple());
    sqlx::query(
        "INSERT INTO user_groups (id, org_id, handle, name) VALUES ($1, $2, $3, 'engineers')",
    )
    .bind(group_id)
    .bind(org_id)
    .bind(handle)
    .execute(pool)
    .await
    .unwrap();
}

/// Outbox recipients of `message.mentioned` for one message, sorted, so a duplicate shows up.
async fn mentioned_targets(
    pool: &sqlx::PgPool,
    conversation_id: Uuid,
    message_id: Uuid,
) -> Vec<Uuid> {
    let mut ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT target_user_id FROM outbox_events \
         WHERE aggregate_id = $1 AND event_type = 'message.mentioned' \
           AND (payload->>'messageId')::uuid = $2",
    )
    .bind(conversation_id)
    .bind(message_id)
    .fetch_all(pool)
    .await
    .unwrap();
    ids.sort();
    ids
}

/// W2-12: a group mention notifies each group member who is in the conversation, once, and never
/// the sender. A member outside the conversation is notified of nothing and counted in the hint.
#[tokio::test]
async fn w2_12_group_mention_notifies_conversation_members_once_and_never_the_sender() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_sender = f.create_user(org_id, "member", "Sender").await;
    let u_a = f.create_user(org_id, "member", "Ann").await;
    let u_b = f.create_user(org_id, "member", "Ben").await;
    // Cy is in the group but not in the room: the resolver reports them in `outside_count`.
    f.create_user(org_id, "member", "Cy").await;
    let c_sender = caller(org_id, u_sender, OrgRole::Member);

    let room = f
        .service
        .create_channel(
            &c_sender,
            CreateChannelInput {
                is_external: false,
                name: "groups".to_owned(),
                description: String::new(),
                member_ids: vec![u_a.to_string(), u_b.to_string()],
            },
        )
        .await
        .unwrap();
    let group_id = Uuid::from_u128(0x0057_2012);
    insert_user_group(&f.db.pool, org_id, group_id).await;

    // Ann is also mentioned directly, so she must still be notified only once.
    let input = SendMessageInput {
        body: "@engineers and @Ann look".to_owned(),
        attachment_ids: Vec::new(),
        idempotency_key: Some("w212-group-once".to_owned()),
        thread_root_id: None,
        mention_user_ids: vec![u_a.to_string()],
        has_mention_all: false,
        // The sender is listed on purpose: the planner must still skip them.
        mention_groups: vec![ResolvedMentionGroup {
            group_id,
            visible: true,
            member_ids: vec![u_sender, u_a, u_b],
            outside_count: 1,
        }],
    };
    let outcome = f
        .service
        .send_message_with_pre_errors_outcome(&c_sender, room.id, input, Vec::new())
        .await
        .unwrap();

    assert_eq!(outcome.message.mention_group_ids, vec![group_id]);
    assert_eq!(
        outcome.group_mention_notices,
        vec![GroupMentionNotice {
            group_id,
            not_in_conversation: 1,
        }]
    );
    let mut expected = vec![u_a, u_b];
    expected.sort();
    assert_eq!(
        mentioned_targets(&f.db.pool, room.id, outcome.message.id).await,
        expected
    );
    f.finish().await;
}

/// W2-12: `@all` plus a group notifies each conversation member once, and a replayed send returns
/// the stored message with no group hint, while the same key with another group conflicts.
#[tokio::test]
async fn w2_12_group_mention_dedupes_with_mention_all_and_checks_the_hash() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_sender = f.create_user(org_id, "member", "Sender").await;
    let u_a = f.create_user(org_id, "member", "Ann").await;
    let u_b = f.create_user(org_id, "member", "Ben").await;
    let c_sender = caller(org_id, u_sender, OrgRole::Member);

    let room = f
        .service
        .create_channel(
            &c_sender,
            CreateChannelInput {
                is_external: false,
                name: "groups-all".to_owned(),
                description: String::new(),
                member_ids: vec![u_a.to_string(), u_b.to_string()],
            },
        )
        .await
        .unwrap();
    let group_id = Uuid::from_u128(0x0057_2013);
    let other_group = Uuid::from_u128(0x0057_2014);
    insert_user_group(&f.db.pool, org_id, group_id).await;
    insert_user_group(&f.db.pool, org_id, other_group).await;
    let send = |groups: Vec<Uuid>| SendMessageInput {
        body: "@all and @engineers".to_owned(),
        attachment_ids: Vec::new(),
        idempotency_key: Some("w212-group-all".to_owned()),
        thread_root_id: None,
        mention_user_ids: Vec::new(),
        has_mention_all: true,
        mention_groups: groups
            .into_iter()
            .map(|group_id| ResolvedMentionGroup {
                group_id,
                visible: true,
                member_ids: vec![u_a, u_b],
                outside_count: 0,
            })
            .collect(),
    };

    let first = f
        .service
        .send_message_with_pre_errors_outcome(&c_sender, room.id, send(vec![group_id]), Vec::new())
        .await
        .unwrap();
    let mut expected = vec![u_a, u_b];
    expected.sort();
    assert_eq!(
        mentioned_targets(&f.db.pool, room.id, first.message.id).await,
        expected
    );
    assert!(first.group_mention_notices.is_empty());

    let replay = f
        .service
        .send_message_with_pre_errors_outcome(&c_sender, room.id, send(vec![group_id]), Vec::new())
        .await
        .unwrap();
    assert_eq!(replay.message.id, first.message.id);
    assert!(replay.group_mention_notices.is_empty());

    assert!(matches!(
        f.service
            .send_message_with_pre_errors_outcome(
                &c_sender,
                room.id,
                send(vec![other_group]),
                Vec::new()
            )
            .await,
        Err(MessageError::Conflict(_))
    ));
    f.finish().await;
}

/// W2-15: a group deleted between the handler's resolution and the send's commit is not stored,
/// notifies nobody and yields no hint, because the send re-checks the group under a share lock.
#[tokio::test]
async fn w2_15_group_deleted_after_resolution_is_not_stored_or_notified() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_sender = f.create_user(org_id, "member", "Sender").await;
    let u_a = f.create_user(org_id, "member", "Ann").await;
    let c_sender = caller(org_id, u_sender, OrgRole::Member);

    let room = f
        .service
        .create_channel(
            &c_sender,
            CreateChannelInput {
                is_external: false,
                name: "deleted-group".to_owned(),
                description: String::new(),
                member_ids: vec![u_a.to_string()],
            },
        )
        .await
        .unwrap();
    let group_id = Uuid::from_u128(0x0057_2015);
    insert_user_group(&f.db.pool, org_id, group_id).await;

    // The handler resolved the group while it still existed; the delete commits before the send.
    let resolved = ResolvedMentionGroup {
        group_id,
        visible: true,
        member_ids: vec![u_a],
        outside_count: 2,
    };
    sqlx::query("DELETE FROM user_groups WHERE id = $1")
        .bind(group_id)
        .execute(&f.db.pool)
        .await
        .unwrap();

    let outcome = f
        .service
        .send_message_with_pre_errors_outcome(
            &c_sender,
            room.id,
            SendMessageInput {
                body: "@engineers ship it".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("w215-deleted-group".to_owned()),
                thread_root_id: None,
                mention_user_ids: Vec::new(),
                has_mention_all: false,
                mention_groups: vec![resolved],
            },
            Vec::new(),
        )
        .await
        .unwrap();

    assert!(outcome.message.mention_group_ids.is_empty());
    assert!(outcome.group_mention_notices.is_empty());
    assert!(
        mentioned_targets(&f.db.pool, room.id, outcome.message.id)
            .await
            .is_empty()
    );
    f.finish().await;
}

/// W2-15: a replay returns the first send's group hints, read back from the stored message.
#[tokio::test]
async fn w2_15_replay_returns_the_first_group_notices() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_sender = f.create_user(org_id, "member", "Sender").await;
    let u_a = f.create_user(org_id, "member", "Ann").await;
    let c_sender = caller(org_id, u_sender, OrgRole::Member);

    let room = f
        .service
        .create_channel(
            &c_sender,
            CreateChannelInput {
                is_external: false,
                name: "replay-notices".to_owned(),
                description: String::new(),
                member_ids: vec![u_a.to_string()],
            },
        )
        .await
        .unwrap();
    let group_id = Uuid::from_u128(0x0057_2016);
    insert_user_group(&f.db.pool, org_id, group_id).await;

    let send = || SendMessageInput {
        body: "@engineers standup".to_owned(),
        attachment_ids: Vec::new(),
        idempotency_key: Some("w215-replay-notices".to_owned()),
        thread_root_id: None,
        mention_user_ids: Vec::new(),
        has_mention_all: false,
        mention_groups: vec![ResolvedMentionGroup {
            group_id,
            visible: true,
            member_ids: vec![u_a],
            outside_count: 3,
        }],
    };
    let first = f
        .service
        .send_message_with_pre_errors_outcome(&c_sender, room.id, send(), Vec::new())
        .await
        .unwrap();
    let expected = vec![GroupMentionNotice {
        group_id,
        not_in_conversation: 3,
    }];
    assert_eq!(first.group_mention_notices, expected);

    let replay = f
        .service
        .send_message_with_pre_errors_outcome(&c_sender, room.id, send(), Vec::new())
        .await
        .unwrap();
    assert_eq!(replay.message.id, first.message.id);
    assert_eq!(replay.group_mention_notices, expected);
    f.finish().await;
}

#[tokio::test]
async fn w2_15_stored_notices_are_camel_case_and_legacy_or_unreadable_rows_still_replay() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_sender = f.create_user(org_id, "member", "Sender").await;
    let u_a = f.create_user(org_id, "member", "Ann").await;
    let c_sender = caller(org_id, u_sender, OrgRole::Member);
    let room = f
        .service
        .create_channel(
            &c_sender,
            CreateChannelInput {
                is_external: false,
                name: "notices-shape".to_owned(),
                description: String::new(),
                member_ids: vec![u_a.to_string()],
            },
        )
        .await
        .unwrap();
    let group_id = Uuid::from_u128(0x0057_2017);
    insert_user_group(&f.db.pool, org_id, group_id).await;

    let send = || SendMessageInput {
        body: "@engineers shape".to_owned(),
        attachment_ids: Vec::new(),
        idempotency_key: Some("w215-notices-shape".to_owned()),
        thread_root_id: None,
        mention_user_ids: Vec::new(),
        has_mention_all: false,
        mention_groups: vec![ResolvedMentionGroup {
            group_id,
            visible: true,
            member_ids: vec![u_a],
            outside_count: 2,
        }],
    };
    let first = f
        .service
        .send_message_with_pre_errors_outcome(&c_sender, room.id, send(), Vec::new())
        .await
        .unwrap();
    let message_id = first.message.id;
    let expected = vec![GroupMentionNotice {
        group_id,
        not_in_conversation: 2,
    }];

    // The stored JSON uses the same camelCase keys as the API.
    let stored: serde_json::Value =
        sqlx::query_scalar("SELECT mention_group_notices FROM messages WHERE id = $1")
            .bind(message_id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(
        stored,
        json!([{ "groupId": group_id.hyphenated().to_string(), "notInConversation": 2 }])
    );

    // A row written with the old snake_case keys still replays its hint.
    sqlx::query("UPDATE messages SET mention_group_notices = $2 WHERE id = $1")
        .bind(message_id)
        .bind(json!([{ "group_id": group_id.hyphenated().to_string(), "not_in_conversation": 2 }]))
        .execute(&f.db.pool)
        .await
        .unwrap();
    let legacy = f
        .service
        .send_message_with_pre_errors_outcome(&c_sender, room.id, send(), Vec::new())
        .await
        .unwrap();
    assert_eq!(legacy.message.id, message_id);
    assert_eq!(legacy.group_mention_notices, expected);

    // An unreadable row replays the message with no hint instead of failing with a 500.
    sqlx::query("UPDATE messages SET mention_group_notices = $2 WHERE id = $1")
        .bind(message_id)
        .bind(json!({ "unexpected": true }))
        .execute(&f.db.pool)
        .await
        .unwrap();
    let unreadable = f
        .service
        .send_message_with_pre_errors_outcome(&c_sender, room.id, send(), Vec::new())
        .await
        .unwrap();
    assert_eq!(unreadable.message.id, message_id);
    assert_eq!(
        unreadable.group_mention_notices,
        Vec::<GroupMentionNotice>::new()
    );
    f.finish().await;
}

/// W2-15 lock order: the group check runs before the conversation counter lock. A send that waits on
/// a group's share lock must not hold the counter, so a send without groups in the same conversation
/// still completes while the first one waits. Moving the group check after the counter lock makes the
/// plain send queue behind the grouped one, and this test then fails on its timeout.
#[tokio::test(flavor = "multi_thread")]
async fn w2_15_group_check_runs_before_the_counter_lock() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_sender = f.create_user(org_id, "member", "Sender").await;
    let u_a = f.create_user(org_id, "member", "Ann").await;
    let c_sender = caller(org_id, u_sender, OrgRole::Member);
    let room = f
        .service
        .create_channel(
            &c_sender,
            CreateChannelInput {
                is_external: false,
                name: "lock-order".to_owned(),
                description: String::new(),
                member_ids: vec![u_a.to_string()],
            },
        )
        .await
        .unwrap();
    let group_id = Uuid::from_u128(0x0057_2016);
    insert_user_group(&f.db.pool, org_id, group_id).await;

    // A transaction holds the group row, as a delete in progress would.
    let mut group_lock = f.db.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM user_groups WHERE id = $1 FOR UPDATE")
        .bind(group_id)
        .fetch_one(&mut *group_lock)
        .await
        .unwrap();

    let grouped_send = {
        let svc = f.service.clone();
        let caller = c_sender.clone();
        let resolved = ResolvedMentionGroup {
            group_id,
            visible: true,
            member_ids: vec![u_a],
            outside_count: 0,
        };
        let room_id = room.id;
        tokio::spawn(async move {
            svc.send_message(
                &caller,
                room_id,
                SendMessageInput {
                    body: "@engineers first".to_owned(),
                    attachment_ids: Vec::new(),
                    idempotency_key: Some("w216-grouped".to_owned()),
                    thread_root_id: None,
                    mention_user_ids: Vec::new(),
                    has_mention_all: false,
                    mention_groups: vec![resolved],
                },
            )
            .await
        })
    };

    // The barrier is the database, not a fixed wait: the grouped send is queued on the group's share
    // lock once a waiting session shows that statement.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE wait_event_type = 'Lock' AND query LIKE '%user_groups%' AND query LIKE '%FOR SHARE%'",
        )
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
        if waiting > 0 {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the grouped send never reached the group's share lock"
        );
        tokio::task::yield_now().await;
    }

    // Without the group check first, this send would wait on the counter row the grouped send holds.
    let plain = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        f.service.send_message(
            &c_sender,
            room.id,
            SendMessageInput {
                body: "no groups".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("w216-plain".to_owned()),
                thread_root_id: None,
                mention_user_ids: Vec::new(),
                has_mention_all: false,
                mention_groups: Vec::new(),
            },
        ),
    )
    .await
    .expect("a send without groups waited on the counter lock held by a grouped send")
    .unwrap();

    group_lock.commit().await.unwrap();
    let grouped = grouped_send.await.unwrap().unwrap();

    let stored: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM messages WHERE conversation_id = $1 ORDER BY seq")
            .bind(room.id)
            .fetch_all(&f.db.pool)
            .await
            .unwrap();
    // The plain send committed first, so it has the lower seq.
    assert_eq!(stored, vec![plain.id, grouped.id]);
    f.finish().await;
}
