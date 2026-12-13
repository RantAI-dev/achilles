//! External groups (docs/chat.md, "W2-1 additions (PR3b)"): member resolution for routes 2 and 7,
//! and the member add that writes roster rows in each member's own org.

use std::collections::{BTreeMap, HashSet};

use achilles_auth::OrgRole;
use achilles_core::error::FieldError;
use achilles_perm::{OrgId, PgTupleWriter, Tuple, TupleSubject};
use uuid::Uuid;

use super::conversations::MembersAddedPayload;
use super::system_messages::{SystemMessage, insert_system_message, lock_channel_counter};
use super::{MessageService, conversation_object_ref, member_relation};
use crate::archive::ensure_writable;
use crate::caller::{Caller, subject_for};
use crate::error::MessageError;
use crate::history_visibility::join_cut;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::queries::{active_org_members_map, fetch_conversation, find_accepted_ext_contact_orgs};
use crate::types::{Conversation, SystemMessageType};
use crate::validation::field_error;

/// What resolution answers for a user it cannot place (routes 2 and 7).
pub(super) const CONTACT_RESOLUTION_MESSAGE: &str =
    "User must be an active member of your organization or an accepted external contact.";

/// Route 7's third-org rule: a contact of a caller outside the host org may join only through an
/// org that already has a roster row in the group. `None` when no gate applies (route 2, or a
/// caller whose roster row is in the host org).
pub(super) fn gate_conversation(caller: &Caller, scope: GroupScope) -> Option<Uuid> {
    match scope {
        GroupScope::New => None,
        GroupScope::Existing {
            conversation_id,
            host_org_id,
        } => (caller.org_id != host_org_id).then_some(conversation_id),
    }
}

/// The JSON pointer a failed resolution reports for `user_id`: the first input position it
/// appeared at, so an in-transaction refusal points where the pre-transaction one would.
pub(super) fn resolution_field(field_prefix: &str, raw_ids: &[String], user_id: Uuid) -> String {
    let idx = raw_ids
        .iter()
        .position(|raw| Uuid::parse_str(raw).is_ok_and(|id| id == user_id))
        .unwrap_or_default();
    format!("{field_prefix}/{idx}")
}

/// A user who joins a channel, with the org that holds the user's roster row and tuples.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct RosterMember {
    pub user_id: Uuid,
    pub org_id: Uuid,
    pub role: OrgRole,
}

/// Which group the members join. A group being created has no roster yet, so an accepted contact
/// may always join. An existing group admits a contact only through its host org, or when the
/// contact's org already has a roster row in the group.
#[derive(Clone, Copy, Debug)]
pub(super) enum GroupScope {
    New,
    Existing {
        conversation_id: Uuid,
        host_org_id: Uuid,
    },
}

