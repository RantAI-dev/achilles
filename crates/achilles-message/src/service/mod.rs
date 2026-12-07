//! Chat domain service split across conversation/roster operations and messaging/read state.

mod admin_chats;
mod admin_list;
mod archive;
mod buzz;
pub(crate) mod cards;
mod conversations;
mod dissolve;
mod dm;
mod ext_group;
mod history_setting;
mod leave;
mod mentions;
mod messages;
mod pins;
mod quote_reply;
mod reactions;
mod read;
mod removal;
mod roles;
pub(crate) mod system_messages;
mod threads;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::calls::{ActiveCallReader, NoopActiveCallReader};
use achilles_core::error::FieldError;
use achilles_perm::{ObjectRef, ObjectType, PermissionService, Relation};
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::caller::Caller;
use crate::cards::CardRegistry;
use crate::error::MessageError;
use crate::lifecycle::{ConversationLifecycleHook, NoopConversationLifecycleHook};
use crate::queries::{active_org_members_map, is_ext_dm_send_allowed};
use crate::types::{Conversation, ConversationKind};
use crate::validation::field_error;

pub use conversations::PreparedChannel;
pub use dm::{PreparedDm, PreparedExtDm};
pub use messages::PreparedSend;

/// Core chat domain service.
#[derive(Clone)]
pub struct MessageService {
    pub(super) pool: PgPool,
    pub(super) perm: Arc<dyn PermissionService>,
    pub(super) notify: Arc<Notify>,
    pub(super) cards: Arc<CardRegistry>,
    /// Told about leaves, removals and closes inside their transaction (W3-7 calls).
    pub(super) lifecycle: Arc<dyn ConversationLifecycleHook>,
    /// Fills `Conversation.active_call` (W3-7 calls).
    pub(super) active_calls: Arc<dyn ActiveCallReader>,
}

impl std::fmt::Debug for MessageService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MessageService").finish_non_exhaustive()
    }
}

impl MessageService {
    /// Creates a new [`MessageService`] sharing `pool`, `perm`, and `notify` with the outbox
    /// dispatcher. Card handlers default to [`CardRegistry::with_builtins`].
    #[must_use]
    pub fn new(pool: PgPool, perm: Arc<dyn PermissionService>, notify: Arc<Notify>) -> Self {
        Self {
            pool,
            perm,
            notify,
            cards: Arc::new(CardRegistry::with_builtins()),
            lifecycle: Arc::new(NoopConversationLifecycleHook),
            active_calls: Arc::new(NoopActiveCallReader),
        }
    }

    /// Replaces the no-op lifecycle hook, for servers with calls.
    #[must_use]
    pub fn with_lifecycle_hook(mut self, hook: Arc<dyn ConversationLifecycleHook>) -> Self {
        self.lifecycle = hook;
        self
    }

    /// Replaces the no-op active-call reader, for servers with calls.
    #[must_use]
    pub fn with_active_call_reader(mut self, reader: Arc<dyn ActiveCallReader>) -> Self {
        self.active_calls = reader;
        self
    }

    /// Replaces the card registry, for servers that register extra card types.
    #[must_use]
    pub fn with_card_registry(mut self, cards: Arc<CardRegistry>) -> Self {
        self.cards = cards;
        self
    }

    /// Fills `Conversation.active_call` from `self.active_calls` for a slice of conversations.
    /// Must only be called after `tx.commit()` or on a read with no open transaction, because the
    /// reader acquires its own pool connection.
    pub(super) async fn attach_active_calls(
        &self,
        caller: &Caller,
        conversations: &mut [Conversation],
    ) -> Result<(), MessageError> {
        if conversations.is_empty() {
            return Ok(());
        }
        let ids: Vec<Uuid> = conversations.iter().map(|c| c.id).collect();
        let mut active = self
            .active_calls
            .active_calls(caller.org_id, caller.user_id, &ids)
            .await
            .map_err(|err| MessageError::Internal(err.to_string()))?;
        for conv in conversations {
            conv.active_call = active.remove(&conv.id);
        }
        Ok(())
    }

    pub(super) async fn attach_active_call(
        &self,
        caller: &Caller,
        mut conversation: Conversation,
    ) -> Result<Conversation, MessageError> {
        self.attach_active_calls(caller, std::slice::from_mut(&mut conversation))
            .await?;
        Ok(conversation)
    }

    /// After a committed write: a reader failure must not turn the saved write into a
    /// 500. Warns with the conversation id and leaves `active_call: None`.
    pub(super) async fn attach_active_call_after_write(
        &self,
        caller: &Caller,
        mut conversation: Conversation,
    ) -> Conversation {
        if let Err(err) = self
            .attach_active_calls(caller, std::slice::from_mut(&mut conversation))
            .await
        {
            tracing::warn!(
                conversation_id = %conversation.id,
                error = %err,
                "active call read failed after write; returning without active_call"
            );
            conversation.active_call = None;
        }
        conversation
    }

    /// Verifies caller access, non-guest role, and channel kind before body validation on
    /// `POST /v1/conversations/{id}/members`.
    pub async fn check_add_members_access(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        if conversation_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        if caller.is_guest() {
            return Err(MessageError::PermissionDenied);
        }
        self.require_member(caller, conversation_id).await?;
        let (kind, _) = self
            .load_conversation_meta(&self.pool, caller, conversation_id)
            .await?;
        if kind != ConversationKind::Channel {
            return Err(MessageError::Conflict(
                "Members can only be added to channels.",
            ));
        }
        Ok(())
    }

