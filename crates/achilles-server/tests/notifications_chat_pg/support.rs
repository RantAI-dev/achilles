#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Fixtures for the chat notification tests: a seeded org with members, real sends through
//! `MessageService`, and running the chat source on outbox rows.

use std::sync::Arc;
use std::time::SystemTime;

use achilles_auth::OrgRole;
use achilles_core::request_id::RequestId;
use achilles_message::{
    AttachmentField, AttachmentInput, Caller as ChatCaller, ConversationOutcome,
    CreateChannelInput, Message, MessageService, SendMessageInput,
};
use achilles_notify::{Draft, NotificationSource, Recipient, SourceAction, SourceEvent, TargetRef};
use achilles_perm::PgPermissionService;
use achilles_server::notifications::chat_source_for_test;
use serde_json::Value;
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

use super::pg::TestDb;

/// A seeded org: `users[i]` is the i-th member named in [`Fixture::new`].
pub struct Fixture {
    pub db: TestDb,
    pub org_id: Uuid,
    pub users: Vec<Uuid>,
    pub msgs: MessageService,
    pub source: Arc<dyn NotificationSource>,
    /// The dispatcher wake `msgs` notifies after each commit that wrote outbox rows.
    pub wake: Arc<Notify>,
}

impl Fixture {
    /// Creates an org with one active member per name, in order.
    pub async fn new(org_name: &str, names: &[&str]) -> Self {
        let db = TestDb::new().await;
        let org_id = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
            .bind(org_id)
            .bind(org_name)
            .execute(&db.pool)
            .await
            .unwrap();

        let mut users = Vec::new();
        for name in names {
            let uid = Uuid::now_v7();
            sqlx::query(
                "INSERT INTO users (id, display_name, password_hash, status) \
                 VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
            )
            .bind(uid)
            .bind(*name)
            .execute(&db.pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
            )
            .bind(Uuid::now_v7())
            .bind(org_id)
            .bind(uid)
            .execute(&db.pool)
            .await
            .unwrap();
            users.push(uid);
        }

        let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
        let wake = Arc::new(Notify::new());
        let msgs = MessageService::new(db.pool.clone(), perm.clone(), Arc::clone(&wake));
        let source = chat_source_for_test(perm.clone(), db.pool.clone());
        Self {
            db,
            org_id,
            users,
            msgs,
            source,
            wake,
        }
    }

    pub fn pool(&self) -> &PgPool {
        &self.db.pool
    }

    pub fn caller(&self, user_id: Uuid) -> ChatCaller {
        ChatCaller {
            user_id,
            org_id: self.org_id,
            role: OrgRole::Member,
            request_id: Some(RequestId::from_header(Some("req-chat-notify-w214"))),
        }
    }

    pub fn recipient(&self, user_id: Uuid) -> Recipient {
        Recipient {
            org_id: self.org_id,
            user_id,
        }
    }

    /// A channel created by `owner` with `members` added.
    pub async fn channel(&self, owner: Uuid, members: &[Uuid]) -> Uuid {
        let channel = self
            .msgs
            .create_channel(
                &self.caller(owner),
                CreateChannelInput {
                    is_external: false,
                    name: "general".to_owned(),
                    description: String::new(),
                    member_ids: members.iter().map(Uuid::to_string).collect(),
                },
            )
            .await
            .unwrap();
        channel.id
    }

    /// The direct message between `a` and `b`, created by `a`.
    pub async fn dm(&self, a: Uuid, b: Uuid) -> Uuid {
        match self
            .msgs
            .create_or_get_dm(&self.caller(a), Some(&b.to_string()))
            .await
            .unwrap()
        {
            ConversationOutcome::Created(conversation)
            | ConversationOutcome::Existing(conversation) => conversation.id,
        }
    }

    /// Sends a plain text message.
    pub async fn send(&self, sender: Uuid, conversation: Uuid, body: &str) -> Message {
        self.send_with(sender, conversation, body, Vec::new(), None, Vec::new())
            .await
    }

