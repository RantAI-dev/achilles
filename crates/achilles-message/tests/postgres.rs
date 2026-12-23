#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for `achilles-message` (`--features pg-tests`).

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[path = "postgres/membership_hook.rs"]
mod membership_hook;

#[path = "postgres/threads_reactions_pins.rs"]
mod threads_reactions_pins;

#[path = "postgres/mentions_buzz_system.rs"]
mod mentions_buzz_system;

#[path = "postgres/archive.rs"]
mod archive;

#[path = "postgres/ext_groups_cards.rs"]
mod ext_groups_cards;

#[path = "postgres/ext_groups_races.rs"]
mod ext_groups_races;

#[path = "postgres/history_visibility.rs"]
mod history_visibility;

#[path = "postgres/admin_chats.rs"]
mod admin_chats;

#[path = "postgres/quote_reply.rs"]
mod quote_reply;

#[path = "postgres/calls_hooks.rs"]
mod calls_hooks;

#[path = "postgres/message_failover.rs"]
mod message_failover;

#[path = "postgres/group_request_key.rs"]
mod group_request_key;

#[path = "postgres/attachment_media.rs"]
mod attachment_media;

#[path = "../../achilles-blobs/tests/support/unready.rs"]
mod unready;

#[path = "postgres/unready_attachments.rs"]
mod unready_attachments;

use std::sync::{Arc, Mutex};

use achilles_auth::{MembershipHook, OrgRole};
use achilles_core::request_id::RequestId;
use achilles_message::{
    Caller, ChatMembershipHook, ConversationOutcome, CreateChannelInput, Fanout, MessageError,
    MessageListParams, MessageService, RealtimeEvent, SendMessageInput, process_one_outbox_row,
};
use achilles_perm::PgPermissionService;
use pg::TestDb;
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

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

/// Records the row status a second connection sees at the moment Fanout is called. Decision 7:
/// Fanout runs while the row is still `pending`, before the commit, so a commit failure or a crash
/// re-sends the event (at least once) instead of losing it.
struct ObservingFanout {
    pool: PgPool,
    observed: Arc<Mutex<Vec<String>>>,
}

impl Fanout for ObservingFanout {
    fn publish_to_user(&self, _org_id: Uuid, _user_id: Uuid, event: RealtimeEvent) {
        let pool = self.pool.clone();
        let observed = self.observed.clone();
        tokio::task::block_in_place(|| {
            tokio::runtime::Handle::current().block_on(async move {
                let status: String =
                    sqlx::query_scalar("SELECT status FROM outbox_events WHERE id = $1")
                        .bind(event.id)
                        .fetch_one(&pool)
                        .await
                        .unwrap();
                observed.lock().unwrap().push(status);
            });
        });
    }
}

struct Fixture {
    db: TestDb,
    service: MessageService,
}

impl Fixture {
    async fn new() -> Self {
        let db = TestDb::new().await;
        let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
        let notify = Arc::new(Notify::new());
        let service = MessageService::new(db.pool.clone(), perm, notify);
        Self { db, service }
    }

    async fn create_org(&self, name: &str) -> Uuid {
        let org_id = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
            .bind(org_id)
            .bind(name)
            .execute(&self.db.pool)
            .await
            .unwrap();
        org_id
    }

    async fn create_user_only(&self, name: &str) -> Uuid {
        let user_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
        )
        .bind(user_id)
        .bind(name)
        .execute(&self.db.pool)
        .await
        .unwrap();
        user_id
    }

    async fn add_org_member(&self, org_id: Uuid, user_id: Uuid, role: &str) {
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(org_id)
            .bind(user_id)
            .bind(role)
            .execute(&self.db.pool)
            .await
            .unwrap();
    }

    async fn create_user(&self, org_id: Uuid, role: &str, name: &str) -> Uuid {
        let user_id = self.create_user_only(name).await;
        self.add_org_member(org_id, user_id, role).await;
        user_id
    }

    async fn accept_external_contact(
        &self,
        org_a: Uuid,
        user_a: Uuid,
        email_a: &str,
        org_b: Uuid,
        user_b: Uuid,
        email_b: &str,
    ) {
        sqlx::query(
            "INSERT INTO contact_connections \
             (id, org_id, user_id, contact_user_id, contact_org_id, contact_email, \
              contact_email_normalized, direction, status) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'outgoing', 'accepted')",
        )
        .bind(Uuid::now_v7())
        .bind(org_a)
        .bind(user_a)
        .bind(user_b)
        .bind(org_b)
        .bind(email_b)
        .bind(email_b.to_ascii_lowercase())
        .execute(&self.db.pool)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO contact_connections \
             (id, org_id, user_id, contact_user_id, contact_org_id, contact_email, \
              contact_email_normalized, direction, status) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'incoming', 'accepted')",
        )
        .bind(Uuid::now_v7())
        .bind(org_b)
        .bind(user_b)
        .bind(user_a)
        .bind(org_a)
        .bind(email_a)
        .bind(email_a.to_ascii_lowercase())
        .execute(&self.db.pool)
        .await
        .unwrap();
    }

    async fn finish(self) {
        self.db.finish().await;
    }
}

fn caller(org_id: Uuid, user_id: Uuid, role: OrgRole) -> Caller {
    Caller {
        user_id,
        org_id,
        role,
        request_id: Some(RequestId::from_header(Some("req-msg-pg-test"))),
    }
}