impl MessageService {
    /// The host org of `conversation_id` when it is an external group, otherwise `None`.
    pub(super) async fn external_host_org(
        &self,
        conversation_id: Uuid,
    ) -> Result<Option<Uuid>, MessageError> {
        let host = sqlx::query_scalar::<_, Uuid>(
            "SELECT org_id FROM conversations \
             WHERE id = $1 AND is_external AND org_id IS NOT NULL",
        )
        .bind(conversation_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(host)
    }

    /// Resolves `raw_ids` for an external group (routes 2 and 7). Each id is an active non-guest
    /// member of the caller's org, or else the caller's accepted contact in the contact's org (see
    /// [`GroupScope`]). Anything else is a per-index error on `field_prefix`.
    pub(super) async fn resolve_external_members(
        &self,
        caller: &Caller,
        scope: GroupScope,
        raw_ids: &[String],
        field_prefix: &str,
        ignore_caller: bool,
        errors: &mut Vec<FieldError>,
    ) -> Result<Vec<RosterMember>, MessageError> {
        let mut out = Vec::with_capacity(raw_ids.len());
        let mut seen = HashSet::with_capacity(raw_ids.len());
        for (idx, raw) in raw_ids.iter().enumerate() {
            let field = format!("{field_prefix}/{idx}");
            let user_id = match Uuid::parse_str(raw) {
                Ok(id) if !id.is_nil() => id,
                _ => {
                    errors.push(field_error(
                        &field,
                        "invalid",
                        "User must be a valid userId.",
                    ));
                    continue;
                }
            };
            if ignore_caller && user_id == caller.user_id {
                continue;
            }

            let own_org = active_org_members_map(&self.pool, caller.org_id, &[user_id]).await?;
            let resolved = match own_org.get(&user_id) {
                Some(&role) if role != OrgRole::Guest => Some((caller.org_id, role)),
                _ => self.accepted_contact_member(caller, scope, user_id).await?,
            };

            match resolved {
                Some((org_id, role)) => {
                    if seen.insert(user_id) {
                        out.push(RosterMember {
                            user_id,
                            org_id,
                            role,
                        });
                    }
                }
                None => errors.push(field_error(&field, "invalid", CONTACT_RESOLUTION_MESSAGE)),
            }
        }
        Ok(out)
    }

    /// The caller's accepted contact, when it may join `scope`: an active non-guest member of its own
    /// org, returned with that org.
    async fn accepted_contact_member(
        &self,
        caller: &Caller,
        scope: GroupScope,
        user_id: Uuid,
    ) -> Result<Option<(Uuid, OrgRole)>, MessageError> {
        let Some(contact_org) = accepted_contact_org(&self.pool, caller, scope, user_id).await?
        else {
            return Ok(None);
        };

        let role = active_org_members_map(&self.pool, contact_org, &[user_id])
            .await?
            .get(&user_id)
            .copied();
        Ok(role.map(|role| (contact_org, role)))
    }

    /// Adds members to an external group (route 7): roster rows in each member's org, their tuples,
    /// and one `members_added` system message naming only the users actually inserted.
    pub(super) async fn add_external_members(
        &self,
        caller: &Caller,
        conversation_id: Uuid,
        host_org_id: Uuid,
        raw_user_ids: &[String],
    ) -> Result<Conversation, MessageError> {
        let mut errors = Vec::new();
        let scope = GroupScope::Existing {
            conversation_id,
            host_org_id,
        };
        let mut resolved = self
            .resolve_external_members(caller, scope, raw_user_ids, "/userIds", false, &mut errors)
            .await?;
        if !errors.is_empty() {
            return Err(MessageError::Invalid(errors));
        }
        resolved.sort_unstable_by_key(|member| member.user_id);

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        lock_channel_counter(&mut tx, conversation_id).await?;
        // The caller's membership ran before the transaction; re-read the roster row under the
        // counter lock, so an add by a caller removed in the meantime ends 404 instead of writing
        // rows into a group they no longer belong to.
        let caller_row = sqlx::query_scalar::<_, i32>(
            "SELECT 1 FROM conversation_members \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 \
             FOR SHARE",
        )
        .bind(conversation_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?;
        if caller_row.is_none() {
            return Err(MessageError::NotFound);
        }
        // An archived (W2-10) or dissolved (W2-11) group refuses new members, after the 400s and
        // the 404 above.
        ensure_writable(&mut tx, conversation_id).await?;
        // The cut is read before the members_added message is written: the newcomer sees that
        // message and nothing before it (docs/chat.md, W2-13).
        let cut = join_cut(&mut tx, conversation_id).await?;
        // Resolution ran before the transaction; re-read each membership under it, as the
        // internal path does, so a user deactivated or made a guest in between is refused. A
        // member resolved through the contact path re-runs the whole contact resolution under the
        // lock too: the pair, and with it the third-org gate, may have changed since.
        for member in &mut resolved {
            let roles = active_org_members_map(&mut *tx, member.org_id, &[member.user_id]).await?;
            match roles.get(&member.user_id) {
                Some(&role) if role != OrgRole::Guest => member.role = role,
                _ => {
                    return Err(MessageError::field(
                        "/userIds",
                        "invalid",
                        "Every user must be an active member of their organization.",
                    ));
                }
            }
            if member.org_id != caller.org_id {
                let contact_org =
                    accepted_contact_org(&mut *tx, caller, scope, member.user_id).await?;
                if contact_org != Some(member.org_id) {
                    return Err(MessageError::field(
                        &resolution_field("/userIds", raw_user_ids, member.user_id),
                        "invalid",
                        CONTACT_RESOLUTION_MESSAGE,
                    ));
                }
            }
        }

        let conv_ref = conversation_object_ref(conversation_id)?;
        let member_rel = member_relation()?;
        let mut added = Vec::with_capacity(resolved.len());
        let mut tuples_by_org: BTreeMap<Uuid, Vec<Tuple>> = BTreeMap::new();
        for member in resolved {
            let inserted = sqlx::query_scalar::<_, Uuid>(
                "INSERT INTO conversation_members \
                 (id, conversation_id, org_id, user_id, last_read_seq, hidden_through_seq, role) \
                 VALUES ($1, $2, $3, $4, $5, $5, 'member') \
                 ON CONFLICT (conversation_id, user_id) DO NOTHING \
                 RETURNING user_id",
            )
            .bind(Uuid::now_v7())
            .bind(conversation_id)
            .bind(member.org_id)
            .bind(member.user_id)
            .bind(cut)
            .fetch_optional(&mut *tx)
            .await?;

            if inserted.is_some() {
                added.push(member.user_id);
                tuples_by_org.entry(member.org_id).or_default().push(Tuple {
                    object: conv_ref.clone(),
                    relation: member_rel.clone(),
                    subject: TupleSubject::Subject(subject_for(member.user_id, member.role)?),
                });
            }
        }

        if !added.is_empty() {
            for (org_id, tuples) in &tuples_by_org {
                PgTupleWriter::write(
                    &mut tx,
                    OrgId::new(*org_id)?,
                    &caller.audit_context()?,
                    tuples,
                )
                .await?;
            }

            insert_system_message(
                &mut tx,
                SystemMessage {
                    conversation_id,
                    conv_org_id: Some(host_org_id),
                    kind: SystemMessageType::MembersAdded,
                    actor_org_id: caller.org_id,
                    actor_id: caller.user_id,
                    user_ids: &added,
                },
            )
            .await?;

            let payload = serde_json::to_value(MembersAddedPayload {
                conversation_id: conversation_id.hyphenated().to_string(),
                user_ids: added.iter().map(|id| id.hyphenated().to_string()).collect(),
            })
            .map_err(|err| MessageError::Internal(format!("serialize members_added: {err}")))?;
            insert_outbox_event(
                &mut tx,
                NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: Some(host_org_id),
                    event_type: "conversation.members_added",
                    conversation_id,
                    target: None,
                    payload,
                    timestamp_from_send_lock: false,
                },
            )
            .await?;
        }

        let conv = fetch_conversation(&mut *tx, conversation_id, caller.org_id, caller.user_id)
            .await?
            .ok_or(MessageError::NotFound)?;
        tx.commit().await?;
        if !added.is_empty() {
            self.notify.notify_one();
        }
        Ok(self.attach_active_call_after_write(caller, conv).await)
    }
}

/// The org an accepted contact of `caller` joins in for `scope`, or `None` without an accepted
/// pair or when the third-org gate refuses every candidate. Generic over the executor so a
/// transaction re-runs the whole resolution after the counter lock, on the same connection that
/// holds it.
async fn accepted_contact_org<'e, E>(
    executor: E,
    caller: &Caller,
    scope: GroupScope,
    user_id: Uuid,
) -> Result<Option<Uuid>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let candidates = find_accepted_ext_contact_orgs(
        executor,
        caller.org_id,
        caller.user_id,
        user_id,
        gate_conversation(caller, scope),
    )
    .await?;
    Ok(candidates.into_iter().next())
}
