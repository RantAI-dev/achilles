//! PostgreSQL integration tests for W3-7 chat & notify hooks: `ConversationLifecycleHook`,
//! `insert_call_system_message`, `mark_call_card_ended`, and `ActiveCallReader`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use achilles_audit::{Actor, AuditContext};
use achilles_auth::{BoxFuture, OrgRole};
use achilles_core::calls::{ActiveCallError, ActiveCallReader, ActiveCallSummary};
use achilles_message::{
    CallOutcome, CallSystemMessage, CardAction, CardActionContext, CardActionInput,
    CardActionStyle, CardCreateContext, CardCreated, CardError, CardHandler, CardOutcome,
    CardRegistry, CardView, ConversationCloseReason, ConversationLifecycleHook,
    ConversationOutcome, CreateChannelInput, LifecycleHookError, MessageError, MessageKind,
    MessageService, SystemMessageType, insert_call_system_message, mark_call_card_ended,
};
use achilles_perm::PgPermissionService;
use serde_json::{Value, json};
use sqlx::{PgConnection, Postgres, Row, Transaction};
use tokio::sync::Notify;
use uuid::Uuid;

use super::{Fixture, caller};

#[derive(Clone, Debug, PartialEq, Eq)]
enum HookCall {
    MemberLeft {
        conversation_id: Uuid,
        org_id: Uuid,
        user_id: Uuid,
    },
    ConversationClosed {
        conversation_id: Uuid,
        reason: ConversationCloseReason,
        departed: Option<(Uuid, Uuid)>,
        actor_is_system: bool,
    },
}

#[derive(Default)]
struct RecordingHook {
    calls: Mutex<Vec<HookCall>>,
    fail_member_left: AtomicBool,
}

impl RecordingHook {
    fn take(&self) -> Vec<HookCall> {
        std::mem::take(&mut *self.calls.lock().unwrap())
    }
}

impl ConversationLifecycleHook for RecordingHook {
    fn member_left<'a, 'c>(
        &'a self,
        _tx: &'a mut Transaction<'c, Postgres>,
        _audit: &'a AuditContext,
        conversation_id: Uuid,
        org_id: Uuid,
        user_id: Uuid,
    ) -> BoxFuture<'a, Result<(), LifecycleHookError>>
    where
        'c: 'a,
    {
        Box::pin(async move {
            if self.fail_member_left.load(Ordering::SeqCst) {
                return Err(LifecycleHookError {
                    cause: "injected hook failure".to_owned(),
                    retry: achilles_core::error::RetryClass::Refused,
                });
            }
            self.calls.lock().unwrap().push(HookCall::MemberLeft {
                conversation_id,
                org_id,
                user_id,
            });
            Ok(())
        })
    }

    fn conversation_closed<'a, 'c>(
        &'a self,
        _tx: &'a mut Transaction<'c, Postgres>,
        audit: &'a AuditContext,
        conversation_id: Uuid,
        reason: ConversationCloseReason,
        departed: Option<(Uuid, Uuid)>,
    ) -> BoxFuture<'a, Result<(), LifecycleHookError>>
    where
        'c: 'a,
    {
        let actor_is_system = audit.actor == Actor::system();
        Box::pin(async move {
            self.calls
                .lock()
                .unwrap()
                .push(HookCall::ConversationClosed {
                    conversation_id,
                    reason,
                    departed,
                    actor_is_system,
                });
            Ok(())
        })
    }
}

struct RecordingActiveCalls {
    summary: ActiveCallSummary,
    target_conv_id: Uuid,
    batches: Mutex<Vec<Vec<Uuid>>>,
}

impl ActiveCallReader for RecordingActiveCalls {
    fn active_calls<'a>(
        &'a self,
        _org_id: Uuid,
        _user_id: Uuid,
        conversation_ids: &'a [Uuid],
    ) -> achilles_core::calls::BoxFuture<
        'a,
        Result<HashMap<Uuid, ActiveCallSummary>, ActiveCallError>,
    > {
        Box::pin(async move {
            self.batches.lock().unwrap().push(conversation_ids.to_vec());
            let mut map = HashMap::new();
            if conversation_ids.contains(&self.target_conv_id) {
                map.insert(self.target_conv_id, self.summary.clone());
            }
            Ok(map)
        })
    }
}

