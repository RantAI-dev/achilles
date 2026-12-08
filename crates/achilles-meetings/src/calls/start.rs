//! `POST /v1/calls`: starts a call or joins the conversation's live call (docs/calendar-meetings.md "Calls").

use std::collections::{BTreeMap, HashSet};

use achilles_audit::AuditContext;
use achilles_auth::OrgRole;
use achilles_message::MessageService;
use achilles_notify::dnd_active_user_ids;
use achilles_perm::{ObjectRef, ObjectType, OrgId, PgTupleWriter, Relation, Tuple};
use serde_json::json;
use sqlx::{PgConnection, Postgres, Row, Transaction};
use uuid::Uuid;

use super::answer::accept_in_tx;
use super::events::{emit_call_ringing, emit_call_updated_aggregate};
use super::queries::{
    bump_idle_epoch_and_schedule, check_ext_dm_pair, conversation_membership_from,
    fetch_call_for_viewer, is_conversation_member, lock_contact_pairs_shared, lock_counter,
    lock_live_call_by_conversation, lock_memberships_shared, schedule_ring_timeout,
    subject_for_role,
};
use super::types::{CallMediaKind, CallScope, StartCallInput, StartedCall};
use super::{CALL_CARD_TYPE, CallService, MAX_RINGING_GROUP_MEMBERS};
use crate::caller::Caller;
use crate::error::MeetingError;

struct ActiveMember {
    org_id: Uuid,
    user_id: Uuid,
    role: OrgRole,
}

impl CallService {
    /// `POST /v1/calls`: starts a call, or joins the conversation's live call (`created = false`).
    pub async fn start_call(
        &self,
        caller: &Caller,
        input: StartCallInput,
    ) -> Result<StartedCall, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        if caller.is_guest() {
            return Err(MeetingError::PermissionDenied);
        }
        if input.conversation_id.is_nil() {
            return Err(MeetingError::field(
                "/conversationId",
                "required",
                "conversationId is required.",
            ));
        }
        if input.client_id.is_nil() {
            return Err(MeetingError::field(
                "/clientId",
                "required",
                "clientId is required.",
            ));
        }

        let mut tx = self.pool.begin().await?;
        lock_counter(&mut tx, input.conversation_id).await?;

        if !is_conversation_member(
            &mut *tx,
            input.conversation_id,
            caller.org_id,
            caller.user_id,
        )
        .await?
        {
            return Err(MeetingError::NotFound);
        }

