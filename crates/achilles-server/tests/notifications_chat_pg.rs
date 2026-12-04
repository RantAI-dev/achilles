#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for `ChatNotificationSource` (`--features pg-tests`), covering
//! `message.mentioned`, `message.buzzed`, `message.replied`, and `message.reacted`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::{Arc, Mutex};

use achilles_auth::OrgRole;
use achilles_core::request_id::RequestId;
use achilles_message::{
    Caller as ChatCaller, CreateChannelInput, MessageService, SendMessageInput,
};
use achilles_notify::{
    Caller, ListParams, NotificationEvent, NotificationPublisher, NotificationRegistry,
    NotificationService, poll_once,
};
use achilles_perm::PgPermissionService;
use achilles_server::notifications::chat_source_for_test;
use pg::TestDb;
use serde_json::{Value, json};
use tokio::sync::Notify;
use uuid::Uuid;

#[derive(Default, Clone)]
struct RecordingPublisher {
    events: Arc<Mutex<Vec<(Uuid, Uuid, NotificationEvent)>>>,
}

impl RecordingPublisher {
    fn take(&self) -> Vec<(Uuid, Uuid, NotificationEvent)> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl NotificationPublisher for RecordingPublisher {
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: NotificationEvent) {
        self.events.lock().unwrap().push((org_id, user_id, event));
    }
}