struct TestCallCardHandler;

impl CardHandler for TestCallCardHandler {
    fn card_type(&self) -> &'static str {
        "calls.call"
    }

    fn is_client_creatable(&self) -> bool {
        false
    }

    fn create(&self, _ctx: &CardCreateContext, input: &Value) -> Result<CardCreated, CardError> {
        let call_id = input["callId"].as_str().unwrap_or("call-1").to_owned();
        let text = input["text"]
            .as_str()
            .unwrap_or("Alice started an audio call.")
            .to_owned();
        Ok(CardCreated {
            normalized_input: input.clone(),
            state: json!({ "callId": call_id }),
            view: CardView {
                card_type: "calls.call".to_owned(),
                title: "Call in progress".to_owned(),
                text: Some(text),
                status: Some("live".to_owned()),
                fields: vec![],
                actions: vec![CardAction {
                    id: "join".to_owned(),
                    label: "Join call".to_owned(),
                    style: CardActionStyle::Primary,
                    value: Some(json!({ "callId": call_id })),
                    is_disabled: false,
                    allowed_user_ids: None,
                    selected_user_ids: vec![],
                }],
            },
        })
    }

    fn act<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _ctx: &'a CardActionContext,
        _state: &'a Value,
        _action: &'a CardActionInput,
    ) -> BoxFuture<'a, Result<CardOutcome, CardError>> {
        Box::pin(async { Ok(CardOutcome::Unchanged) })
    }
}

fn service_with_hook(f: &Fixture, hook: Arc<RecordingHook>) -> MessageService {
    let perm = Arc::new(PgPermissionService::new(f.db.pool.clone()));
    let notify = Arc::new(Notify::new());
    MessageService::new(f.db.pool.clone(), perm, notify).with_lifecycle_hook(hook)
}