        let conv_row = sqlx::query(
            "SELECT kind, org_id, is_external, \
                    (archived_at IS NOT NULL) AS is_archived, \
                    (dissolved_at IS NOT NULL) AS is_dissolved \
             FROM conversations WHERE id = $1",
        )
        .bind(input.conversation_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(conv_row) = conv_row else {
            return Err(MeetingError::NotFound);
        };
        let conv_kind: String = conv_row.try_get("kind")?;
        let conv_org_id: Option<Uuid> = conv_row.try_get("org_id")?;
        let is_external: bool = conv_row.try_get("is_external")?;
        let is_archived: bool = conv_row.try_get("is_archived")?;
        let is_dissolved: bool = conv_row.try_get("is_dissolved")?;

        if is_dissolved {
            return Err(MeetingError::NotFound);
        }
        if is_archived {
            return Err(MeetingError::ConversationArchived);
        }
        let is_cross_org =
            conv_kind == "ext_dm" || is_external || conv_org_id != Some(caller.org_id);
        if conv_kind == "ext_dm" {
            check_ext_dm_pair(
                &mut tx,
                input.conversation_id,
                caller.org_id,
                caller.user_id,
            )
            .await?;
        }

        if let Some(existing) =
            lock_live_call_by_conversation(&mut tx, input.conversation_id).await?
        {
            let (call, emitted) = accept_in_tx(&mut tx, caller, &existing, input.client_id).await?;
            tx.commit().await?;
            if emitted {
                self.notify.notify_one();
            }
            return Ok(StartedCall {
                call,
                created: false,
            });
        }

        let scope = match conv_kind.as_str() {
            "dm" | "ext_dm" => CallScope::Direct,
            "channel" => CallScope::Group,
            other => {
                return Err(MeetingError::Internal(format!(
                    "unexpected conversation kind for call: {other}"
                )));
            }
        };

        let (mut members, mut initiator_name) =
            read_active_members(&mut tx, input.conversation_id, caller).await?;
        // Only a call that can ring writes rows for other people. Hold their memberships, then read
        // them again: a deactivation either commits first and is seen, or waits for this call and
        // its close job then finds it. A member whose row is being changed right now is not rung
        // (`lock_memberships_shared`). A bigger group rings nobody and locks nothing.
        let may_ring = members.len() <= MAX_RINGING_GROUP_MEMBERS;
        let checks_blocked = may_ring && scope == CallScope::Group && is_cross_org;
        if checks_blocked {
            // Pair locks before `org_members`, as the contacts service takes them (calls lock order).
            let others: Vec<Uuid> = members
                .iter()
                .filter(|m| m.user_id != caller.user_id)
                .map(|m| m.user_id)
                .collect();
            lock_contact_pairs_shared(&mut tx, caller.user_id, &others).await?;
        }
        let mut held_members: Option<HashSet<(Uuid, Uuid)>> = None;
        if may_ring {
            let keys: Vec<(Uuid, Uuid)> = members
                .iter()
                .filter(|m| !(m.org_id == caller.org_id && m.user_id == caller.user_id))
                .map(|m| (m.org_id, m.user_id))
                .collect();
            held_members = Some(lock_memberships_shared(&mut tx, &keys).await?);
            (members, initiator_name) =
                read_active_members(&mut tx, input.conversation_id, caller).await?;
        }

        let blocked_peers: HashSet<(Uuid, Uuid)> = if checks_blocked {
            let rows: Vec<(Uuid, Uuid)> = sqlx::query_as(
                "SELECT CASE WHEN org_id = $1 AND user_id = $2 THEN contact_org_id ELSE org_id END, \
                        CASE WHEN org_id = $1 AND user_id = $2 THEN contact_user_id ELSE user_id END \
                 FROM contact_connections \
                 WHERE status = 'blocked' \
                   AND ((org_id = $1 AND user_id = $2 AND contact_org_id IS NOT NULL AND contact_user_id IS NOT NULL) \
                     OR (contact_org_id = $1 AND contact_user_id = $2))",
            )
            .bind(caller.org_id)
            .bind(caller.user_id)
            .fetch_all(&mut *tx)
            .await?;
            rows.into_iter().collect()
        } else {
            HashSet::new()
        };

        let callees: Vec<&ActiveMember> = members
            .iter()
            .filter(|m| {
                !(m.org_id == caller.org_id && m.user_id == caller.user_id)
                    && !blocked_peers.contains(&(m.org_id, m.user_id))
                    && held_members
                        .as_ref()
                        .is_none_or(|held| held.contains(&(m.org_id, m.user_id)))
            })
            .collect();

        if scope == CallScope::Direct && callees.is_empty() {
            return Err(MeetingError::Conflict("The other participant is inactive."));
        }

        let is_ringing = scope == CallScope::Direct
            || (members.len() <= MAX_RINGING_GROUP_MEMBERS && !callees.is_empty());

        let meeting_id = Uuid::now_v7();
        let room_name = format!("m_{meeting_id}");
        let title = match input.media_kind {
            CallMediaKind::Audio => "Audio call",
            CallMediaKind::Video => "Video call",
        };

        let meeting_org_id: Option<Uuid> = if is_cross_org {
            None
        } else {
            Some(caller.org_id)
        };
        sqlx::query(
            "INSERT INTO meetings \
             (id, org_id, host_org_id, kind, status, title, host_user_id, conversation_id, \
              is_lobby_enabled, is_locked, livekit_room_name) \
             VALUES ($1, $2, $3, 'call', 'idle', $4, $5, $6, false, false, $7)",
        )
        .bind(meeting_id)
        .bind(meeting_org_id)
        .bind(caller.org_id)
        .bind(title)
        .bind(caller.user_id)
        .bind(input.conversation_id)
        .bind(&room_name)
        .execute(&mut *tx)
        .await?;

        // Insert initiator meeting_participant (host, admitted).
        sqlx::query(
            "INSERT INTO meeting_participants \
             (id, meeting_id, participant_org_id, user_id, role, admission_state) \
             VALUES ($1, $2, $3, $4, 'host', 'admitted')",
        )
        .bind(Uuid::now_v7())
        .bind(meeting_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;

        let audit = caller.audit_context()?;
        write_start_meeting_tuples(
            &mut tx,
            caller.org_id,
            meeting_id,
            caller.user_id,
            caller.role,
            if is_ringing { &callees } else { &[] },
            &audit,
        )
        .await?;

        if is_ringing {
            for callee in &callees {
                sqlx::query(
                    "INSERT INTO meeting_participants \
                     (id, meeting_id, participant_org_id, user_id, role, admission_state) \
                     VALUES ($1, $2, $3, $4, 'participant', 'pending')",
                )
                .bind(Uuid::now_v7())
                .bind(meeting_id)
                .bind(callee.org_id)
                .bind(callee.user_id)
                .execute(&mut *tx)
                .await?;
            }
        }

        let call_id = Uuid::now_v7();
        let now_ms: i64 = if is_ringing {
            sqlx::query_scalar(
                "INSERT INTO calls \
                 (id, org_id, conversation_id, meeting_id, initiator_user_id, media_kind, scope, \
                  is_ringing_group, state, ring_expires_at, answered_at, idle_epoch) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, true, 'ringing', \
                         now() + interval '30 seconds', NULL, 0) \
                 RETURNING trunc(extract(epoch FROM now()) * 1000)::bigint",
            )
            .bind(call_id)
            .bind(caller.org_id)
            .bind(input.conversation_id)
            .bind(meeting_id)
            .bind(caller.user_id)
            .bind(input.media_kind.as_str())
            .bind(scope.as_str())
            .fetch_one(&mut *tx)
            .await?
        } else {
            sqlx::query_scalar(
                "INSERT INTO calls \
                 (id, org_id, conversation_id, meeting_id, initiator_user_id, media_kind, scope, \
                  is_ringing_group, state, ring_expires_at, answered_at, idle_epoch) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, false, 'active', NULL, now(), 0) \
                 RETURNING trunc(extract(epoch FROM now()) * 1000)::bigint",
            )
            .bind(call_id)
            .bind(caller.org_id)
            .bind(input.conversation_id)
            .bind(meeting_id)
            .bind(caller.user_id)
            .bind(input.media_kind.as_str())
            .bind(scope.as_str())
            .fetch_one(&mut *tx)
            .await?
        };

        // Insert initiator call_participant row (joined).
        sqlx::query(
            "INSERT INTO call_participants \
             (id, call_id, org_id, user_id, state, is_silent, answered_client_id, joined_at) \
             VALUES ($1, $2, $3, $4, 'joined', false, $5, now())",
        )
        .bind(Uuid::now_v7())
        .bind(call_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(input.client_id)
        .execute(&mut *tx)
        .await?;

        let mut rung_callees: Vec<(Uuid, Uuid, bool)> = Vec::new();
        if is_ringing {
            let mut by_org: BTreeMap<Uuid, Vec<Uuid>> = BTreeMap::new();
            for callee in &callees {
                by_org
                    .entry(callee.org_id)
                    .or_default()
                    .push(callee.user_id);
            }
            let mut silent_set: HashSet<(Uuid, Uuid)> = HashSet::new();
            for (org_id, ids) in &by_org {
                for uid in dnd_active_user_ids(&mut tx, *org_id, ids).await? {
                    silent_set.insert((*org_id, uid));
                }
            }
            for callee in &callees {
                let is_silent = silent_set.contains(&(callee.org_id, callee.user_id));
                sqlx::query(
                    "INSERT INTO call_participants \
                     (id, call_id, org_id, user_id, state, is_silent) \
                     VALUES ($1, $2, $3, $4, 'ringing', $5)",
                )
                .bind(Uuid::now_v7())
                .bind(call_id)
                .bind(callee.org_id)
                .bind(callee.user_id)
                .bind(is_silent)
                .execute(&mut *tx)
                .await?;
                rung_callees.push((callee.org_id, callee.user_id, is_silent));
            }
            schedule_ring_timeout(&mut tx, call_id, caller.org_id, now_ms).await?;
        } else {
            bump_idle_epoch_and_schedule(&mut tx, call_id, caller.org_id, 0, now_ms).await?;
            let msg_service =
                MessageService::new(self.pool.clone(), self.perm.clone(), self.notify.clone())
                    .with_card_registry(self.cards.clone());
            let msg_caller = achilles_message::Caller {
                user_id: caller.user_id,
                org_id: caller.org_id,
                role: caller.role,
                request_id: caller.request_id.clone(),
            };
            let card_input = json!({
                "callId": call_id.hyphenated().to_string(),
                "mediaKind": input.media_kind.as_str(),
                "initiatorName": initiator_name,
            });
            let card_msg = msg_service
                .post_card_in_tx(
                    &mut tx,
                    &msg_caller,
                    input.conversation_id,
                    CALL_CARD_TYPE,
                    card_input,
                    Some(format!("call.{call_id}")),
                )
                .await
                .map_err(|err| MeetingError::Internal(format!("post call card: {err}")))?;
            sqlx::query("UPDATE calls SET card_message_id = $2 WHERE id = $1")
                .bind(call_id)
                .bind(card_msg.id)
                .execute(&mut *tx)
                .await?;
        }

        let call = fetch_call_for_viewer(&mut tx, call_id, caller.org_id, caller.user_id).await?;
        for (callee_org_id, callee_id, is_silent) in rung_callees {
            emit_call_ringing(
                &mut tx,
                callee_org_id,
                input.conversation_id,
                callee_id,
                &call.snapshot,
                is_silent,
            )
            .await?;
        }
        emit_call_updated_aggregate(&mut tx, conv_org_id, input.conversation_id, &call.snapshot)
            .await?;

        tx.commit().await?;
        self.notify.notify_one();

        Ok(StartedCall {
            call,
            created: true,
        })
    }
}

/// Active members of the conversation across orgs, by user id, and the caller's display name.
async fn read_active_members(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    caller: &Caller,
) -> Result<(Vec<ActiveMember>, String), MeetingError> {
    let member_rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT cm.org_id, cm.user_id, om.role, u.display_name {} \
         ORDER BY cm.user_id ASC",
        conversation_membership_from("$1", None, None)
    )))
    .bind(conversation_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut members = Vec::with_capacity(member_rows.len());
    let mut initiator_name = String::new();
    for row in member_rows {
        let org_id: Uuid = row.try_get("org_id")?;
        let user_id: Uuid = row.try_get("user_id")?;
        let role_str: String = row.try_get("role")?;
        let role: OrgRole = role_str
            .parse()
            .map_err(|_| MeetingError::Internal(format!("unknown org role: {role_str}")))?;
        let display_name: String = row.try_get("display_name")?;
        if org_id == caller.org_id && user_id == caller.user_id {
            initiator_name.clone_from(&display_name);
        }
        members.push(ActiveMember {
            org_id,
            user_id,
            role,
        });
    }
    Ok((members, initiator_name))
}