    /// Verifies caller membership before path `{messageId}` or body validation on
    /// `/v1/conversations/{id}/messages/{messageId}*`.
    pub async fn check_conversation_member(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await
    }

    /// Verifies caller access and ext_dm contact status before body validation on
    /// `POST /v1/conversations/{id}/messages`.
    pub async fn check_send_access(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        self.require_member(caller, conversation_id).await?;
        let (kind, _) = self
            .load_conversation_meta(&self.pool, caller, conversation_id)
            .await?;
        if kind == ConversationKind::ExtDm {
            let mut conn = self.pool.acquire().await?;
            if !is_ext_dm_send_allowed(&mut conn, conversation_id, caller.org_id, caller.user_id)
                .await?
            {
                return Err(MessageError::PermissionDenied);
            }
        }
        Ok(())
    }

    /// Verifies caller membership before body validation on `PUT /v1/conversations/{id}/read`.
    pub async fn check_read_access(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        self.require_member(caller, conversation_id).await?;
        self.ensure_member_row(&self.pool, conversation_id, caller)
            .await
    }

    pub(super) async fn require_member(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        if conversation_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        let conv_ref = conversation_object_ref(conversation_id)?;
        let member_rel = member_relation()?;
        let allowed = self
            .perm
            .check(caller.org()?, &caller.subject()?, &member_rel, &conv_ref)
            .await?;
        if allowed {
            Ok(())
        } else {
            Err(MessageError::NotFound)
        }
    }

    pub(super) async fn ensure_member_row<'e, E>(
        &self,
        executor: E,
        conversation_id: Uuid,
        caller: &Caller,
    ) -> Result<(), MessageError>
    where
        E: sqlx::Executor<'e, Database = sqlx::Postgres>,
    {
        let exists = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS ( \
                 SELECT 1 FROM conversation_members \
                 WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
             )",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_one(executor)
        .await?;
        if exists {
            Ok(())
        } else {
            Err(MessageError::NotFound)
        }
    }

    pub(super) async fn load_conversation_meta<'e, E>(
        &self,
        executor: E,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(ConversationKind, Option<Uuid>), MessageError>
    where
        E: sqlx::Executor<'e, Database = sqlx::Postgres>,
    {
        let row = sqlx::query_as::<_, (String, Option<Uuid>)>(
            "SELECT c.kind, c.org_id \
             FROM conversations c \
             JOIN conversation_members cm ON cm.conversation_id = c.id \
             WHERE c.id = $1 AND cm.org_id = $2 AND cm.user_id = $3",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(executor)
        .await?
        .ok_or(MessageError::NotFound)?;

        let kind = ConversationKind::parse(&row.0)
            .ok_or_else(|| MessageError::Internal(format!("unknown kind: {}", row.0)))?;
        Ok((kind, row.1))
    }

    /// Parses `raw_ids`, verifies each belongs to an active member of `caller.org_id`, and returns
    /// `(uid, role)` pairs (deduplicated) or appends per-index errors to `errors`.
    pub(super) async fn resolve_active_org_member_ids(
        &self,
        caller: &Caller,
        raw_ids: &[String],
        field_prefix: &str,
        ignore_caller: bool,
        errors: &mut Vec<FieldError>,
    ) -> Result<Vec<(Uuid, OrgRole)>, MessageError> {
        let mut parsed = Vec::with_capacity(raw_ids.len());
        let mut candidate_uuids = Vec::new();
        for (idx, raw) in raw_ids.iter().enumerate() {
            match Uuid::parse_str(raw) {
                Ok(id) if !id.is_nil() => {
                    parsed.push((idx, Some(id)));
                    if !(ignore_caller && id == caller.user_id) {
                        candidate_uuids.push(id);
                    }
                }
                _ => parsed.push((idx, None)),
            }
        }

        let active_map: HashMap<Uuid, OrgRole> =
            active_org_members_map(&self.pool, caller.org_id, &candidate_uuids).await?;
        let mut seen = HashSet::with_capacity(candidate_uuids.len());
        let mut out = Vec::with_capacity(candidate_uuids.len());

        for (idx, maybe_id) in parsed {
            match maybe_id {
                Some(id) if ignore_caller && id == caller.user_id => {}
                Some(id) => match active_map.get(&id) {
                    Some(&role) => {
                        if seen.insert(id) {
                            out.push((id, role));
                        }
                    }
                    None => errors.push(field_error(
                        &format!("{field_prefix}/{idx}"),
                        "invalid",
                        "User must be an active member of this organization.",
                    )),
                },
                None => errors.push(field_error(
                    &format!("{field_prefix}/{idx}"),
                    "invalid",
                    "User must be a valid userId.",
                )),
            }
        }

        Ok(out)
    }
}

pub(super) fn conversation_object_type() -> Result<ObjectType, MessageError> {
    ObjectType::new("conversation").map_err(MessageError::from)
}

pub(super) fn member_relation() -> Result<Relation, MessageError> {
    Relation::new("member").map_err(MessageError::from)
}

pub(super) fn conversation_object_ref(id: Uuid) -> Result<ObjectRef, MessageError> {
    Ok(ObjectRef::new(conversation_object_type()?, id)?)
}