#[tokio::test]
async fn concurrent_sends_preserve_contiguous_seq_and_outbox_id_order() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u1 = f.create_user(org_id, "member", "Alice").await;
    let u2 = f.create_user(org_id, "admin", "Bob").await;
    let c1 = caller(org_id, u1, OrgRole::Member);
    let c2 = caller(org_id, u2, OrgRole::Admin);

    let channel = f
        .service
        .create_channel(
            &c1,
            CreateChannelInput {
                is_external: false,
                name: "concurrent".to_owned(),
                description: String::new(),
                member_ids: vec![u2.to_string()],
            },
        )
        .await
        .unwrap();

    let mut handles = Vec::with_capacity(20);
    for i in 0..20 {
        let svc = f.service.clone();
        let sender = if i % 2 == 0 { c1.clone() } else { c2.clone() };
        let cid = channel.id;
        handles.push(tokio::spawn(async move {
            svc.send_message(
                &sender,
                cid,
                SendMessageInput {
                    body: format!("msg {i}"),
                    attachment_ids: Vec::new(),
                    idempotency_key: Some(format!("k-{i}")),
                    thread_root_id: None,
                    ..Default::default()
                },
            )
            .await
            .unwrap()
        }));
    }

    let mut seqs = Vec::with_capacity(20);
    for handle in handles {
        seqs.push(handle.await.unwrap().seq);
    }
    seqs.sort_unstable();
    assert_eq!(seqs, (1..=20).collect::<Vec<i64>>());

    // Outbox id order equals seq order within the conversation.
    let outbox_seqs: Vec<i64> = sqlx::query_scalar(
        "SELECT (payload->'message'->>'seq')::bigint \
         FROM outbox_events \
         WHERE aggregate_id = $1 AND event_type = 'message.created' \
         ORDER BY id ASC",
    )
    .bind(channel.id)
    .fetch_all(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(outbox_seqs, (1..=20).collect::<Vec<i64>>());

    f.finish().await;
}

