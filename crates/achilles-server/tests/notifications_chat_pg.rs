#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for `ChatNotificationSource` (`--features pg-tests`), covering
//! `message.mentioned`, `message.buzzed`, `message.replied`, and `message.reacted`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::{Arc, Mutex};

use achilles_auth::OrgRole;
use achilles_core::request_id::RequestId;
use achilles_message::{Caller as ChatCaller, CreateChannelInput, MessageService};
use achilles_notify::{
    Caller, ListParams, NotificationEvent, NotificationPublisher, NotificationRegistry,
    NotificationService, poll_once,
};
use achilles_perm::PgPermissionService;
use achilles_server::notifications::chat_source_for_test;
use pg::TestDb;
use serde_json::json;
use tokio::sync::Notify;
use uuid::Uuid;

#[derive(Default, Clone)]
struct RecordingPublisher {
    events: Arc<Mutex<Vec<(Uuid, Uuid, NotificationEvent)>>>,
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
