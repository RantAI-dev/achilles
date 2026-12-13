//! Org-admin recovery of a group chat (docs/chat.md, "W2-11 additions"): restoring a dissolved channel
//! and assigning an owner to a channel nobody can run. Route checks run in the server; this file runs
//! the role, state and target rules, then writes the row, the audit and the event in one transaction.

use achilles_audit::{AuditEvent, Outcome};
use achilles_perm::{OrgId, PgTupleWriter, Subject, SubjectType, Tuple, TupleSubject};
use serde_json::json;
use uuid::Uuid;

use super::conversations::MembersAddedPayload;
use super::{MessageService, conversation_object_ref, member_relation};
use crate::caller::Caller;
use crate::error::MessageError;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::ownership::insert_owner_transferred_event;
use crate::role_queries::{fetch_roster, lock_member_status, lock_roster, set_role};
use crate::roles::GroupRole;
use crate::types::ConversationKind;

impl MessageService {
    /// Restores a dissolved channel. It comes back archived with an empty roster, so nobody is a member
    /// until an owner is assigned or someone is added. A channel that is not dissolved is a `204` no-op.
    pub async fn restore_conversation(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        require_org_admin(caller)?;
        self.load_admin_channel(caller, conversation_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let counter_exists = sqlx::query_scalar::<_, i64>(
            "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?;
        if counter_exists.is_none() {
            return Err(MessageError::NotFound);
        }
        // The conversation row is read under its own lock, so two restores run one after the other.
        let is_dissolved = sqlx::query_scalar::<_, bool>(
            "SELECT dissolved_at IS NOT NULL FROM conversations WHERE id = $1 FOR UPDATE",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MessageError::NotFound)?;
        if !is_dissolved {
            tx.commit().await?;
            return Ok(());
        }

        sqlx::query(
            "UPDATE conversations \
             SET dissolved_at = NULL, dissolved_by = NULL, updated_at = clock_timestamp() \
             WHERE id = $1",
        )
        .bind(conversation_id)
        .execute(&mut *tx)
        .await?;

        achilles_audit::record(
            &mut tx,
            &AuditEvent {
                org_id: Some(caller.org_id),
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
                action: "conversation.restored".to_owned(),
                object_type: Some("conversation".to_owned()),
                object_id: Some(conversation_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "conversationId": conversation_id.hyphenated().to_string(),
                }),
            },
        )
        .await?;

        tx.commit().await?;
        Ok(())
    }

    /// Makes `target_user_id` the owner of a channel whose owner cannot run it. The target joins the
    /// roster when it is not on it already. The previous owner, if any, becomes a member first. Refused
    /// while the channel has an eligible owner, so the admin cannot take over a working group.
    pub async fn assign_owner(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        target_user_id: Uuid,
    ) -> Result<(), MessageError> {
        require_org_admin(caller)?;
        self.load_admin_channel(caller, conversation_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let last_seq = sqlx::query_scalar::<_, i64>(
            "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE",
        )
        .bind(conversation_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MessageError::NotFound)?;
        // The target's membership row before the roster, as a named promotion does (docs/chat.md).
        lock_member_status(&mut tx, conversation_id, target_user_id).await?;
        lock_roster(&mut tx, conversation_id).await?;

        let is_dissolved = sqlx::query_scalar::<_, bool>(
            "SELECT dissolved_at IS NOT NULL FROM conversations WHERE id = $1",
        )
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;
        if is_dissolved {
            return Err(MessageError::Conflict(
                "This group is dissolved. Restore it before assigning an owner.",
            ));
        }

        // The target must belong to the channel's org, and be a non-guest, active member to take the role.
        let (target_org_role, target_deactivated, target_status) =
            sqlx::query_as::<_, (String, bool, String)>(
                "SELECT om.role, om.deactivated_at IS NOT NULL, u.status \
                 FROM org_members om \
                 JOIN users u ON u.id = om.user_id \
                 WHERE om.org_id = $1 AND om.user_id = $2",
            )
            .bind(caller.org_id)
            .bind(target_user_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(MessageError::NotFound)?;

        let roster = fetch_roster(&mut tx, conversation_id, None).await?;
        let target_on_roster = roster.iter().find(|e| e.user_id == target_user_id);
        if target_on_roster.is_some_and(|e| e.role == GroupRole::Owner) {
            tx.commit().await?;
            return Ok(());
        }
        if roster
            .iter()
            .any(|e| e.role == GroupRole::Owner && e.is_eligible())
        {
            return Err(MessageError::Conflict(
                "This group already has an owner who can run it.",
            ));
        }
        // A roster row in a guest org (a user in both orgs who joined from there) never holds a role.
        let external_row = target_on_roster.is_some_and(|e| !e.is_internal);
        if target_org_role == "guest"
            || target_deactivated
            || target_status != "active"
            || external_row
        {
            return Err(MessageError::Conflict(
                "Only an active internal member can be assigned owner.",
            ));
        }

        let previous_owner = roster
            .iter()
            .find(|e| e.role == GroupRole::Owner)
            .map(|e| e.user_id);
        if let Some(previous) = previous_owner {
            // Demote before promote: the unique owner index allows one owner at a time.
            set_role(&mut tx, conversation_id, previous, GroupRole::Member).await?;
        }

        let added_to_roster = target_on_roster.is_none();
        if added_to_roster {
            sqlx::query(
                "INSERT INTO conversation_members \
                 (id, conversation_id, org_id, user_id, role, last_read_seq) \
                 VALUES ($1, $2, $3, $4, $5, $6)",
            )
            .bind(Uuid::now_v7())
            .bind(conversation_id)
            .bind(caller.org_id)
            .bind(target_user_id)
            .bind(GroupRole::Owner.as_str())
            .bind(last_seq)
            .execute(&mut *tx)
            .await?;

            let conv_ref = conversation_object_ref(conversation_id)?;
            let tuple = Tuple {
                object: conv_ref,
                relation: member_relation()?,
                subject: TupleSubject::Subject(Subject::new(SubjectType::User, target_user_id)?),
            };
            PgTupleWriter::write(
                &mut tx,
                OrgId::new(caller.org_id).map_err(MessageError::from)?,
                &caller.audit_context()?,
                &[tuple],
            )
            .await?;

            let members_added = serde_json::to_value(MembersAddedPayload {
                conversation_id: conversation_id.hyphenated().to_string(),
                user_ids: vec![target_user_id.hyphenated().to_string()],
            })
            .map_err(|err| MessageError::Internal(format!("serialize members_added: {err}")))?;
            insert_outbox_event(
                &mut tx,
                NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: Some(caller.org_id),
                    event_type: "conversation.members_added",
                    conversation_id,
                    target: None,
                    payload: members_added,
                    timestamp_from_send_lock: false,
                },
            )
            .await?;
        } else {
            set_role(&mut tx, conversation_id, target_user_id, GroupRole::Owner).await?;
        }

        achilles_audit::record(
            &mut tx,
            &AuditEvent {
                org_id: Some(caller.org_id),
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
                action: "conversation.owner_assigned".to_owned(),
                object_type: Some("conversation".to_owned()),
                object_id: Some(conversation_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "conversationId": conversation_id.hyphenated().to_string(),
                    "fromUserId": previous_owner.map(|id| id.hyphenated().to_string()),
                    "toUserId": target_user_id.hyphenated().to_string(),
                    "addedToRoster": added_to_roster,
                }),
            },
        )
        .await?;

        insert_owner_transferred_event(
            &mut tx,
            conversation_id,
            Some(caller.org_id),
            previous_owner,
            target_user_id,
            "assigned",
        )
        .await?;

        tx.commit().await?;
        self.notify.notify_one();
        Ok(())
    }

    /// A channel of the caller's own org, or `NotFound`. Used by the admin routes before any lock: a
    /// DM, another org's channel and an unknown id all look the same to the admin.
    async fn load_admin_channel(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
    ) -> Result<(), MessageError> {
        if conversation_id.is_nil() {
            return Err(MessageError::NotFound);
        }
        let (raw_kind, conv_org_id) = sqlx::query_as::<_, (String, Option<Uuid>)>(
            "SELECT kind, org_id FROM conversations WHERE id = $1",
        )
        .bind(conversation_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(MessageError::NotFound)?;
        let kind = ConversationKind::parse(&raw_kind)
            .ok_or_else(|| MessageError::Internal(format!("unknown kind: {raw_kind}")))?;
        if kind != ConversationKind::Channel || conv_org_id != Some(caller.org_id) {
            return Err(MessageError::NotFound);
        }
        Ok(())
    }
}

/// The admin routes are for org owners and admins only. Checked after the route's body parse, as
/// `/v1/admin/users` does.
fn require_org_admin(caller: &Caller) -> Result<(), MessageError> {
    if caller.is_org_admin() {
        Ok(())
    } else {
        Err(MessageError::PermissionDenied)
    }
}