#[tokio::test]
async fn idempotent_replay_conflict_and_rollback_consume_no_seq() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u1 = f.create_user(org_id, "member", "Alice").await;
    let u2 = f.create_user(org_id, "member", "Bob").await;
    let c1 = caller(org_id, u1, OrgRole::Member);
    let c2 = caller(org_id, u2, OrgRole::Member);

    let channel = f
        .service
        .create_channel(
            &c1,
            CreateChannelInput {
                is_external: false,
                name: "idem".to_owned(),
                description: String::new(),
                member_ids: vec![u2.to_string()],
            },
        )
        .await
        .unwrap();

    let first = f
        .service
        .send_message(
            &c1,
            channel.id,
            SendMessageInput {
                body: "hello".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("same-key".to_owned()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(first.seq, 1);

    // Replay with whitespace variations returns the original message and creates no outbox row.
    let replay = f
        .service
        .send_message(
            &c1,
            channel.id,
            SendMessageInput {
                body: "  hello  ".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("same-key".to_owned()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(replay, first);

    // Same key with different body returns Conflict and consumes no seq.
    let conflict = f
        .service
        .send_message(
            &c1,
            channel.id,
            SendMessageInput {
                body: "changed".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("same-key".to_owned()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(conflict, MessageError::Conflict(_)));

    // Validation failure or rolled-back counter update leaves last_seq at 1.
    let invalid = f
        .service
        .send_message(
            &c1,
            channel.id,
            SendMessageInput {
                body: "   ".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("bad-msg".to_owned()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(invalid, MessageError::Invalid(_)));

    // Simulated rolled-back counter lock transaction consumes no seq.
    let mut tx = f.db.pool.begin().await.unwrap();
    sqlx::query(
        "UPDATE chat_channel_counters SET last_seq = last_seq + 1 WHERE conversation_id = $1",
    )
    .bind(channel.id)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();

    // Another sender reusing the same Idempotency-Key gets seq 2.
    let second = f
        .service
        .send_message(
            &c2,
            channel.id,
            SendMessageInput {
                body: "hello".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("same-key".to_owned()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(second.seq, 2);

    let outbox_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'message.created'",
    )
    .bind(channel.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(outbox_count, 2);

    f.finish().await;
}

#[tokio::test]
async fn dispatcher_retries_failing_row_with_backoff_without_blocking_other_rows() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u1 = f.create_user(org_id, "member", "Alice").await;
    let c1 = caller(org_id, u1, OrgRole::Member);

    let channel = f
        .service
        .create_channel(
            &c1,
            CreateChannelInput {
                is_external: false,
                name: "dispatch".to_owned(),
                description: String::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();

    let fanout = RecordingFanout::default();
    // Drain the channel creation event first.
    assert!(
        process_one_outbox_row(&f.db.pool, &fanout)
            .await
            .unwrap()
            .progressed()
    );
    assert_eq!(fanout.take().len(), 1);

    // Insert a failing `conversation.created` row referencing a missing conversation (smaller id so
    // it is picked first) and a valid targeted `conversation.read` row (larger id).
    let bad_id = Uuid::from_u128(0x0190_0000_0000_7000_8000_0000_0000_0001);
    let good_id = Uuid::from_u128(0x0190_0000_0000_7000_8000_0000_0000_0002);
    let missing_conv = Uuid::now_v7();

    sqlx::query(
        "INSERT INTO outbox_events \
         (id, org_id, event_type, aggregate_type, aggregate_id, payload) \
         VALUES ($1, $2, 'conversation.created', 'conversation', $3, $4)",
    )
    .bind(bad_id)
    .bind(org_id)
    .bind(missing_conv)
    .bind(serde_json::json!({ "conversationId": missing_conv.to_string() }))
    .execute(&f.db.pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO outbox_events \
         (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, payload) \
         VALUES ($1, $2, 'conversation.read', 'conversation', $3, $2, $4, $5)",
    )
    .bind(good_id)
    .bind(org_id)
    .bind(channel.id)
    .bind(u1)
    .bind(serde_json::json!({ "conversationId": channel.id.to_string(), "lastReadSeq": 0 }))
    .execute(&f.db.pool)
    .await
    .unwrap();

    // First process picks `bad_id`, fails because recipient lookup finds no conversation, rolls back
    // its transaction, and schedules retry with backoff (`attempts = 1`, `available_at > now()`).
    // Wait: `bad_id` had no conversation_members rows! To actually trigger recipient failure on
    // `conversation.created`, give `missing_conv` a nonexistent conversation only? Wait: if there are
    // 0 roster rows, `resolve_recipients` returns empty `[]`!
    // Let's verify: insert a real conversation, then make `conversation.created` fail when
    // `payload` or missing conversation happens, OR have a row in `conversation_members`? No,
    // `conversation_members` has FK to `conversations`. What makes `resolve_and_mark_published` fail
    // for a row with a target? Or if `payload` isn't valid? No, `payload` is `jsonb`.
    // Wait: for `conversation.created`, if `target_org_id` and `target_user_id` ARE set to a user
    // who is NOT in `missing_conv`, `fetch_conversation` returns `None`, so `resolve_and_mark_published`
    // returns `Err(Internal(...))`!
    sqlx::query("UPDATE outbox_events SET target_org_id = $2, target_user_id = $3 WHERE id = $1")
        .bind(bad_id)
        .bind(org_id)
        .bind(u1)
        .execute(&f.db.pool)
        .await
        .unwrap();

    assert!(
        process_one_outbox_row(&f.db.pool, &fanout)
            .await
            .unwrap()
            .progressed()
    );
    assert!(fanout.take().is_empty());

    // The 1 s backoff is read against the retry's own updated_at, not now(): on a loaded machine
    // more than a second can pass before this query runs (W2-20).
    let (status, attempts, backoff_secs): (String, i32, f64) = sqlx::query_as(
        "SELECT status, attempts, extract(epoch FROM available_at - updated_at)::float8 \
         FROM outbox_events WHERE id = $1",
    )
    .bind(bad_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(status, "pending");
    assert_eq!(attempts, 1);
    assert!(
        (backoff_secs - 1.0).abs() < 1e-6,
        "backoff {backoff_secs} s"
    );
    // Keep the row inside its backoff for the next step however long this test has taken so far.
    sqlx::query("UPDATE outbox_events SET available_at = now() + interval '1 hour' WHERE id = $1")
        .bind(bad_id)
        .execute(&f.db.pool)
        .await
        .unwrap();

    // Next process skips `bad_id` (backoff in future) and publishes `good_id` cleanly.
    assert!(
        process_one_outbox_row(&f.db.pool, &fanout)
            .await
            .unwrap()
            .progressed()
    );
    let delivered = fanout.take();
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].2.id, good_id);

    let good_status: String = sqlx::query_scalar("SELECT status FROM outbox_events WHERE id = $1")
        .bind(good_id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(good_status, "published");

    // Exhausting attempts (at attempts = 9 -> 10) marks the row permanently failed.
    sqlx::query("UPDATE outbox_events SET attempts = 9, available_at = now() WHERE id = $1")
        .bind(bad_id)
        .execute(&f.db.pool)
        .await
        .unwrap();
    assert!(
        process_one_outbox_row(&f.db.pool, &fanout)
            .await
            .unwrap()
            .progressed()
    );
    let failed_status: String =
        sqlx::query_scalar("SELECT status FROM outbox_events WHERE id = $1")
            .bind(bad_id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(failed_status, "failed");

    f.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn fanout_is_called_while_the_outbox_row_is_still_pending() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u1 = f.create_user(org_id, "member", "Alice").await;
    let c1 = caller(org_id, u1, OrgRole::Member);

    let channel = f
        .service
        .create_channel(
            &c1,
            CreateChannelInput {
                is_external: false,
                name: "publish-order".to_owned(),
                description: String::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();

    let observed = Arc::new(Mutex::new(Vec::new()));
    let fanout = ObservingFanout {
        pool: f.db.pool.clone(),
        observed: observed.clone(),
    };

    // `create_channel` left one pending `conversation.created` row.
    assert!(
        process_one_outbox_row(&f.db.pool, &fanout)
            .await
            .unwrap()
            .progressed()
    );

    let seen = observed.lock().unwrap().clone();
    assert_eq!(seen, vec!["pending"], "Fanout must run before the commit");

    let statuses: Vec<String> =
        sqlx::query_scalar("SELECT status FROM outbox_events WHERE aggregate_id = $1")
            .bind(channel.id)
            .fetch_all(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(statuses, vec!["published"]);

    f.finish().await;
}

#[tokio::test]
async fn ext_dm_between_same_two_users_in_different_org_pair_is_separate_and_tenant_isolated() {
    let f = Fixture::new().await;
    let org_a1 = f.create_org("Org A1").await;
    let org_a2 = f.create_org("Org A2").await;
    let org_b1 = f.create_org("Org B1").await;
    let org_b2 = f.create_org("Org B2").await;

    let user_a = f.create_user_only("Alice").await;
    f.add_org_member(org_a1, user_a, "member").await;
    f.add_org_member(org_a2, user_a, "member").await;

    let user_b = f.create_user_only("Bob").await;
    f.add_org_member(org_b1, user_b, "member").await;
    f.add_org_member(org_b2, user_b, "member").await;

    f.accept_external_contact(
        org_a1,
        user_a,
        "alice-a1@example.test",
        org_b1,
        user_b,
        "bob-b1@example.test",
    )
    .await;
    f.accept_external_contact(
        org_a2,
        user_a,
        "alice-a2@example.test",
        org_b2,
        user_b,
        "bob-b2@example.test",
    )
    .await;

    let caller_a1 = caller(org_a1, user_a, OrgRole::Member);
    let caller_a2 = caller(org_a2, user_a, OrgRole::Member);
    let caller_b1 = caller(org_b1, user_b, OrgRole::Member);
    let caller_b2 = caller(org_b2, user_b, OrgRole::Member);

    let ext1 = match f
        .service
        .create_or_get_ext_dm(&caller_a1, Some(&user_b.to_string()))
        .await
        .unwrap()
    {
        ConversationOutcome::Created(c) => c,
        ConversationOutcome::Existing(_) => panic!("expected Created"),
    };
    let ext2 = match f
        .service
        .create_or_get_ext_dm(&caller_a2, Some(&user_b.to_string()))
        .await
        .unwrap()
    {
        ConversationOutcome::Created(c) => c,
        ConversationOutcome::Existing(_) => panic!("expected Created"),
    };
    assert_ne!(ext1.id, ext2.id);

    // Org A1/B1 see only ext1; Org A2/B2 see only ext2.
    let list_a1 = f
        .service
        .list_conversations(&caller_a1, None, None)
        .await
        .unwrap();
    assert_eq!(
        list_a1.data.iter().map(|c| c.id).collect::<Vec<_>>(),
        vec![ext1.id]
    );

    let list_a2 = f
        .service
        .list_conversations(&caller_a2, None, None)
        .await
        .unwrap();
    assert_eq!(
        list_a2.data.iter().map(|c| c.id).collect::<Vec<_>>(),
        vec![ext2.id]
    );

    let list_b1 = f
        .service
        .list_conversations(&caller_b1, None, None)
        .await
        .unwrap();
    assert_eq!(
        list_b1.data.iter().map(|c| c.id).collect::<Vec<_>>(),
        vec![ext1.id]
    );

    let list_b2 = f
        .service
        .list_conversations(&caller_b2, None, None)
        .await
        .unwrap();
    assert_eq!(
        list_b2.data.iter().map(|c| c.id).collect::<Vec<_>>(),
        vec![ext2.id]
    );

    // Org A1 caller cannot access ext2 (even though user_a is a member of ext2 via org_a2!).
    assert!(matches!(
        f.service.get_conversation(&caller_a1, ext2.id).await,
        Err(MessageError::NotFound)
    ));
    assert!(matches!(
        f.service
            .list_messages(&caller_a1, ext2.id, &MessageListParams::default())
            .await,
        Err(MessageError::NotFound)
    ));
    assert!(matches!(
        f.service
            .send_message(
                &caller_a1,
                ext2.id,
                SendMessageInput {
                    body: "cross org".to_owned(),
                    attachment_ids: Vec::new(),
                    idempotency_key: Some("x".to_owned()),
                    thread_root_id: None,
                    ..Default::default()
                },
            )
            .await,
        Err(MessageError::NotFound)
    ));

    // Decision 28: if B1's contact row points to org_a2 instead of org_a1, ext1 stops accepting
    // sends even though user_a and user_b still have an accepted connection.
    sqlx::query(
        "UPDATE contact_connections SET contact_org_id = $3 \
         WHERE org_id = $1 AND user_id = $2 AND contact_user_id = $4",
    )
    .bind(org_b1)
    .bind(user_b)
    .bind(org_a2)
    .bind(user_a)
    .execute(&f.db.pool)
    .await
    .unwrap();
    assert!(matches!(
        f.service
            .send_message(
                &caller_a1,
                ext1.id,
                SendMessageInput {
                    body: "stale org pair".to_owned(),
                    attachment_ids: Vec::new(),
                    idempotency_key: Some("stale".to_owned()),
                    thread_root_id: None,
                    ..Default::default()
                },
            )
            .await,
        Err(MessageError::PermissionDenied)
    ));

    // Org B1's private channel is completely invisible to Org A1.
    let org_b_room = f
        .service
        .create_channel(
            &caller_b1,
            CreateChannelInput {
                is_external: false,
                name: "b-only".to_owned(),
                description: String::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();

    assert!(matches!(
        f.service.get_conversation(&caller_a1, org_b_room.id).await,
        Err(MessageError::NotFound)
    ));
    assert!(matches!(
        f.service
            .list_members(&caller_a1, org_b_room.id, None, None)
            .await,
        Err(MessageError::NotFound)
    ));
    assert!(matches!(
        f.service.mark_read(&caller_a1, org_b_room.id, 1).await,
        Err(MessageError::NotFound)
    ));
    assert!(matches!(
        f.service
            .add_members(&caller_a1, org_b_room.id, &[user_a.to_string()])
            .await,
        Err(MessageError::NotFound)
    ));
    assert!(matches!(
        f.service
            .resolve_attachment_download(&caller_a1, org_b_room.id, Uuid::now_v7())
            .await,
        Err(MessageError::NotFound)
    ));

    f.finish().await;
}

#[tokio::test]
async fn seed_helpers_write_fixed_ids_and_direct_read_cursor_without_outbox() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u1 = f.create_user(org_id, "owner", "Alex").await;
    let u2 = f.create_user(org_id, "member", "Sam").await;
    let c1 = caller(org_id, u1, OrgRole::Owner);

    let channel_id = Uuid::now_v7();
    let msg1_id = Uuid::now_v7();
    let msg2_id = Uuid::now_v7();

    // The seed path: prepare against committed data, then one transaction for the conversations,
    // the messages, the cursors, and the outbox marking, committing once at the end.
    let prepared_channel = f
        .service
        .prepare_channel_with_id(
            &c1,
            channel_id,
            CreateChannelInput {
                is_external: false,
                name: "seeded".to_owned(),
                description: "desc".to_owned(),
                member_ids: vec![u2.to_string()],
            },
        )
        .await
        .unwrap();
    let prepared_msg1 = f
        .service
        .prepare_send_with_id(&c1, msg1_id, "first".to_owned(), Vec::new())
        .await
        .unwrap();
    let prepared_msg2 = f
        .service
        .prepare_send_with_id(&c1, msg2_id, "second".to_owned(), Vec::new())
        .await
        .unwrap();
    let mut tx = f.db.pool.begin().await.unwrap();
    let (ch, ch_outbox) = f
        .service
        .create_channel_with_id_in_tx(&mut tx, &c1, channel_id, prepared_channel)
        .await
        .unwrap();
    assert_eq!(ch.id, channel_id);

    let (m1, m1_outbox) = f
        .service
        .send_with_id_in_tx(&mut tx, &c1, channel_id, msg1_id, prepared_msg1)
        .await
        .unwrap();
    let (m2, m2_outbox) = f
        .service
        .send_with_id_in_tx(&mut tx, &c1, channel_id, msg2_id, prepared_msg2)
        .await
        .unwrap();
    assert_eq!(m1.id, msg1_id);
    assert_eq!(m2.seq, 2);

    f.service
        .seed_mark_outbox_published_in_tx(
            &mut tx,
            &[ch_outbox, m1_outbox.unwrap(), m2_outbox.unwrap()],
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();

    // Replay with Idempotency-Key = msg1_id returns m1.
    let replay = f
        .service
        .send_message(
            &c1,
            channel_id,
            SendMessageInput {
                body: "first".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some(msg1_id.to_string()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(replay, m1);

    // seed_set_last_read_seq can move cursor backward (no GREATEST) without writing outbox.
    f.service
        .seed_set_last_read_seq(channel_id, org_id, u1, 0)
        .await
        .unwrap();

    let fetched = f.service.get_conversation(&c1, channel_id).await.unwrap();
    assert_eq!(fetched.last_read_seq, 0);
    assert_eq!(fetched.unread_count, 2);

    let unpublished: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE aggregate_id = $1 AND status <> 'published'",
    )
    .bind(channel_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(unpublished, 0);

    f.finish().await;
}

#[tokio::test]
async fn seed_marks_only_the_outbox_rows_it_produced() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u1 = f.create_user(org_id, "owner", "Alex").await;
    let c1 = caller(org_id, u1, OrgRole::Owner);
    let channel_id = Uuid::now_v7();
    let msg_id = Uuid::now_v7();

    let prepared_channel = f
        .service
        .prepare_channel_with_id(
            &c1,
            channel_id,
            CreateChannelInput {
                is_external: false,
                name: "seeded".to_owned(),
                description: String::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();
    let prepared_msg = f
        .service
        .prepare_send_with_id(&c1, msg_id, "hello".to_owned(), Vec::new())
        .await
        .unwrap();
    let mut tx = f.db.pool.begin().await.unwrap();
    let (_ch, ch_outbox) = f
        .service
        .create_channel_with_id_in_tx(&mut tx, &c1, channel_id, prepared_channel)
        .await
        .unwrap();
    let (_msg, msg_outbox) = f
        .service
        .send_with_id_in_tx(&mut tx, &c1, channel_id, msg_id, prepared_msg)
        .await
        .unwrap();

    // A live user's rows the seed did not write, on the same conversation.
    let live_pending = Uuid::now_v7();
    let live_failed = Uuid::now_v7();
    for (id, status) in [(live_pending, "pending"), (live_failed, "failed")] {
        sqlx::query(
            "INSERT INTO outbox_events \
             (id, org_id, event_type, aggregate_type, aggregate_id, payload, status) \
             VALUES ($1, $2, 'message.created', 'conversation', $3, '{}'::jsonb, $4)",
        )
        .bind(id)
        .bind(org_id)
        .bind(channel_id)
        .bind(status)
        .execute(&mut *tx)
        .await
        .unwrap();
    }

    // The seed marks only the rows it produced, by row id.
    f.service
        .seed_mark_outbox_published_in_tx(
            &mut tx,
            &[
                ch_outbox,
                msg_outbox.expect("a fresh send inserts an outbox row"),
            ],
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let status_of = |pool: &PgPool, row: Uuid| {
        let pool = pool.clone();
        async move {
            let status: String =
                sqlx::query_scalar("SELECT status FROM outbox_events WHERE id = $1")
                    .bind(row)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            status
        }
    };

    assert_eq!(status_of(&f.db.pool, ch_outbox).await, "published");
    assert_eq!(
        status_of(&f.db.pool, msg_outbox.unwrap()).await,
        "published"
    );
    assert_eq!(status_of(&f.db.pool, live_pending).await, "pending");
    assert_eq!(status_of(&f.db.pool, live_failed).await, "failed");

    f.finish().await;
}

#[tokio::test]
async fn seed_transaction_rolls_back_every_chat_row() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u1 = f.create_user(org_id, "owner", "Alex").await;
    let u2 = f.create_user(org_id, "member", "Sam").await;
    let c1 = caller(org_id, u1, OrgRole::Owner);
    let channel_id = Uuid::now_v7();
    let msg_id = Uuid::now_v7();

    let prepared_channel = f
        .service
        .prepare_channel_with_id(
            &c1,
            channel_id,
            CreateChannelInput {
                is_external: false,
                name: "seeded".to_owned(),
                description: String::new(),
                member_ids: vec![u2.to_string()],
            },
        )
        .await
        .unwrap();
    let prepared_msg = f
        .service
        .prepare_send_with_id(&c1, msg_id, "hello".to_owned(), Vec::new())
        .await
        .unwrap();

    let mut tx = f.db.pool.begin().await.unwrap();
    let (_ch, _ch_outbox) = f
        .service
        .create_channel_with_id_in_tx(&mut tx, &c1, channel_id, prepared_channel)
        .await
        .unwrap();
    let (msg, _msg_outbox) = f
        .service
        .send_with_id_in_tx(&mut tx, &c1, channel_id, msg_id, prepared_msg)
        .await
        .unwrap();
    f.service
        .seed_set_last_read_seq_in_tx(&mut tx, channel_id, org_id, u1, msg.seq)
        .await
        .unwrap();

    // Everything the run wrote is visible inside its transaction.
    let inside: (i64, i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT \
            (SELECT count(*) FROM conversations WHERE id = $1), \
            (SELECT count(*) FROM conversation_members WHERE conversation_id = $1), \
            (SELECT count(*) FROM permission_tuples WHERE object_id = $1), \
            (SELECT count(*) FROM messages WHERE conversation_id = $1), \
            (SELECT count(*) FROM chat_channel_counters WHERE conversation_id = $1), \
            (SELECT count(*) FROM outbox_events WHERE aggregate_id = $1)",
    )
    .bind(channel_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(inside, (1, 2, 2, 1, 1, 2), "the transaction sees its rows");

    // A failure mid-apply drops the transaction: no chat row of the run remains.
    drop(tx);

    let after: (i64, i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT \
            (SELECT count(*) FROM conversations WHERE id = $1), \
            (SELECT count(*) FROM conversation_members WHERE conversation_id = $1), \
            (SELECT count(*) FROM permission_tuples WHERE object_id = $1), \
            (SELECT count(*) FROM messages WHERE conversation_id = $1), \
            (SELECT count(*) FROM chat_channel_counters WHERE conversation_id = $1), \
            (SELECT count(*) FROM outbox_events WHERE aggregate_id = $1)",
    )
    .bind(channel_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(
        after,
        (0, 0, 0, 0, 0, 0),
        "a rolled-back seed run leaves no conversation, member, tuple, message, counter, or outbox row"
    );

    f.finish().await;
}

#[tokio::test]
async fn leave_channel_removes_roster_and_tuples_audits_and_fans_out_left_and_removed() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let owner = f.create_user(org_id, "owner", "Alex").await;
    let member = f.create_user(org_id, "member", "Sam").await;
    let guest = f.create_user(org_id, "guest", "Taylor").await;
    let c_owner = caller(org_id, owner, OrgRole::Owner);
    let c_member = caller(org_id, member, OrgRole::Member);
    let c_guest = caller(org_id, guest, OrgRole::Guest);

    let channel = f
        .service
        .create_channel(
            &c_owner,
            CreateChannelInput {
                is_external: false,
                name: "general".to_owned(),
                description: String::new(),
                member_ids: vec![member.to_string(), guest.to_string()],
            },
        )
        .await
        .unwrap();

    f.service
        .send_message(
            &c_owner,
            channel.id,
            SendMessageInput {
                body: "before leave".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("m1".to_owned()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let fanout = RecordingFanout::default();
    while process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    fanout.take();

    // Non-member receives NotFound on a DM before kind check; member receives Conflict.
    let dm = match f
        .service
        .create_dm_with_id(&c_owner, Uuid::now_v7(), member)
        .await
        .unwrap()
    {
        ConversationOutcome::Created(c) | ConversationOutcome::Existing(c) => c,
    };
    assert!(matches!(
        f.service.leave_conversation(&c_guest, dm.id).await,
        Err(MessageError::NotFound)
    ));
    assert!(matches!(
        f.service.leave_conversation(&c_member, dm.id).await,
        Err(MessageError::Conflict(_))
    ));

    // Guest leaves the channel.
    f.service
        .leave_conversation(&c_guest, channel.id)
        .await
        .unwrap();

    let roster_left: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(channel.id)
    .bind(guest)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(roster_left, 0);

    let tuples_left: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples WHERE object_type = 'conversation' AND object_id = $1 AND subject_id = $2",
    )
    .bind(channel.id)
    .bind(guest)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(tuples_left, 0);

    let audits: Vec<String> = sqlx::query_scalar(
        "SELECT action FROM audit_logs \
         WHERE org_id = $1 AND actor_id = $2 AND object_id = $3 \
           AND action IN ('conversation.member_left', 'permission.revoked') \
         ORDER BY action ASC",
    )
    .bind(org_id)
    .bind(guest)
    .bind(channel.id)
    .fetch_all(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(
        audits,
        vec![
            "conversation.member_left".to_owned(),
            "permission.revoked".to_owned()
        ]
    );

    while process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let events = fanout.take();

    let left_targets: Vec<(Uuid, Uuid, serde_json::Value)> = events
        .iter()
        .filter(|(_, _, ev)| ev.event_type == "conversation.left")
        .map(|(o, u, ev)| (*o, *u, ev.data.clone()))
        .collect();
    assert_eq!(
        left_targets,
        vec![(
            org_id,
            guest,
            serde_json::json!({ "conversationId": channel.id.to_string(), "reason": "left" })
        )]
    );

    let mut removed_targets: Vec<Uuid> = events
        .iter()
        .filter(|(_, _, ev)| ev.event_type == "conversation.members_removed")
        .map(|(_, u, _)| *u)
        .collect();
    removed_targets.sort();
    let mut expected_remaining = vec![owner, member];
    expected_remaining.sort();
    assert_eq!(removed_targets, expected_remaining);

    // Re-adding the guest restores access to prior messages.
    f.service
        .add_members(&c_owner, channel.id, &[guest.to_string()])
        .await
        .unwrap();
    let history = f
        .service
        .list_messages(&c_guest, channel.id, &MessageListParams::default())
        .await
        .unwrap();
    assert_eq!(history.data.len(), 1);
    assert_eq!(history.data[0].body, "before leave");

    // Even when every member leaves, the conversation and messages remain in the database.
    for leaver in [&c_guest, &c_member, &c_owner] {
        f.service
            .leave_conversation(leaver, channel.id)
            .await
            .unwrap();
    }
    let still_exists: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM conversations WHERE id = $1), \
                (SELECT count(*) FROM messages WHERE conversation_id = $1)",
    )
    .bind(channel.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(still_exists, (1, 1));

    f.finish().await;
}

#[tokio::test]
async fn send_fails_with_not_found_and_rolls_back_when_member_row_is_deleted_mid_flight() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u1 = f.create_user(org_id, "owner", "Alex").await;
    let u2 = f.create_user(org_id, "member", "Sam").await;
    let c1 = caller(org_id, u1, OrgRole::Owner);
    let c2 = caller(org_id, u2, OrgRole::Member);

    let channel = f
        .service
        .create_channel(
            &c1,
            CreateChannelInput {
                is_external: false,
                name: "race".to_owned(),
                description: String::new(),
                member_ids: vec![u2.to_string()],
            },
        )
        .await
        .unwrap();

    // Hold FOR UPDATE on u2's member row so send blocks on its cursor update, then delete it.
    let mut lock_tx = f.db.pool.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 FOR UPDATE",
    )
    .bind(channel.id)
    .bind(u2)
    .fetch_one(&mut *lock_tx)
    .await
    .unwrap();

    let svc = f.service.clone();
    let cid = channel.id;
    let send_handle = tokio::spawn(async move {
        svc.send_message(
            &c2,
            cid,
            SendMessageInput {
                body: "racing message".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("race-1".to_owned()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
        .bind(channel.id)
        .bind(u2)
        .execute(&mut *lock_tx)
        .await
        .unwrap();
    lock_tx.commit().await.unwrap();

    let err = send_handle.await.unwrap().unwrap_err();
    assert!(matches!(err, MessageError::NotFound), "{err:?}");

    let (msg_count, last_seq): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM messages WHERE conversation_id = $1), \
                (SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1)",
    )
    .bind(channel.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!((msg_count, last_seq), (0, 0));

    f.finish().await;
}

#[tokio::test]
async fn mark_read_emits_unread_count_and_member_read_only_when_advancing() {
    let f = Fixture::new().await;
    let org_a = f.create_org("OrgA").await;
    let org_b = f.create_org("OrgB").await;
    let ua = f.create_user(org_a, "member", "Alice").await;
    let ub = f.create_user(org_b, "member", "Bob").await;
    f.accept_external_contact(org_a, ua, "a@a.test", org_b, ub, "b@b.test")
        .await;
    let ca = caller(org_a, ua, OrgRole::Member);
    let cb = caller(org_b, ub, OrgRole::Member);

    let dm = match f
        .service
        .create_ext_dm_with_id(&ca, Uuid::now_v7(), ub)
        .await
        .unwrap()
    {
        ConversationOutcome::Created(c) | ConversationOutcome::Existing(c) => c,
    };
    for i in 1..=3 {
        f.service
            .send_message(
                &ca,
                dm.id,
                SendMessageInput {
                    body: format!("msg {i}"),
                    attachment_ids: Vec::new(),
                    idempotency_key: Some(format!("ext-{i}")),
                    thread_root_id: None,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
    }

    let fanout = RecordingFanout::default();
    while process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    fanout.take();

    let state = f.service.mark_read(&cb, dm.id, 2).await.unwrap();
    assert_eq!(state.last_read_seq, 2);
    assert_eq!(state.unread_count, 1);

    while process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let events = fanout.take();

    let read_events: Vec<(Uuid, Uuid, serde_json::Value)> = events
        .iter()
        .filter(|(_, _, ev)| ev.event_type == "conversation.read")
        .map(|(o, u, ev)| (*o, *u, ev.data.clone()))
        .collect();
    assert_eq!(
        read_events,
        vec![(
            org_b,
            ub,
            serde_json::json!({
                "conversationId": dm.id.to_string(),
                "lastReadSeq": 2,
                "unreadCount": 1
            })
        )]
    );

    let mut member_read_events: Vec<(Uuid, Uuid, Uuid, serde_json::Value)> = events
        .iter()
        .filter(|(_, _, ev)| ev.event_type == "conversation.member_read")
        .map(|(o, u, ev)| (*o, *u, ev.tenant_id, ev.data.clone()))
        .collect();
    member_read_events.sort_by_key(|(_, u, _, _)| *u);
    let mut expected_users = [(org_a, ua), (org_b, ub)];
    expected_users.sort_by_key(|(_, u)| *u);
    let expected_payload = serde_json::json!({
        "conversationId": dm.id.to_string(),
        "userId": ub.to_string(),
        "lastReadSeq": 2
    });
    assert_eq!(
        member_read_events,
        vec![
            (
                expected_users[0].0,
                expected_users[0].1,
                expected_users[0].0,
                expected_payload.clone()
            ),
            (
                expected_users[1].0,
                expected_users[1].1,
                expected_users[1].0,
                expected_payload
            ),
        ]
    );

    // Non-advancing read emits neither event.
    let stale = f.service.mark_read(&cb, dm.id, 1).await.unwrap();
    assert_eq!(stale.last_read_seq, 2);
    assert_eq!(stale.unread_count, 1);
    while process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    assert!(fanout.take().is_empty());

    f.finish().await;
}

#[tokio::test]
async fn chat_membership_hook_emits_member_updated_without_locking_counters() {
    let f = Fixture::new().await;
    let org_a = f.create_org("OrgA").await;
    let org_b = f.create_org("OrgB").await;
    let u_a = f.create_user(org_a, "owner", "Alice").await;
    let u_peer = f.create_user(org_a, "member", "Bob").await;
    let u_unrelated = f.create_user(org_a, "admin", "Cara").await;
    let u_b = f.create_user(org_b, "member", "Dan").await;
    f.accept_external_contact(org_a, u_a, "a@a.test", org_b, u_b, "b@b.test")
        .await;

    let ca = caller(org_a, u_a, OrgRole::Owner);
    let c_unrelated = caller(org_a, u_unrelated, OrgRole::Admin);

    let shared_ch = f
        .service
        .create_channel(
            &ca,
            CreateChannelInput {
                is_external: false,
                name: "shared".to_owned(),
                description: String::new(),
                member_ids: vec![u_peer.to_string()],
            },
        )
        .await
        .unwrap();
    let ext_dm = match f
        .service
        .create_ext_dm_with_id(&ca, Uuid::now_v7(), u_b)
        .await
        .unwrap()
    {
        ConversationOutcome::Created(c) | ConversationOutcome::Existing(c) => c,
    };
    let unrelated_ch = f
        .service
        .create_channel(
            &c_unrelated,
            CreateChannelInput {
                is_external: false,
                name: "unrelated".to_owned(),
                description: String::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();

    let fanout = RecordingFanout::default();
    while process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    fanout.take();

    // Hold FOR UPDATE on chat_channel_counters to verify the hook never touches or locks it.
    let mut counter_lock_tx = f.db.pool.begin().await.unwrap();
    sqlx::query("SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE")
        .bind(shared_ch.id)
        .fetch_one(&mut *counter_lock_tx)
        .await
        .unwrap();

    let mut hook_tx = f.db.pool.begin().await.unwrap();
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org_a)
        .bind(u_a)
        .execute(&mut *hook_tx)
        .await
        .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        ChatMembershipHook::default().membership_changed(&mut hook_tx, org_a, u_a, false),
    )
    .await
    .expect("hook must not block on chat_channel_counters")
    .unwrap();
    hook_tx.commit().await.unwrap();
    counter_lock_tx.commit().await.unwrap();

    while process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let (transfers, events): (Vec<_>, Vec<_>) = fanout
        .take()
        .into_iter()
        .partition(|(_, _, ev)| ev.event_type == "conversation.owner_transferred");

    // Deactivating the owner of shared_ch hands it to u_peer, the only other eligible member.
    let [(transfer_org, transfer_user, transfer)] = transfers.as_slice() else {
        panic!(
            "expected one owner_transferred event, got {}",
            transfers.len()
        );
    };
    assert_eq!(*transfer_org, org_a);
    assert_eq!(*transfer_user, u_peer);
    assert_eq!(transfer.tenant_id, org_a);
    assert_eq!(
        transfer.data,
        serde_json::json!({
            "conversationId": shared_ch.id.to_string(),
            "fromUserId": u_a.to_string(),
            "toUserId": u_peer.to_string(),
            "reason": "deactivated",
        })
    );

    let mut delivered: Vec<(Uuid, Uuid, serde_json::Value)> = events
        .into_iter()
        .map(|(o, u, ev)| {
            assert_eq!(ev.event_type, "conversation.member_updated");
            assert_eq!(ev.tenant_id, o);
            (o, u, ev.data)
        })
        .collect();
    delivered.sort_by_key(|(_, u, _)| *u);
    assert_eq!(
        delivered,
        vec![
            (
                org_a,
                u_peer,
                serde_json::json!({
                    "conversationId": shared_ch.id.to_string(),
                    "userId": u_a.to_string(),
                    "isActive": false
                })
            ),
            (
                org_b,
                u_b,
                serde_json::json!({
                    "conversationId": ext_dm.id.to_string(),
                    "userId": u_a.to_string(),
                    "isActive": false
                })
            ),
        ]
    );
    assert!(
        !delivered.iter().any(|(_, u, data)| *u == u_unrelated
            || data["conversationId"] == unrelated_ch.id.to_string())
    );

    f.finish().await;
}
