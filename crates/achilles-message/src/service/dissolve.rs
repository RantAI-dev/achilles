//! Dissolving a group chat (`POST /v1/conversations/{id}/dissolve`, docs/chat.md "W2-11 additions").
//! The route checks the path and the body; this file runs the access and role rules, then removes every
//! roster row and its tuples, marks the channel dissolved and archived, and writes the audit and one
//! targeted `conversation.left` per removed row, all in one transaction.

use achilles_audit::{AuditEvent, Outcome};
use achilles_perm::{OrgId, PgTupleWriter, Subject, SubjectType, Tuple, TupleSubject};
use serde_json::json;
use uuid::Uuid;

use super::leave::ConversationLeftPayload;
use super::{MessageService, conversation_object_ref, member_relation};
use crate::caller::Caller;
use crate::error::MessageError;
use crate::lifecycle::ConversationCloseReason;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::role_queries::{fetch_roster_entry, lock_roster};
use crate::roles::GroupRole;
use crate::types::ConversationKind;

impl MessageService {
    /// Dissolves a channel: its roster is removed, its former members lose access at commit and are
    /// told with `conversation.left` (reason `dissolved`), and it is refused to everyone until an org
    /// admin restores it. The owner and an org admin of the channel's org may dissolve it.
    pub async fn dissolve_conversation(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        if conversation_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        let is_member = self.is_roster_member(caller, conversation_id).await?;
        let (raw_kind, conv_org_id) = sqlx::query_as::<_, (String, Option<Uuid>)>(
            "SELECT kind, org_id FROM conversations WHERE id = $1",
        )
        .bind(conversation_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(MessageError::NotFound)?;
        let kind = ConversationKind::parse(&raw_kind)
            .ok_or_else(|| MessageError::Internal(format!("unknown kind: {raw_kind}")))?;
        // An org admin reaches a channel of their own org without being on its roster. A DM is never
        // visible to an org admin who is not in it.
        let org_admin = caller.is_org_admin()
            && kind == ConversationKind::Channel
            && conv_org_id == Some(caller.org_id);
        if !is_member && !org_admin {
            return Err(MessageError::NotFound);
        }
        if kind != ConversationKind::Channel {
            return Err(MessageError::Conflict("Only channels can be dissolved."));
        }

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // The counter row first, as every writer of the conversation row does (docs/chat.md, the archive
        // invariant). Then the whole roster, so a send, add or role write on this channel finishes first.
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

        // Read under the locks: a dissolve that waited behind another one answers `404`.
        let (was_archived, is_dissolved) = sqlx::query_as::<_, (bool, bool)>(
            "SELECT archived_at IS NOT NULL, dissolved_at IS NOT NULL FROM conversations WHERE id = $1",
        )
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;
        if is_dissolved {
            return Err(MessageError::NotFound);
        }
        let entry = fetch_roster_entry(&mut tx, conversation_id, caller.user_id).await?;
        if entry.is_none() && !org_admin {
            return Err(MessageError::NotFound);
        }
        let is_owner = entry.as_ref().map(|e| e.role) == Some(GroupRole::Owner);
        if !(org_admin || is_owner) {
            return Err(MessageError::PermissionDenied);
        }

        // Roster rows go before the conversation row (decision 4 of docs/chat.md's W2-11 plan): a row
        // that an add committed after `lock_roster`'s snapshot is removed here too.
        let removed = sqlx::query_as::<_, (Uuid, Uuid)>(
            "DELETE FROM conversation_members WHERE conversation_id = $1 RETURNING org_id, user_id",
        )
        .bind(conversation_id)
        .fetch_all(&mut *tx)
        .await?;

        // An active channel is archived by the same person; an archive that already exists is kept.
        sqlx::query(
            "UPDATE conversations \
             SET dissolved_at = clock_timestamp(), dissolved_by = $2, \
                 archived_at = COALESCE(archived_at, clock_timestamp()), \
                 archived_by = CASE WHEN archived_at IS NULL THEN $2 ELSE archived_by END, \
                 updated_at = clock_timestamp() \
             WHERE id = $1",
        )
        .bind(conversation_id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;

        // The member and guest tuples of every removed row, in the org of its own roster row.
        let conv_ref = conversation_object_ref(conversation_id)?;
        let member_rel = member_relation()?;
        for (row_org_id, user_id) in &removed {
            let tuples = [
                Tuple {
                    object: conv_ref.clone(),
                    relation: member_rel.clone(),
                    subject: TupleSubject::Subject(Subject::new(SubjectType::User, *user_id)?),
                },
                Tuple {
                    object: conv_ref.clone(),
                    relation: member_rel.clone(),
                    subject: TupleSubject::Subject(Subject::new(SubjectType::Guest, *user_id)?),
                },
            ];
            PgTupleWriter::delete(
                &mut tx,
                OrgId::new(*row_org_id).map_err(MessageError::from)?,
                &caller.audit_context()?,
                &tuples,
            )
            .await?;
        }

        let user_ids: Vec<String> = removed
            .iter()
            .map(|(_, user_id)| user_id.hyphenated().to_string())
            .collect();
        achilles_audit::record(
            &mut tx,
            &AuditEvent {
                org_id: Some(caller.org_id),
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
                action: "conversation.dissolved".to_owned(),
                object_type: Some("conversation".to_owned()),
                object_id: Some(conversation_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "conversationId": conversation_id.hyphenated().to_string(),
                    "reason": "manual",
                    "memberCount": removed.len(),
                    "userIds": user_ids,
                    "wasArchived": was_archived,
                }),
            },
        )
        .await?;

        // One targeted `conversation.left` per removed row. Nobody else hears about it: the client drops
        // the room on this event alone.
        for (row_org_id, user_id) in &removed {
            let payload = serde_json::to_value(ConversationLeftPayload {
                conversation_id: conversation_id.hyphenated().to_string(),
                reason: "dissolved",
            })
            .map_err(|err| MessageError::Internal(format!("serialize conversation.left: {err}")))?;
            insert_outbox_event(
                &mut tx,
                NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: conv_org_id,
                    event_type: "conversation.left",
                    conversation_id,
                    target: Some((*row_org_id, *user_id)),
                    payload,
                    timestamp_from_send_lock: false,
                },
            )
            .await?;
        }

        let audit = caller.audit_context()?;
        self.lifecycle
            .conversation_closed(
                &mut tx,
                &audit,
                conversation_id,
                ConversationCloseReason::Dissolved,
                None,
            )
            .await
            .map_err(|err| MessageError::Internal(err.to_string()))?;

        tx.commit().await?;
        self.notify.notify_one();
        Ok(())
    }
}