#[tokio::test]
async fn targeted_chat_reply_reaction_mention_and_buzz_events_become_notifications_for_members() {
    let db = TestDb::new().await;
    let org_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Chat Notify Org')")
        .bind(org_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let mut user_ids = Vec::new();
    for (role, name) in [
        ("member", "Sender"),
        ("member", "Recipient"),
        ("guest", "Outsider"),
    ] {
        let uid = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
        )
        .bind(uid)
        .bind(name)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(org_id)
            .bind(uid)
            .bind(role)
            .execute(&db.pool)
            .await
            .unwrap();
        user_ids.push(uid);
    }
    let sender_id = user_ids[0];
    let recipient_id = user_ids[1];
    let outsider_id = user_ids[2];

    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let msg_svc = MessageService::new(db.pool.clone(), perm.clone(), Arc::new(Notify::new()));
    let chat_caller = ChatCaller {
        user_id: sender_id,
        org_id,
        role: OrgRole::Member,
        request_id: Some(RequestId::from_header(Some("req-chat-notify-test"))),
    };
    let channel = msg_svc
        .create_channel(
            &chat_caller,
            CreateChannelInput {
                name: "general".to_owned(),
                description: String::new(),
                member_ids: vec![recipient_id.to_string()],
            },
        )
        .await
        .unwrap();

    let registry = Arc::new(
        NotificationRegistry::new()
            .register(chat_source_for_test(perm))
            .unwrap(),
    );
    let publisher = RecordingPublisher::default();
    let notify_svc = NotificationService::new(
        db.pool.clone(),
        Arc::clone(&registry),
        Arc::new(publisher.clone()),
    );

    let msg_id = Uuid::now_v7();
    let root_id = Uuid::now_v7();
    let long_preview = format!("  {}  ", "a".repeat(160));

    for (event_type, to_user, payload) in [
        (
            "message.mentioned",
            recipient_id,
            json!({
                "conversationId": channel.id,
                "messageId": msg_id,
                "senderId": sender_id,
                "recipientId": recipient_id,
                "preview": "@you look",
            }),
        ),
        (
            "message.buzzed",
            recipient_id,
            json!({
                "conversationId": channel.id,
                "messageId": msg_id,
                "senderId": sender_id,
                "recipientId": recipient_id,
                "preview": "wake up!",
            }),
        ),
        (
            "message.replied",
            recipient_id,
            json!({
                "conversationId": channel.id,
                "messageId": msg_id,
                "senderId": sender_id,
                "threadRootId": root_id,
                "recipientId": recipient_id,
                "preview": long_preview,
            }),
        ),
        (
            "message.reacted",
            recipient_id,
            json!({
                "conversationId": channel.id,
                "messageId": msg_id,
                "senderId": sender_id,
                "emoji": "👍",
                "recipientId": recipient_id,
                "preview": "   ",
            }),
        ),
        // Non-member guest is dropped by visible().
        (
            "message.replied",
            outsider_id,
            json!({
                "conversationId": channel.id,
                "messageId": msg_id,
                "senderId": sender_id,
                "threadRootId": root_id,
                "recipientId": outsider_id,
                "preview": "leak",
            }),
        ),
        // Mismatched recipientId fails validation -> failure row, does not block others.
        (
            "message.reacted",
            recipient_id,
            json!({
                "conversationId": channel.id,
                "messageId": msg_id,
                "senderId": sender_id,
                "emoji": "🔥",
                "recipientId": outsider_id,
                "preview": "mismatch",
            }),
        ),
    ] {
        sqlx::query(
            "INSERT INTO outbox_events \
             (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, payload) \
             VALUES ($1, $2, $3, 'conversation', $4, $2, $5, $6)",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(event_type)
        .bind(channel.id)
        .bind(to_user)
        .bind(payload)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    // Channel creation + 6 targeted events = 7 outbox rows. The consumer scans below a
    // cluster-wide `pg_snapshot_xmin`, so a still-active transaction in any database (for example
    // a parallel test's migrations) can hold the scan back; poll with a deadline like the
    // production 500 ms loop does instead of taking one instant snapshot.
    let mut scanned = poll_once(&db.pool, &registry, &publisher).await.unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while scanned < 7 {
        assert!(
            std::time::Instant::now() < deadline,
            "poll_until: waited for 7 scanned rows, got {scanned}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        scanned += poll_once(&db.pool, &registry, &publisher).await.unwrap();
    }
    assert_eq!(scanned, 7);

    let recipient_caller = Caller {
        org_id,
        user_id: recipient_id,
        is_guest: false,
    };
    let page = notify_svc
        .list(&recipient_caller, &ListParams::default())
        .await
        .unwrap();
    assert_eq!(page.data.len(), 4);

    let find_kind = |k: &str| page.data.iter().find(|n| n.kind == k).unwrap();
    assert_eq!(
        find_kind("chat_mention").preview.as_deref(),
        Some("@you look")
    );
    assert_eq!(find_kind("chat_buzz").preview.as_deref(), Some("wake up!"));
    assert_eq!(
        find_kind("chat_thread_reply").preview.as_deref(),
        Some("a".repeat(140).as_str())
    );
    assert_eq!(find_kind("chat_reaction").preview, None);
    for kind in [
        "chat_mention",
        "chat_buzz",
        "chat_thread_reply",
        "chat_reaction",
    ] {
        let n = find_kind(kind);
        assert_eq!(n.actor_id, Some(sender_id.to_string()));
        assert_eq!(n.target.as_ref().unwrap().target_type, "message");
        assert_eq!(n.target.as_ref().unwrap().id, msg_id.to_string());
        assert_eq!(
            n.target.as_ref().unwrap().parent_id,
            Some(channel.id.to_string())
        );
    }

    let outsider_caller = Caller {
        org_id,
        user_id: outsider_id,
        is_guest: true,
    };
    assert!(
        notify_svc
            .list(&outsider_caller, &ListParams::default())
            .await
            .unwrap()
            .data
            .is_empty()
    );

    let failures: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM notification_ingest_failures")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(failures, 1);

    db.finish().await;
}

/// A `message.created` whose first ingest fails, followed by a `conversation.read` that already
/// covers its seq, must not produce an unread notification when the retry succeeds: no later
/// read event would ever close it.
#[tokio::test]
async fn retry_after_read_leaves_no_unread_dm_notification() {
    let db = TestDb::new().await;
    let org_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Notify Retry Org')")
        .bind(org_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let mut user_ids = Vec::new();
    for (role, name) in [("member", "Sender"), ("member", "Reader")] {
        let uid = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
        )
        .bind(uid)
        .bind(name)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(org_id)
            .bind(uid)
            .bind(role)
            .execute(&db.pool)
            .await
            .unwrap();
        user_ids.push(uid);
    }
    let sender_id = user_ids[0];
    let reader_id = user_ids[1];

    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let msg_svc = MessageService::new(db.pool.clone(), perm.clone(), Arc::new(Notify::new()));
    let mk_caller = |user_id: Uuid| ChatCaller {
        user_id,
        org_id,
        role: OrgRole::Member,
        request_id: Some(RequestId::from_header(Some("req-notify-retry-test"))),
    };

    let dm = match msg_svc
        .create_or_get_dm(&mk_caller(sender_id), Some(&reader_id.to_string()))
        .await
        .unwrap()
    {
        achilles_message::ConversationOutcome::Created(conversation) => conversation,
        achilles_message::ConversationOutcome::Existing(conversation) => conversation,
    };

    let registry = Arc::new(
        NotificationRegistry::new()
            .register(chat_source_for_test(perm))
            .unwrap(),
    );
    let publisher = RecordingPublisher::default();
    let notify_svc = NotificationService::new(
        db.pool.clone(),
        Arc::clone(&registry),
        Arc::new(publisher.clone()),
    );

    // A real DM message so `last_seq` matches the event; then corrupt its outbox payload so the
    // first ingest fails deterministically (body must be a string). Repairing the payload before
    // the retry stands in for any transient failure going away.
    let msg = msg_svc
        .send_message(
            &mk_caller(sender_id),
            dm.id,
            SendMessageInput {
                body: "hello".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("notify-retry-test-1".to_owned()),
            },
        )
        .await
        .unwrap();
    let (event_id, original_payload): (Uuid, Value) = sqlx::query_as(
        "SELECT id, payload FROM outbox_events \
         WHERE event_type = 'message.created' AND aggregate_id = $1",
    )
    .bind(dm.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    let broken_payload = json!({
        "conversationId": dm.id,
        "message": {
            "id": msg.id,
            "seq": msg.seq,
            "senderId": sender_id,
            "body": serde_json::Value::Null,
        },
    });
    sqlx::query("UPDATE outbox_events SET payload = $2 WHERE id = $1")
        .bind(event_id)
        .bind(&broken_payload)
        .execute(&db.pool)
        .await
        .unwrap();

    // Poll until the event has failed into a retry row.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        poll_once(&db.pool, &registry, &publisher).await.unwrap();
        let failures: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM notification_ingest_failures WHERE event_id = $1",
        )
        .bind(event_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        if failures == 1 {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "waited for the message.created failure row"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(publisher.take().is_empty());

    // The reader catches up while the event is still failed: cursor and read event are committed.
    msg_svc
        .mark_read(&mk_caller(reader_id), dm.id, msg.seq)
        .await
        .unwrap();

    // Poll until the conversation.read event sits below the notify cursor.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        poll_once(&db.pool, &registry, &publisher).await.unwrap();
        let unscanned: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM outbox_events oe \
             JOIN outbox_consumers c ON c.name = 'notify' \
             WHERE oe.event_type = 'conversation.read' AND oe.aggregate_id = $1 \
               AND (oe.tx_id, oe.id) > (c.last_tx_id, c.last_id)",
        )
        .bind(dm.id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        if unscanned == 0 {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "waited for the conversation.read event to be consumed"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let last_read_seq: i64 =
        sqlx::query_scalar("SELECT last_read_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
            .bind(dm.id)
            .bind(reader_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(last_read_seq, msg.seq);

    // Now the retry succeeds: repair the payload and make the failure due.
    sqlx::query("UPDATE outbox_events SET payload = $2 WHERE id = $1")
        .bind(event_id)
        .bind(&original_payload)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE notification_ingest_failures SET next_attempt_at = now() WHERE event_id = $1",
    )
    .bind(event_id)
    .execute(&db.pool)
    .await
    .unwrap();
    poll_once(&db.pool, &registry, &publisher).await.unwrap();

    // The retry must have run (failure row deleted) and must not have created an unread row.
    let failures: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM notification_ingest_failures WHERE event_id = $1")
            .bind(event_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(failures, 0, "retry did not run; test is inconclusive");

    let reader_caller = Caller {
        org_id,
        user_id: reader_id,
        is_guest: false,
    };
    assert_eq!(notify_svc.unread_count(&reader_caller).await.unwrap(), 0);
    assert!(
        notify_svc
            .list(&reader_caller, &ListParams::default())
            .await
            .unwrap()
            .data
            .is_empty()
    );
    assert!(publisher.take().is_empty());

    db.finish().await;
}