#[tokio::test]
async fn lifecycle_hook_records_leave_removal_dissolve_archive_and_last_leaver() {
    let f = Fixture::new().await;
    let hook = Arc::new(RecordingHook::default());
    let svc = service_with_hook(&f, Arc::clone(&hook));

    let org_id = f.create_org("Hook Org").await;
    let owner = f.create_user(org_id, "owner", "Owner").await;
    let admin = f.create_user(org_id, "admin", "Org Admin").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let bob = f.create_user(org_id, "member", "Bob").await;

    let c_owner = caller(org_id, owner, OrgRole::Owner);
    let c_admin = caller(org_id, admin, OrgRole::Admin);
    let c_alice = caller(org_id, alice, OrgRole::Member);
    let c_bob = caller(org_id, bob, OrgRole::Member);

    let ch1 = svc
        .create_channel(
            &c_owner,
            CreateChannelInput {
                is_external: false,
                name: "hooks-1".to_owned(),
                description: String::new(),
                member_ids: vec![alice.to_string(), bob.to_string()],
            },
        )
        .await
        .unwrap();

    // 1. Removal calls `member_left`.
    svc.remove_member(&c_owner, ch1.id, bob).await.unwrap();
    assert_eq!(
        hook.take(),
        vec![HookCall::MemberLeft {
            conversation_id: ch1.id,
            org_id,
            user_id: bob,
        }]
    );

    // 2. Leave (while owner still remains) calls `member_left`.
    svc.leave_conversation(&c_alice, ch1.id).await.unwrap();
    assert_eq!(
        hook.take(),
        vec![HookCall::MemberLeft {
            conversation_id: ch1.id,
            org_id,
            user_id: alice,
        }]
    );

    // 3. Last leaver archives the channel and calls `conversation_closed(Archived, Some(leaver))`
    //    with `Actor::system()` instead of `member_left`.
    svc.leave_conversation(&c_owner, ch1.id).await.unwrap();
    assert_eq!(
        hook.take(),
        vec![HookCall::ConversationClosed {
            conversation_id: ch1.id,
            reason: ConversationCloseReason::Archived,
            departed: Some((org_id, owner)),
            actor_is_system: true,
        }]
    );

    // 4. Manual archive calls `conversation_closed(Archived, None)`.
    let ch2 = svc
        .create_channel(
            &c_owner,
            CreateChannelInput {
                is_external: false,
                name: "hooks-2".to_owned(),
                description: String::new(),
                member_ids: vec![alice.to_string()],
            },
        )
        .await
        .unwrap();
    svc.archive_conversation(&c_owner, ch2.id).await.unwrap();
    assert_eq!(
        hook.take(),
        vec![HookCall::ConversationClosed {
            conversation_id: ch2.id,
            reason: ConversationCloseReason::Archived,
            departed: None,
            actor_is_system: false,
        }]
    );
    // Archiving an already-archived channel is a no-op and does not re-fire the hook.
    svc.archive_conversation(&c_owner, ch2.id).await.unwrap();
    assert!(hook.take().is_empty());

    // 5. Dissolve (owner path) calls `conversation_closed(Dissolved, None)`.
    svc.dissolve_conversation(&c_owner, ch2.id).await.unwrap();
    assert_eq!(
        hook.take(),
        vec![HookCall::ConversationClosed {
            conversation_id: ch2.id,
            reason: ConversationCloseReason::Dissolved,
            departed: None,
            actor_is_system: false,
        }]
    );

    // 6. Dissolve (org-admin path) calls `conversation_closed(Dissolved, None)`.
    let ch3 = svc
        .create_channel(
            &c_owner,
            CreateChannelInput {
                is_external: false,
                name: "hooks-3".to_owned(),
                description: String::new(),
                member_ids: vec![bob.to_string()],
            },
        )
        .await
        .unwrap();
    svc.dissolve_conversation(&c_admin, ch3.id).await.unwrap();
    assert_eq!(
        hook.take(),
        vec![HookCall::ConversationClosed {
            conversation_id: ch3.id,
            reason: ConversationCloseReason::Dissolved,
            departed: None,
            actor_is_system: false,
        }]
    );

    // 7. A hook error rolls back the leave and preserves the roster row.
    let ch4 = svc
        .create_channel(
            &c_owner,
            CreateChannelInput {
                is_external: false,
                name: "hooks-4".to_owned(),
                description: String::new(),
                member_ids: vec![bob.to_string()],
            },
        )
        .await
        .unwrap();
    hook.fail_member_left.store(true, Ordering::SeqCst);
    let err = svc.leave_conversation(&c_bob, ch4.id).await.unwrap_err();
    assert!(
        matches!(err, MessageError::Lifecycle(_)),
        "a hook failure surfaces as the lifecycle error, got {err:?}"
    );

    let still_member: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2)",
    )
    .bind(ch4.id)
    .bind(bob)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert!(still_member, "leave must roll back when hook fails");

    f.finish().await;
}

