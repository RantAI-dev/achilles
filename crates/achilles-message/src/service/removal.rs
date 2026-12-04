//! Removing another member from a channel (`DELETE /v1/conversations/{id}/members/{userId}`).

use achilles_audit::{AuditEvent, Outcome};
use achilles_perm::{OrgId, PgTupleWriter, Subject, SubjectType, Tuple, TupleSubject};
use serde_json::json;
use uuid::Uuid;

use super::leave::record_departure_events;
use super::roles::caller_roster_entry;
use super::{MessageService, conversation_object_ref, member_relation};
use crate::caller::Caller;
use crate::error::MessageError;
use crate::role_queries::{fetch_roster_entry, lock_roster};
use crate::roles::may_remove;

impl MessageService {
    /// Removes `target_user_id` from a channel. The owner removes anyone else; an admin removes
    /// members only. The removed user loses access at commit and receives `conversation.left`.
    pub async fn remove_member(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<(), MessageError> {
        let conv_org_id = self.require_channel(caller, conversation_id).await?;

        let mut tx = self.pool.begin().await?;
        // Every path that removes a roster row takes the counter row first (docs/chat.md, "Rules for
        // targeted rows"), so a send or buzz never targets someone removed before it committed.
        sqlx::query("SELECT 1 FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE")
            .bind(conversation_id)
            .execute(&mut *tx)
            .await?;
        lock_roster(&mut tx, conversation_id).await?;
        let caller_entry = caller_roster_entry(&mut tx, caller, conversation_id).await?;
        if !caller_entry.role.can_remove_members() {
            return Err(MessageError::PermissionDenied);
        }
        let target = fetch_roster_entry(&mut tx, conversation_id, target_user_id)
            .await?
            .ok_or(MessageError::NotFound)?;
        if target.user_id == caller.user_id {
            return Err(MessageError::Conflict("Use leave to remove yourself."));
        }
        if !may_remove(caller_entry.role, target.role) {
            return Err(MessageError::PermissionDenied);
        }

        sqlx::query(
            "DELETE FROM conversation_members \
             WHERE conversation_id = $1 AND user_id = $2",
        )
        .bind(conversation_id)
        .bind(target.user_id)
        .execute(&mut *tx)
        .await?;

        // The removed user's direct tuples go in the org of its own roster row.
        let conv_ref = conversation_object_ref(conversation_id)?;
        let member_rel = member_relation()?;
        let tuples = [
            Tuple {
                object: conv_ref.clone(),
                relation: member_rel.clone(),
                subject: TupleSubject::Subject(Subject::new(SubjectType::User, target.user_id)?),
            },
            Tuple {
                object: conv_ref,
                relation: member_rel,
                subject: TupleSubject::Subject(Subject::new(SubjectType::Guest, target.user_id)?),
            },
        ];
        PgTupleWriter::delete(
            &mut tx,
            OrgId::new(target.org_id).map_err(MessageError::from)?,
            &caller.audit_context()?,
            &tuples,
        )
        .await?;

        achilles_audit::record(
            &mut tx,
            &AuditEvent {
                org_id: Some(caller.org_id),
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
                action: "conversation.member_removed".to_owned(),
                object_type: Some("conversation".to_owned()),
                object_id: Some(conversation_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "conversationId": conversation_id.hyphenated().to_string(),
                    "userId": target.user_id.hyphenated().to_string(),
                    "removedBy": caller.user_id.hyphenated().to_string(),
                }),
            },
        )
        .await?;

        record_departure_events(
            &mut tx,
            conversation_id,
            conv_org_id,
            (target.org_id, target.user_id),
            "removed",
        )
        .await?;

        tx.commit().await?;
        self.notify.notify_one();
        Ok(())
    }
}
