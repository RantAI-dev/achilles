#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for `achilles-message` (`--features pg-tests`).

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::{Arc, Mutex};

use achilles_auth::OrgRole;
use achilles_core::request_id::RequestId;
use achilles_message::{
    Caller, ConversationOutcome, CreateChannelInput, Fanout, MessageError, MessageListParams,
    MessageService, RealtimeEvent, SendMessageInput, process_one_outbox_row,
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
                name: "dispatch".to_owned(),
                description: String::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();

    let fanout = RecordingFanout::default();
    // Drain the channel creation event first.
    assert!(process_one_outbox_row(&f.db.pool, &fanout).await.unwrap());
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

    assert!(process_one_outbox_row(&f.db.pool, &fanout).await.unwrap());
    assert!(fanout.take().is_empty());

    let (status, attempts, delayed): (String, i32, bool) = sqlx::query_as(
        "SELECT status, attempts, available_at > now() FROM outbox_events WHERE id = $1",
    )
    .bind(bad_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(status, "pending");
    assert_eq!(attempts, 1);
    assert!(delayed);

    // Next process skips `bad_id` (backoff in future) and publishes `good_id` cleanly.
    assert!(process_one_outbox_row(&f.db.pool, &fanout).await.unwrap());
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
    assert!(process_one_outbox_row(&f.db.pool, &fanout).await.unwrap());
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
    assert!(process_one_outbox_row(&f.db.pool, &fanout).await.unwrap());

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