#[tokio::test]
async fn insert_call_system_message_writes_missed_and_ended_without_touching_read_seq() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Calls Msg Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let bob = f.create_user(org_id, "member", "Bob").await;
    let c_alice = caller(org_id, alice, OrgRole::Member);

    let ch = f
        .service
        .create_channel(
            &c_alice,
            CreateChannelInput {
                is_external: false,
                name: "calls-sys".to_owned(),
                description: String::new(),
                member_ids: vec![bob.to_string()],
            },
        )
        .await
        .unwrap();

    // 1. Missed audio call.
    let mut tx = f.db.pool.begin().await.unwrap();
    let missed = insert_call_system_message(
        &mut tx,
        CallSystemMessage {
            conversation_id: ch.id,
            initiator_org_id: org_id,
            initiator_id: alice,
            media_kind: "audio",
            outcome: CallOutcome::Missed,
        },
    )
    .await
    .unwrap()
    .expect("active conversation writes missed call message");
    tx.commit().await.unwrap();

    assert_eq!(missed.kind, MessageKind::System);
    assert_eq!(missed.body, "Missed audio call from Alice.");
    let missed_sys = missed.system.as_ref().expect("system info");
    assert_eq!(missed_sys.r#type, SystemMessageType::CallMissed);
    assert_eq!(missed_sys.actor_id, alice);
    assert!(missed_sys.user_ids.is_empty());
    assert_eq!(missed_sys.media_kind.as_deref(), Some("audio"));
    assert_eq!(missed_sys.duration_seconds, None);

    let row = sqlx::query("SELECT kind, payload FROM messages WHERE id = $1")
        .bind(missed.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(row.try_get::<String, _>("kind").unwrap(), "system");
    let payload: Value = row.try_get("payload").unwrap();
    assert_eq!(payload["type"], "call_missed");
    assert_eq!(payload["mediaKind"], "audio");
    assert!(payload.get("durationSeconds").is_none());

    // 2. Declined audio call: `call_declined`, with the caller as actor and no duration.
    let mut tx = f.db.pool.begin().await.unwrap();
    let declined = insert_call_system_message(
        &mut tx,
        CallSystemMessage {
            conversation_id: ch.id,
            initiator_org_id: org_id,
            initiator_id: alice,
            media_kind: "audio",
            outcome: CallOutcome::Declined,
        },
    )
    .await
    .unwrap()
    .expect("active conversation writes declined call message");
    tx.commit().await.unwrap();

    assert_eq!(declined.body, "Declined audio call from Alice.");
    let declined_sys = declined.system.as_ref().expect("system info");
    assert_eq!(declined_sys.r#type, SystemMessageType::CallDeclined);
    assert_eq!(declined_sys.actor_id, alice);
    assert_eq!(declined_sys.media_kind.as_deref(), Some("audio"));
    assert_eq!(declined_sys.duration_seconds, None);

    // 3. Ended video call (>= 1 hour formats as h:mm:ss).
    let mut tx = f.db.pool.begin().await.unwrap();
    let ended = insert_call_system_message(
        &mut tx,
        CallSystemMessage {
            conversation_id: ch.id,
            initiator_org_id: org_id,
            initiator_id: alice,
            media_kind: "video",
            outcome: CallOutcome::Ended {
                duration_seconds: 3909,
            },
        },
    )
    .await
    .unwrap()
    .expect("active conversation writes ended call message");
    tx.commit().await.unwrap();

    assert_eq!(ended.kind, MessageKind::System);
    assert_eq!(ended.body, "Video call ended (1:05:09).");
    let ended_sys = ended.system.as_ref().expect("system info");
    assert_eq!(ended_sys.r#type, SystemMessageType::CallEnded);
    assert_eq!(ended_sys.media_kind.as_deref(), Some("video"));
    assert_eq!(ended_sys.duration_seconds, Some(3909));

    // `last_read_seq` of every member remains 0.
    let read_seqs: Vec<i64> = sqlx::query_scalar(
        "SELECT last_read_seq FROM conversation_members WHERE conversation_id = $1",
    )
    .bind(ch.id)
    .fetch_all(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(read_seqs, vec![0, 0]);

    // `message.created` outbox rows exist for both messages.
    let outbox_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'message.created'",
    )
    .bind(ch.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(outbox_count, 3);

    // 4. Archived conversation returns Ok(None) and writes nothing.
    f.service
        .archive_conversation(&c_alice, ch.id)
        .await
        .unwrap();
    let mut tx = f.db.pool.begin().await.unwrap();
    let skipped = insert_call_system_message(
        &mut tx,
        CallSystemMessage {
            conversation_id: ch.id,
            initiator_org_id: org_id,
            initiator_id: alice,
            media_kind: "audio",
            outcome: CallOutcome::Ended {
                duration_seconds: 12,
            },
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert!(skipped.is_none());

    let msg_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM messages WHERE conversation_id = $1")
            .bind(ch.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(msg_count, 3);

    f.finish().await;
}

#[tokio::test]
async fn mark_call_card_ended_rewrites_card_bumps_rev_and_is_idempotent() {
    let f = Fixture::new().await;
    let mut registry = CardRegistry::with_builtins();
    registry.register(Arc::new(TestCallCardHandler)).unwrap();
    let perm = Arc::new(PgPermissionService::new(f.db.pool.clone()));
    let notify = Arc::new(Notify::new());
    let svc =
        MessageService::new(f.db.pool.clone(), perm, notify).with_card_registry(Arc::new(registry));

    let org_id = f.create_org("Card Org").await;
    let alice = f.create_user(org_id, "owner", "Alice").await;
    let c_alice = caller(org_id, alice, OrgRole::Owner);

    let ch = svc
        .create_channel(
            &c_alice,
            CreateChannelInput {
                is_external: false,
                name: "call-cards".to_owned(),
                description: String::new(),
                member_ids: vec![],
            },
        )
        .await
        .unwrap();

    let mut tx = f.db.pool.begin().await.unwrap();
    let card_msg = svc
        .post_card_in_tx(
            &mut tx,
            &c_alice,
            ch.id,
            "calls.call",
            json!({ "callId": "c1", "text": "Alice started an audio call." }),
            Some("call.c1".to_owned()),
        )
        .await
        .unwrap();
    let archived_card_msg = svc
        .post_card_in_tx(
            &mut tx,
            &c_alice,
            ch.id,
            "calls.call",
            json!({ "callId": "c2", "text": "Alice started a video call." }),
            Some("call.c2".to_owned()),
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(card_msg.rev, 0);

    // First call updates the card, bumps rev, and emits `message.updated`.
    let mut tx = f.db.pool.begin().await.unwrap();
    let changed = mark_call_card_ended(&mut tx, card_msg.id).await.unwrap();
    tx.commit().await.unwrap();
    assert!(changed);

    let row = sqlx::query("SELECT body, rev, payload FROM messages WHERE id = $1")
        .bind(card_msg.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(row.try_get::<String, _>("body").unwrap(), "Call ended");
    assert_eq!(row.try_get::<i64, _>("rev").unwrap(), 1);
    let payload: Value = row.try_get("payload").unwrap();
    assert_eq!(payload["view"]["status"], "ended");
    assert_eq!(payload["view"]["title"], "Call ended");
    assert_eq!(payload["view"]["text"], "Alice started an audio call.");
    assert_eq!(payload["view"]["actions"], json!([]));

    let updated_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'message.updated'",
    )
    .bind(ch.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(updated_count, 1);

    // Second call is a no-op and returns false.
    let mut tx = f.db.pool.begin().await.unwrap();
    let changed_again = mark_call_card_ended(&mut tx, card_msg.id).await.unwrap();
    tx.commit().await.unwrap();
    assert!(!changed_again);
    let rev_after: i64 = sqlx::query_scalar("SELECT rev FROM messages WHERE id = $1")
        .bind(card_msg.id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(rev_after, 1);

    // Works on archived conversations.
    svc.archive_conversation(&c_alice, ch.id).await.unwrap();
    let mut tx = f.db.pool.begin().await.unwrap();
    let changed_archived = mark_call_card_ended(&mut tx, archived_card_msg.id)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert!(changed_archived);

    // Returns false for a dissolved conversation or missing message.
    svc.dissolve_conversation(&c_alice, ch.id).await.unwrap();
    let mut tx = f.db.pool.begin().await.unwrap();
    assert!(!mark_call_card_ended(&mut tx, Uuid::now_v7()).await.unwrap());
    // Reset status on row directly just to verify dissolved check returns false.
    sqlx::query(
        "UPDATE messages SET payload = jsonb_set(payload, '{view,status}', '\"live\"') WHERE id = $1",
    )
    .bind(archived_card_msg.id)
    .execute(&mut *tx)
    .await
    .unwrap();
    assert!(
        !mark_call_card_ended(&mut tx, archived_card_msg.id)
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();

    f.finish().await;
}

#[tokio::test]
async fn active_call_reader_populates_list_get_and_existing_dm() {
    let f = Fixture::new().await;
    let org_id = f.create_org("ActiveCall Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let bob = f.create_user(org_id, "member", "Bob").await;
    let c_alice = caller(org_id, alice, OrgRole::Member);

    let dm = match f
        .service
        .create_or_get_dm(&c_alice, Some(&bob.to_string()))
        .await
        .unwrap()
    {
        ConversationOutcome::Created(c) => c,
        ConversationOutcome::Existing(_) => panic!("expected Created"),
    };
    assert!(dm.active_call.is_none());

    let summary = ActiveCallSummary {
        id: Uuid::now_v7(),
        meeting_id: Uuid::now_v7(),
        media_kind: "audio".to_owned(),
        scope: "direct".to_owned(),
        state: "ringing".to_owned(),
        is_ringing_group: true,
        initiator_id: alice,
        ring_expires_at: Some("2026-12-07T16:00:00.000Z".to_owned()),
        joined_count: 1,
        my_state: Some("joined".to_owned()),
        is_silent: false,
    };
    let reader = Arc::new(RecordingActiveCalls {
        summary: summary.clone(),
        target_conv_id: dm.id,
        batches: Mutex::new(Vec::new()),
    });
    let perm = Arc::new(PgPermissionService::new(f.db.pool.clone()));
    let notify = Arc::new(Notify::new());
    let svc = MessageService::new(f.db.pool.clone(), perm, notify)
        .with_active_call_reader(reader.clone());

    let listed = svc.list_conversations(&c_alice, None, None).await.unwrap();
    assert_eq!(listed.data.len(), 1);
    assert_eq!(listed.data[0].active_call, Some(summary.clone()));

    let fetched = svc.get_conversation(&c_alice, dm.id).await.unwrap();
    assert_eq!(fetched.active_call, Some(summary.clone()));

    let existing = match svc
        .create_or_get_dm(&c_alice, Some(&bob.to_string()))
        .await
        .unwrap()
    {
        ConversationOutcome::Existing(c) => c,
        ConversationOutcome::Created(_) => panic!("expected Existing"),
    };
    assert_eq!(existing.active_call, Some(summary));

    let batches = reader.batches.lock().unwrap().clone();
    assert_eq!(batches, vec![vec![dm.id], vec![dm.id], vec![dm.id]]);

    f.finish().await;
}

struct FailingActiveCalls;

impl ActiveCallReader for FailingActiveCalls {
    fn active_calls<'a>(
        &'a self,
        _org_id: Uuid,
        _user_id: Uuid,
        _conversation_ids: &'a [Uuid],
    ) -> achilles_core::calls::BoxFuture<
        'a,
        Result<HashMap<Uuid, ActiveCallSummary>, ActiveCallError>,
    > {
        Box::pin(async { Err(ActiveCallError("injected reader failure".to_owned())) })
    }
}

#[tokio::test]
async fn failing_active_call_reader_does_not_turn_committed_write_into_error() {
    let f = Fixture::new().await;
    let perm = Arc::new(PgPermissionService::new(f.db.pool.clone()));
    let notify = Arc::new(Notify::new());
    let svc = MessageService::new(f.db.pool.clone(), perm, notify)
        .with_active_call_reader(Arc::new(FailingActiveCalls));

    let org_id = f.create_org("Failing Reader Org").await;
    let alice = f.create_user(org_id, "owner", "Alice").await;
    let bob = f.create_user(org_id, "member", "Bob").await;
    let c_alice = caller(org_id, alice, OrgRole::Owner);

    let ch = svc
        .create_channel(
            &c_alice,
            CreateChannelInput {
                is_external: false,
                name: "failing-reader".to_owned(),
                description: String::new(),
                member_ids: vec![],
            },
        )
        .await
        .unwrap();

    // The write commits; the reader failure leaves `active_call` unset instead of erroring.
    let updated = svc
        .add_members(&c_alice, ch.id, &[bob.to_string()])
        .await
        .unwrap();
    assert!(updated.active_call.is_none());

    f.finish().await;
}

#[tokio::test]
async fn mark_call_card_ended_with_broken_payload_returns_false() {
    let f = Fixture::new().await;
    let mut registry = CardRegistry::with_builtins();
    registry.register(Arc::new(TestCallCardHandler)).unwrap();
    let perm = Arc::new(PgPermissionService::new(f.db.pool.clone()));
    let notify = Arc::new(Notify::new());
    let svc =
        MessageService::new(f.db.pool.clone(), perm, notify).with_card_registry(Arc::new(registry));

    let org_id = f.create_org("Broken Card Org").await;
    let alice = f.create_user(org_id, "owner", "Alice").await;
    let c_alice = caller(org_id, alice, OrgRole::Owner);

    let ch = svc
        .create_channel(
            &c_alice,
            CreateChannelInput {
                is_external: false,
                name: "broken-cards".to_owned(),
                description: String::new(),
                member_ids: vec![],
            },
        )
        .await
        .unwrap();

    let mut tx = f.db.pool.begin().await.unwrap();
    let card_msg = svc
        .post_card_in_tx(
            &mut tx,
            &c_alice,
            ch.id,
            "calls.call",
            json!({ "callId": "c1", "text": "Alice started an audio call." }),
            Some("call.c1".to_owned()),
        )
        .await
        .unwrap();
    sqlx::query("UPDATE messages SET payload = '{\"broken\": true}'::jsonb WHERE id = $1")
        .bind(card_msg.id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let mut tx = f.db.pool.begin().await.unwrap();
    assert!(!mark_call_card_ended(&mut tx, card_msg.id).await.unwrap());
    tx.commit().await.unwrap();

    f.finish().await;
}

#[tokio::test]
async fn conversation_reads_carry_the_call_system_payload_as_last_message_system() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Preview Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let bob = f.create_user(org_id, "member", "Bob").await;
    let c_alice = caller(org_id, alice, OrgRole::Member);

    let ch = f
        .service
        .create_channel(
            &c_alice,
            CreateChannelInput {
                is_external: false,
                name: "preview-system".to_owned(),
                description: String::new(),
                member_ids: vec![bob.to_string()],
            },
        )
        .await
        .unwrap();

    let mut tx = f.db.pool.begin().await.unwrap();
    insert_call_system_message(
        &mut tx,
        CallSystemMessage {
            conversation_id: ch.id,
            initiator_org_id: org_id,
            initiator_id: alice,
            media_kind: "audio",
            outcome: CallOutcome::Missed,
        },
    )
    .await
    .unwrap()
    .expect("active conversation writes the call message");
    tx.commit().await.unwrap();

    let view = f.service.get_conversation(&c_alice, ch.id).await.unwrap();
    let preview = view
        .last_message
        .expect("the call message is the last message");
    let system = preview
        .system
        .expect("a system preview carries its payload");
    assert_eq!(system.r#type, SystemMessageType::CallMissed);
    assert_eq!(system.actor_id, alice);
    assert_eq!(system.media_kind.as_deref(), Some("audio"));

    let page = f
        .service
        .list_conversations(&c_alice, None, None)
        .await
        .unwrap();
    let listed = page
        .data
        .iter()
        .find(|c| c.id == ch.id)
        .and_then(|c| c.last_message.as_ref())
        .and_then(|m| m.system.as_ref())
        .expect("the list carries the same payload");
    assert_eq!(listed.r#type, SystemMessageType::CallMissed);

    f.service
        .send_message(
            &c_alice,
            ch.id,
            achilles_message::SendMessageInput {
                body: "hello".to_owned(),
                idempotency_key: Some("preview-text".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let view = f.service.get_conversation(&c_alice, ch.id).await.unwrap();
    let preview = view
        .last_message
        .expect("the text message is the last message");
    assert!(
        preview.system.is_none(),
        "a text preview carries no system payload"
    );

    f.finish().await;
}
