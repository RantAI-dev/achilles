//! Archive and unarchive a group chat (`POST /v1/conversations/{id}/archive` and `/unarchive`,
//! docs/chat.md "W2-10 additions"). Path and body checks run in the route; this file runs the
//! access, role and state rules, then writes the row, the audit and the event in one transaction.

use achilles_audit::{AuditEvent, Outcome};
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use super::MessageService;
use crate::archive::has_eligible_member;
use crate::caller::Caller;
use crate::error::MessageError;
use crate::lifecycle::ConversationCloseReason;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::role_queries::{fetch_roster_entry, lock_roster};
use crate::roles::GroupRole;
use crate::types::ConversationKind;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationArchivedPayload {
    conversation_id: String,
    archived_at: String,
    archived_by: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationUnarchivedPayload {
    conversation_id: String,
    unarchived_by: String,
}

impl MessageService {
    /// Archives a channel: read-only until it is unarchived. A no-op when it is already archived.
    pub async fn archive_conversation(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        self.set_archived(caller, conversation_id, true).await
    }

    /// Unarchives a channel. Refused while nobody eligible is left on its roster.
    pub async fn unarchive_conversation(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        self.set_archived(caller, conversation_id, false).await
    }

    async fn set_archived(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        archive: bool,
    ) -> Result<(), MessageError> {
        if conversation_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        let is_member = self.is_roster_member(caller, conversation_id).await?;
        let (kind, conv_org_id) = sqlx::query_as::<_, (String, Option<Uuid>)>(
            "SELECT kind, org_id FROM conversations WHERE id = $1",
        )
        .bind(conversation_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(MessageError::NotFound)?;
        let kind = ConversationKind::parse(&kind)
            .ok_or_else(|| MessageError::Internal(format!("unknown kind: {kind}")))?;
        // An org admin reaches a channel of their own org without being on its roster.
        let org_admin = caller.is_org_admin()
            && kind == ConversationKind::Channel
            && conv_org_id == Some(caller.org_id);
        if !is_member && !org_admin {
            return Err(MessageError::NotFound);
        }
        if kind != ConversationKind::Channel {
            return Err(MessageError::Conflict("Only channels can be archived."));
        }

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // The counter row first: every writer of the conversation row takes it before anything else
        // (docs/chat.md, the archive invariant). Then the whole roster, as a role write does.
        let counter_exists = sqlx::query_scalar::<_, i64>(
            "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
        if counter_exists.is_none() {
            return Err(MessageError::NotFound);
        }
        lock_roster(&mut tx, conversation_id).await?;

        let entry = fetch_roster_entry(&mut tx, conversation_id, caller.user_id).await?;
        if entry.is_none() && !org_admin {
            return Err(MessageError::NotFound);
        }
        let allowed = org_admin
            || matches!(
                entry.as_ref().map(|e| e.role),
                Some(GroupRole::Owner | GroupRole::Admin)
            );
        if !allowed {
            return Err(MessageError::PermissionDenied);
        }

        // Read under the counter lock: an org admin's archive that waited behind a dissolve is `404`.
        let (is_archived, is_dissolved) = sqlx::query_as::<_, (bool, bool)>(
            "SELECT archived_at IS NOT NULL, dissolved_at IS NOT NULL FROM conversations WHERE id = $1",
        )
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;
        if is_dissolved {
            return Err(MessageError::NotFound);
        }
        if is_archived == archive {
            // Nothing to change: no row write, no audit, no event.
            tx.commit().await?;
            return Ok(());
        }

        if archive {
            self.write_archive(&mut tx, caller, conversation_id, conv_org_id)
                .await?;
            let audit = caller.audit_context()?;
            self.lifecycle
                .conversation_closed(
                    &mut tx,
                    &audit,
                    conversation_id,
                    ConversationCloseReason::Archived,
                    None,
                )
                .await
                .map_err(|err| MessageError::Internal(err.to_string()))?;
        } else {
            if !has_eligible_member(&mut tx, conversation_id).await? {
                return Err(MessageError::Conflict(
                    "No eligible member is left in this group, so it cannot be unarchived.",
                ));
            }
            self.write_unarchive(&mut tx, caller, conversation_id, conv_org_id)
                .await?;
        }

        tx.commit().await?;
        self.notify.notify_one();
        Ok(())
    }

    /// Whether the caller holds the conversation's member tuple and a roster row. A caller without
    /// either is not a member; a database failure is still an error.
    pub(super) async fn is_roster_member(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<bool, MessageError> {
        match self.require_member(caller, conversation_id).await {
            Ok(()) => {}
            Err(MessageError::NotFound) => return Ok(false),
            Err(err) => return Err(err),
        }
        match self
            .ensure_member_row(&self.pool, conversation_id, caller)
            .await
        {
            Ok(()) => Ok(true),
            Err(MessageError::NotFound) => Ok(false),
            Err(err) => Err(err),
        }
    }

    async fn write_archive(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        caller: &Caller,
        conversation_id: Uuid,
        conv_org_id: Option<Uuid>,
    ) -> Result<(), MessageError> {
        let archived_at = sqlx::query_scalar::<_, String>(
            "UPDATE conversations \
             SET archived_at = clock_timestamp(), archived_by = $2, updated_at = clock_timestamp() \
             WHERE id = $1 \
             RETURNING to_char(archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
        )
        .bind(conversation_id)
        .bind(caller.user_id)
        .fetch_one(&mut **tx)
        .await?;

        achilles_audit::record(
            tx,
            &AuditEvent {
                org_id: Some(caller.org_id),
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
                action: "conversation.archived".to_owned(),
                object_type: Some("conversation".to_owned()),
                object_id: Some(conversation_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "conversationId": conversation_id.hyphenated().to_string(),
                    "reason": "manual",
                }),
            },
        )
        .await?;

        let payload = serde_json::to_value(ConversationArchivedPayload {
            conversation_id: conversation_id.hyphenated().to_string(),
            archived_at,
            archived_by: caller.user_id.hyphenated().to_string(),
        })
        .map_err(|err| MessageError::Internal(format!("serialize archived: {err}")))?;
        insert_outbox_event(
            tx,
            NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: conv_org_id,
                event_type: "conversation.archived",
                conversation_id,
                target: None,
                payload,
                timestamp_from_send_lock: false,
            },
        )
        .await
    }

    async fn write_unarchive(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        caller: &Caller,
        conversation_id: Uuid,
        conv_org_id: Option<Uuid>,
    ) -> Result<(), MessageError> {
        sqlx::query(
            "UPDATE conversations \
             SET archived_at = NULL, archived_by = NULL, updated_at = clock_timestamp() \
             WHERE id = $1",
        )
        .bind(conversation_id)
        .execute(&mut **tx)
        .await?;

        achilles_audit::record(
            tx,
            &AuditEvent {
                org_id: Some(caller.org_id),
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
                action: "conversation.unarchived".to_owned(),
                object_type: Some("conversation".to_owned()),
                object_id: Some(conversation_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "conversationId": conversation_id.hyphenated().to_string(),
                    "reason": "manual",
                }),
            },
        )
        .await?;

        let payload = serde_json::to_value(ConversationUnarchivedPayload {
            conversation_id: conversation_id.hyphenated().to_string(),
            unarchived_by: caller.user_id.hyphenated().to_string(),
        })
        .map_err(|err| MessageError::Internal(format!("serialize unarchived: {err}")))?;
        insert_outbox_event(
            tx,
            NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: conv_org_id,
                event_type: "conversation.unarchived",
                conversation_id,
                target: None,
                payload,
                timestamp_from_send_lock: false,
            },
        )
        .await
    }
}