    /// Sends a message with attachments, an optional thread root and mentions.
    pub async fn send_with(
        &self,
        sender: Uuid,
        conversation: Uuid,
        body: &str,
        attachment_ids: Vec<Uuid>,
        thread_root_id: Option<Uuid>,
        mention_user_ids: Vec<Uuid>,
    ) -> Message {
        self.msgs
            .send_message(
                &self.caller(sender),
                conversation,
                SendMessageInput {
                    body: body.to_owned(),
                    attachment_ids: attachment_ids
                        .iter()
                        .enumerate()
                        .map(|(index, id)| AttachmentInput {
                            field: AttachmentField::Id(index),
                            blob_id: Some(*id),
                            duration_ms: None,
                            waveform: None,
                        })
                        .collect(),
                    idempotency_key: Some(Uuid::now_v7().to_string()),
                    thread_root_id: thread_root_id.map(|id| id.to_string()),
                    mention_user_ids: mention_user_ids.iter().map(Uuid::to_string).collect(),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
    }

    /// A ready blob uploaded by `uploader`, viewable by them, written straight to the tables: the
    /// upload path needs object storage, which these tests do not have.
    pub async fn ready_blob(&self, uploader: Uuid, filename: &str, content_type: &str) -> Uuid {
        let blob_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO blobs \
             (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
              expires_at, uploaded_at) \
             VALUES ($1, $2, $3, 1, $4, $5, $6, 'ready', $7, now() + interval '1 day', now())",
        )
        .bind(blob_id)
        .bind(self.org_id)
        .bind(vec![0_u8; 32])
        .bind(content_type)
        .bind(filename)
        .bind(uploader)
        .bind(format!("blobs/{}/{blob_id}/1", self.org_id))
        .execute(self.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO permission_tuples \
             (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
             VALUES ($1, $2, 'blob', $3, 'viewer', 'user', $4)",
        )
        .bind(Uuid::now_v7())
        .bind(self.org_id)
        .bind(blob_id)
        .bind(uploader)
        .execute(self.pool())
        .await
        .unwrap();
        blob_id
    }
}

/// One outbox row, as the consumer would hand it to a source.
pub struct OutboxRow {
    pub id: Uuid,
    org_id: Option<Uuid>,
    event_type: String,
    aggregate_type: String,
    aggregate_id: Uuid,
    pub target: Option<Recipient>,
    pub payload: Value,
}

type OutboxDbRow = (
    Uuid,
    Option<Uuid>,
    String,
    String,
    Uuid,
    Option<Uuid>,
    Option<Uuid>,
    Value,
);

/// Every outbox row of `event_type`, oldest first. Each test owns its database, so no other test's
/// rows are in it.
pub async fn outbox_rows(pool: &PgPool, event_type: &str) -> Vec<OutboxRow> {
    let rows: Vec<OutboxDbRow> = sqlx::query_as(
        "SELECT id, org_id, event_type, aggregate_type, aggregate_id, \
                target_org_id, target_user_id, payload \
         FROM outbox_events WHERE event_type = $1 ORDER BY id",
    )
    .bind(event_type)
    .fetch_all(pool)
    .await
    .unwrap();
    rows.into_iter()
        .map(
            |(id, org_id, event_type, aggregate_type, aggregate_id, t_org, t_user, payload)| {
                OutboxRow {
                    id,
                    org_id,
                    event_type,
                    aggregate_type,
                    aggregate_id,
                    target: match (t_org, t_user) {
                        (Some(org_id), Some(user_id)) => Some(Recipient { org_id, user_id }),
                        _ => None,
                    },
                    payload,
                }
            },
        )
        .collect()
}

/// Runs `source` on one outbox row, as the consumer does inside its transaction.
pub async fn on_event(
    pool: &PgPool,
    source: &Arc<dyn NotificationSource>,
    row: &OutboxRow,
) -> Vec<SourceAction> {
    let mut conn = pool.acquire().await.unwrap();
    let event = SourceEvent {
        id: row.id,
        event_type: &row.event_type,
        org_id: row.org_id,
        aggregate_type: &row.aggregate_type,
        aggregate_id: row.aggregate_id,
        target: row.target,
        payload: &row.payload,
        occurred_at: SystemTime::now(),
    };
    source.on_event(&mut conn, &event).await.unwrap()
}

/// The `Notify` draft a thread reply (`chat_thread_reply`) makes for `recipient`.
pub fn thread_draft(
    recipient: Recipient,
    actor: Uuid,
    conversation: Uuid,
    root: Uuid,
    seq: i64,
    preview: Option<&str>,
) -> SourceAction {
    SourceAction::Notify(Draft {
        recipient,
        kind: "chat_thread_reply",
        actor_id: Some(actor),
        target: TargetRef {
            target_type: "message".to_owned(),
            id: root,
            parent_id: Some(conversation),
        },
        preview: preview.map(str::to_owned),
        group_key: Some(format!("thread:{root}")),
        group_seq: Some(seq),
        once: false,
    })
}
