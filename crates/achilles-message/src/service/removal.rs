//! Removing another member from a channel (`DELETE /v1/conversations/{id}/members/{userId}`),
//! internal or external (docs/chat.md "W2-9 additions" and "W2-1 additions (PR3b)").

use achilles_audit::{AuditEvent, Outcome};
use achilles_auth::OrgRole;
use achilles_perm::{OrgId, PgTupleWriter, Subject, SubjectType, Tuple, TupleSubject};
use serde_json::json;
use uuid::Uuid;

use super::leave::record_departure_events;
use super::roles::caller_roster_entry;
use super::system_messages::{SystemMessage, insert_system_message};
use super::{MessageService, conversation_object_ref, member_relation};
use crate::caller::Caller;
use crate::error::MessageError;
use crate::role_queries::{fetch_roster_entry, lock_roster};
use crate::roles::may_remove;
use crate::types::SystemMessageType;

impl MessageService {
    /// Removes `target_user_id` from a channel. The owner removes anyone else; an admin removes
    /// members only. In an external group, an owner or admin of a guest org, acting from a session
    /// in that org, also removes the members who joined in it, and the removal writes a
    /// `member_removed` system message. The removed user loses access at commit and receives
    /// `conversation.left`.
    pub async fn remove_member(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<(), MessageError> {
        let conv_org_id = self.require_channel(caller, conversation_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // Every path that removes a roster row takes the counter row first (docs/chat.md, "Rules for
        // targeted rows"), so a send or buzz never targets someone removed before it committed.
        sqlx::query("SELECT 1 FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE")
            .bind(conversation_id)
            .execute(&mut *tx)
            .await?;
        lock_roster(&mut tx, conversation_id).await?;
        let caller_entry = caller_roster_entry(&mut tx, caller, conversation_id).await?;
        let is_external =
            sqlx::query_scalar::<_, bool>("SELECT is_external FROM conversations WHERE id = $1")
                .bind(conversation_id)
                .fetch_one(&mut *tx)
                .await?;
        // Guest-org members can never hold a group role, so without this their own org could not
        // take them out of a group another org hosts. A role held in another org never counts.
        let guest_org_admin = is_external
            && conv_org_id != Some(caller.org_id)
            && caller_entry.org_id == caller.org_id
            && matches!(caller.role, OrgRole::Owner | OrgRole::Admin);
        if !caller_entry.role.can_remove_members() && !guest_org_admin {
            return Err(MessageError::PermissionDenied);
        }
        let target = fetch_roster_entry(&mut tx, conversation_id, target_user_id)
            .await?
            .ok_or(MessageError::NotFound)?;
        if target.user_id == caller.user_id {
            return Err(MessageError::Conflict("Use leave to remove yourself."));
        }
        let removes_own_org_member = guest_org_admin && target.org_id == caller.org_id;
        if !may_remove(caller_entry.role, target.role) && !removes_own_org_member {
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

        if is_external {
            insert_system_message(
                &mut tx,
                SystemMessage {
                    conversation_id,
                    conv_org_id,
                    kind: SystemMessageType::MemberRemoved,
                    actor_org_id: caller.org_id,
                    actor_id: caller.user_id,
                    user_ids: &[target.user_id],
                },
            )
            .await?;
        }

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

        let audit = caller.audit_context()?;
        self.lifecycle
            .member_left(
                &mut tx,
                &audit,
                conversation_id,
                target.org_id,
                target.user_id,
            )
            .await
            .map_err(|err| MessageError::Internal(err.to_string()))?;

        tx.commit().await?;
        self.notify.notify_one();
        Ok(())
    }
}