async fn write_start_meeting_tuples(
    tx: &mut Transaction<'_, Postgres>,
    initiator_org_id: Uuid,
    meeting_id: Uuid,
    initiator_id: Uuid,
    initiator_role: OrgRole,
    callees: &[&ActiveMember],
    audit: &AuditContext,
) -> Result<(), MeetingError> {
    let meeting_obj = ObjectRef::new(ObjectType::new("meeting")?, meeting_id)?;
    let host_rel = Relation::new("host")?;
    let participant_rel = Relation::new("participant")?;
    let initiator_subj = subject_for_role(initiator_role, initiator_id)?;

    let mut by_org: BTreeMap<Uuid, Vec<Tuple>> = BTreeMap::new();
    let init_tuples = by_org.entry(initiator_org_id).or_default();
    init_tuples.push(Tuple {
        object: meeting_obj.clone(),
        relation: host_rel,
        subject: initiator_subj.clone(),
    });
    init_tuples.push(Tuple {
        object: meeting_obj.clone(),
        relation: participant_rel.clone(),
        subject: initiator_subj,
    });
    for callee in callees {
        let subj = subject_for_role(callee.role, callee.user_id)?;
        by_org.entry(callee.org_id).or_default().push(Tuple {
            object: meeting_obj.clone(),
            relation: participant_rel.clone(),
            subject: subj,
        });
    }

    for (org_id, tuples) in by_org {
        PgTupleWriter::write(tx, OrgId::new(org_id)?, audit, &tuples).await?;
    }
    Ok(())
}
