//! Shared SQL queries, lock helpers, snapshot hydration, and scheduled-job helpers for calls.

use achilles_audit::AuditContext;
use achilles_auth::OrgRole;
use achilles_db::jobs::{NewScheduledJob, cancel_job, schedule_job};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PgTupleWriter, Relation, Subject, SubjectType, Tuple,
    TupleSubject,
};
use serde_json::json;
use sqlx::{Executor, PgConnection, Postgres, Row, Transaction};
use uuid::Uuid;

use super::types::{
    Call, CallEndReason, CallMediaKind, CallParticipant, CallParticipantState, CallScope,
    CallSnapshot, CallState,
};
use super::{KIND_CARD_ENDED, KIND_IDLE_TIMEOUT, KIND_RING_TIMEOUT};
use crate::error::MeetingError;

pub(crate) const RING_TIMEOUT_MS: i64 = 30_000;
pub(crate) const IDLE_TIMEOUT_MS: i64 = 60_000;

/// Checks D20 conversation membership on the caller's open transaction or pool.
pub(crate) async fn is_conversation_member<'e, E>(
    executor: E,
    conversation_id: Uuid,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<bool, MeetingError>
where
    E: Executor<'e, Database = Postgres>,
{
    let allowed: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 \
             FROM conversations c \
             JOIN conversation_members cm ON cm.conversation_id = c.id \
             JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id \
             JOIN users u ON u.id = cm.user_id \
             WHERE c.id = $1 \
               AND c.dissolved_at IS NULL \
               AND cm.org_id = $2 \
               AND cm.user_id = $3 \
               AND om.deactivated_at IS NULL \
               AND u.status = 'active' \
               AND EXISTS ( \
                   SELECT 1 FROM permission_tuples pt \
                   WHERE pt.org_id = cm.org_id \
                     AND pt.object_type = 'conversation' \
                     AND pt.object_id = cm.conversation_id \
                     AND pt.relation = 'member' \
                     AND pt.subject_type = CASE WHEN om.role = 'guest' THEN 'guest' ELSE 'user' END \
                     AND pt.subject_id = cm.user_id \
                     AND pt.subject_relation IS NULL \
               ) \
         )",
    )
    .bind(conversation_id)
    .bind(org_id)
    .bind(user_id)
    .fetch_one(executor)
    .await?;
    Ok(allowed)
}

/// Locks `chat_channel_counters` for `conversation_id` (`FOR UPDATE`), first in the D8 lock order.
pub(crate) async fn lock_counter(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<(), MeetingError> {
    sqlx::query(
        "SELECT conversation_id FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE",
    )
    .bind(conversation_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(())
}

/// Locked `calls` row.
#[derive(Clone, Debug)]
pub(crate) struct CallRow {
    pub id: Uuid,
    pub org_id: Uuid,
    pub conversation_id: Uuid,
    pub meeting_id: Uuid,
    pub initiator_user_id: Uuid,
    pub media_kind: CallMediaKind,
    pub scope: CallScope,
    pub is_ringing_group: bool,
    pub state: CallState,
    pub end_reason: Option<CallEndReason>,
    pub ring_expires_at: Option<String>,
    pub answered_at: Option<String>,
    pub ended_at: Option<String>,
    pub idle_epoch: i32,
    pub created_at: String,
    pub updated_at: String,
    pub now_ms: i64,
}

fn parse_call_row(row: &sqlx::postgres::PgRow) -> Result<CallRow, MeetingError> {
    let media_str: String = row.try_get("media_kind")?;
    let scope_str: String = row.try_get("scope")?;
    let state_str: String = row.try_get("state")?;
    let end_reason_str: Option<String> = row.try_get("end_reason")?;

    let media_kind = CallMediaKind::parse(&media_str)
        .ok_or_else(|| MeetingError::Internal(format!("unknown call media_kind: {media_str}")))?;
    let scope = CallScope::parse(&scope_str)
        .ok_or_else(|| MeetingError::Internal(format!("unknown call scope: {scope_str}")))?;
    let state = CallState::parse(&state_str)
        .ok_or_else(|| MeetingError::Internal(format!("unknown call state: {state_str}")))?;
    let end_reason = end_reason_str
        .map(|s| {
            CallEndReason::parse(&s)
                .ok_or_else(|| MeetingError::Internal(format!("unknown call end_reason: {s}")))
        })
        .transpose()?;

    Ok(CallRow {
        id: row.try_get("id")?,
        org_id: row.try_get("org_id")?,
        conversation_id: row.try_get("conversation_id")?,
        meeting_id: row.try_get("meeting_id")?,
        initiator_user_id: row.try_get("initiator_user_id")?,
        media_kind,
        scope,
        is_ringing_group: row.try_get("is_ringing_group")?,
        state,
        end_reason,
        ring_expires_at: row.try_get("ring_expires_at")?,
        answered_at: row.try_get("answered_at")?,
        ended_at: row.try_get("ended_at")?,
        idle_epoch: row.try_get("idle_epoch")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
        now_ms: row.try_get("now_ms")?,
    })
}

pub(crate) async fn lock_call_by_id(
    conn: &mut PgConnection,
    call_id: Uuid,
) -> Result<Option<CallRow>, MeetingError> {
    let row = sqlx::query(
        "SELECT id, org_id, conversation_id, meeting_id, initiator_user_id, media_kind, scope, \
                is_ringing_group, state, end_reason, \
                to_char(ring_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ring_expires_at, \
                to_char(answered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS answered_at, \
                to_char(ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ended_at, \
                idle_epoch, \
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms \
         FROM calls WHERE id = $1 FOR UPDATE",
    )
    .bind(call_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(parse_call_row).transpose()
}

pub(crate) async fn lock_live_call_by_conversation(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<Option<CallRow>, MeetingError> {
    let row = sqlx::query(
        "SELECT id, org_id, conversation_id, meeting_id, initiator_user_id, media_kind, scope, \
                is_ringing_group, state, end_reason, card_message_id, \
                to_char(ring_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ring_expires_at, \
                to_char(answered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS answered_at, \
                to_char(ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ended_at, \
                idle_epoch, \
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms \
         FROM calls WHERE conversation_id = $1 AND state <> 'ended' FOR UPDATE",
    )
    .bind(conversation_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(parse_call_row).transpose()
}

pub(crate) async fn lock_call_by_meeting(
    conn: &mut PgConnection,
    meeting_id: Uuid,
) -> Result<Option<CallRow>, MeetingError> {
    let row = sqlx::query(
        "SELECT id, org_id, conversation_id, meeting_id, initiator_user_id, media_kind, scope, \
                is_ringing_group, state, end_reason, card_message_id, \
                to_char(ring_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ring_expires_at, \
                to_char(answered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS answered_at, \
                to_char(ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ended_at, \
                idle_epoch, \
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms \
         FROM calls WHERE meeting_id = $1 FOR UPDATE",
    )
    .bind(meeting_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(parse_call_row).transpose()
}

pub(crate) async fn fetch_call_row<'e, E>(
    executor: E,
    call_id: Uuid,
) -> Result<Option<CallRow>, MeetingError>
where
    E: Executor<'e, Database = Postgres>,
{
    let row = sqlx::query(
        "SELECT id, org_id, conversation_id, meeting_id, initiator_user_id, media_kind, scope, \
                is_ringing_group, state, end_reason, card_message_id, \
                to_char(ring_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ring_expires_at, \
                to_char(answered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS answered_at, \
                to_char(ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ended_at, \
                idle_epoch, \
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms \
         FROM calls WHERE id = $1",
    )
    .bind(call_id)
    .fetch_optional(executor)
    .await?;
    row.as_ref().map(parse_call_row).transpose()
}

#[derive(Clone, Debug)]
pub(crate) struct ParticipantDetailRow {
    pub user_id: Uuid,
    pub state: CallParticipantState,
    pub is_silent: bool,
    pub joined_at: Option<String>,
    pub left_at: Option<String>,
}

pub(crate) async fn fetch_participants<'e, E>(
    executor: E,
    call_id: Uuid,
    initiator_user_id: Uuid,
) -> Result<Vec<ParticipantDetailRow>, MeetingError>
where
    E: Executor<'e, Database = Postgres>,
{
    let rows = sqlx::query(
        "SELECT user_id, state, is_silent, \
                to_char(joined_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS joined_at, \
                to_char(left_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS left_at \
         FROM call_participants \
         WHERE call_id = $1 \
         ORDER BY (user_id = $2) DESC, user_id ASC",
    )
    .bind(call_id)
    .bind(initiator_user_id)
    .fetch_all(executor)
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let state_str: String = row.try_get("state")?;
        let state = CallParticipantState::parse(&state_str).ok_or_else(|| {
            MeetingError::Internal(format!("unknown participant state: {state_str}"))
        })?;
        out.push(ParticipantDetailRow {
            user_id: row.try_get("user_id")?,
            state,
            is_silent: row.try_get("is_silent")?,
            joined_at: row.try_get("joined_at")?,
            left_at: row.try_get("left_at")?,
        });
    }
    Ok(out)
}

pub(crate) fn build_call_snapshot(
    call: &CallRow,
    participants: &[ParticipantDetailRow],
) -> CallSnapshot {
    CallSnapshot {
        id: call.id,
        meeting_id: call.meeting_id,
        conversation_id: call.conversation_id,
        media_kind: call.media_kind,
        scope: call.scope,
        state: call.state,
        is_ringing_group: call.is_ringing_group,
        initiator_id: call.initiator_user_id,
        ring_expires_at: call.ring_expires_at.clone(),
        answered_at: call.answered_at.clone(),
        ended_at: call.ended_at.clone(),
        end_reason: call.end_reason,
        created_at: call.created_at.clone(),
        updated_at: call.updated_at.clone(),
        participants: participants
            .iter()
            .map(|p| CallParticipant {
                user_id: p.user_id,
                state: p.state,
                joined_at: p.joined_at.clone(),
                left_at: p.left_at.clone(),
            })
            .collect(),
    }
}

pub(crate) fn build_call_for_viewer(
    call: &CallRow,
    participants: &[ParticipantDetailRow],
    viewer_user_id: Uuid,
) -> Call {
    let mine = participants.iter().find(|p| p.user_id == viewer_user_id);
    let my_state = mine.map(|p| p.state);
    let is_silent = call.state != CallState::Ended
        && mine.is_some_and(|p| p.state == CallParticipantState::Ringing && p.is_silent);
    Call {
        snapshot: build_call_snapshot(call, participants),
        my_state,
        is_silent,
    }
}

pub(crate) async fn fetch_call_snapshot(
    conn: &mut PgConnection,
    call_id: Uuid,
) -> Result<CallSnapshot, MeetingError> {
    let call = fetch_call_row(&mut *conn, call_id)
        .await?
        .ok_or_else(|| MeetingError::Internal("call disappeared in tx".to_owned()))?;
    let participants = fetch_participants(&mut *conn, call.id, call.initiator_user_id).await?;
    Ok(build_call_snapshot(&call, &participants))
}

pub(crate) async fn fetch_call_for_viewer(
    conn: &mut PgConnection,
    call_id: Uuid,
    viewer_user_id: Uuid,
) -> Result<Call, MeetingError> {
    let call = fetch_call_row(&mut *conn, call_id)
        .await?
        .ok_or_else(|| MeetingError::Internal("call disappeared in tx".to_owned()))?;
    let participants = fetch_participants(&mut *conn, call.id, call.initiator_user_id).await?;
    Ok(build_call_for_viewer(&call, &participants, viewer_user_id))
}

pub(crate) fn idle_dedupe_key(call_id: Uuid, epoch: i32) -> String {
    format!("{}:{epoch}", call_id.hyphenated())
}

pub(crate) fn ring_dedupe_key(call_id: Uuid) -> String {
    call_id.hyphenated().to_string()
}

pub(crate) async fn schedule_ring_timeout(
    conn: &mut PgConnection,
    call_id: Uuid,
    org_id: Uuid,
    now_ms: i64,
) -> Result<(), MeetingError> {
    schedule_job(
        conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id,
            kind: KIND_RING_TIMEOUT.to_owned(),
            run_at_ms: now_ms.saturating_add(RING_TIMEOUT_MS),
            payload: json!({ "callId": call_id.hyphenated().to_string() }),
            dedupe_key: Some(ring_dedupe_key(call_id)),
        },
    )
    .await?;
    Ok(())
}

pub(crate) async fn cancel_ring_timeout(
    conn: &mut PgConnection,
    call_id: Uuid,
    org_id: Uuid,
) -> Result<(), MeetingError> {
    cancel_job(conn, org_id, KIND_RING_TIMEOUT, &ring_dedupe_key(call_id)).await?;
    Ok(())
}

pub(crate) async fn bump_idle_epoch_and_schedule(
    conn: &mut PgConnection,
    call_id: Uuid,
    org_id: Uuid,
    old_epoch: i32,
    now_ms: i64,
) -> Result<i32, MeetingError> {
    let new_epoch = old_epoch.saturating_add(1);
    sqlx::query("UPDATE calls SET idle_epoch = $2, updated_at = now() WHERE id = $1")
        .bind(call_id)
        .bind(new_epoch)
        .execute(&mut *conn)
        .await?;

    cancel_job(
        conn,
        org_id,
        KIND_IDLE_TIMEOUT,
        &idle_dedupe_key(call_id, old_epoch),
    )
    .await?;

    schedule_job(
        conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id,
            kind: KIND_IDLE_TIMEOUT.to_owned(),
            run_at_ms: now_ms.saturating_add(IDLE_TIMEOUT_MS),
            payload: json!({
                "callId": call_id.hyphenated().to_string(),
                "idleEpoch": new_epoch,
            }),
            dedupe_key: Some(idle_dedupe_key(call_id, new_epoch)),
        },
    )
    .await?;

    Ok(new_epoch)
}

pub(crate) async fn cancel_idle_timeout(
    conn: &mut PgConnection,
    call_id: Uuid,
    org_id: Uuid,
    idle_epoch: i32,
) -> Result<(), MeetingError> {
    cancel_job(
        conn,
        org_id,
        KIND_IDLE_TIMEOUT,
        &idle_dedupe_key(call_id, idle_epoch),
    )
    .await?;
    Ok(())
}

pub(crate) async fn schedule_card_ended(
    conn: &mut PgConnection,
    call_id: Uuid,
    org_id: Uuid,
    message_id: Uuid,
    now_ms: i64,
) -> Result<(), MeetingError> {
    schedule_job(
        conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id,
            kind: KIND_CARD_ENDED.to_owned(),
            run_at_ms: now_ms,
            payload: json!({
                "callId": call_id.hyphenated().to_string(),
                "messageId": message_id.hyphenated().to_string(),
            }),
            dedupe_key: Some(call_id.hyphenated().to_string()),
        },
    )
    .await?;
    Ok(())
}

pub(crate) fn subject_for_role(role: OrgRole, user_id: Uuid) -> Result<TupleSubject, MeetingError> {
    let kind = match role {
        OrgRole::Guest => SubjectType::Guest,
        OrgRole::Owner | OrgRole::Admin | OrgRole::Member => SubjectType::User,
    };
    Ok(TupleSubject::Subject(Subject::new(kind, user_id)?))
}

pub(crate) async fn write_participant_tuple(
    tx: &mut Transaction<'_, Postgres>,
    org_id: Uuid,
    meeting_id: Uuid,
    user_id: Uuid,
    role: OrgRole,
    audit: &AuditContext,
) -> Result<(), MeetingError> {
    let org = OrgId::new(org_id)?;
    let meeting_obj = ObjectRef::new(ObjectType::new("meeting")?, meeting_id)?;
    let participant_rel = Relation::new("participant")?;
    let subject = subject_for_role(role, user_id)?;
    let tuples = [Tuple {
        object: meeting_obj,
        relation: participant_rel,
        subject,
    }];
    PgTupleWriter::write(tx, org, audit, &tuples).await?;
    Ok(())
}

pub(crate) async fn delete_user_meeting_tuples(
    tx: &mut Transaction<'_, Postgres>,
    org_id: Uuid,
    meeting_id: Uuid,
    user_id: Uuid,
    audit: &AuditContext,
) -> Result<(), MeetingError> {
    let org = OrgId::new(org_id)?;
    let meeting_obj = ObjectRef::new(ObjectType::new("meeting")?, meeting_id)?;
    let host_rel = Relation::new("host")?;
    let participant_rel = Relation::new("participant")?;
    let user_subj = TupleSubject::Subject(Subject::new(SubjectType::User, user_id)?);
    let guest_subj = TupleSubject::Subject(Subject::new(SubjectType::Guest, user_id)?);
    let tuples = [
        Tuple {
            object: meeting_obj.clone(),
            relation: host_rel.clone(),
            subject: user_subj.clone(),
        },
        Tuple {
            object: meeting_obj.clone(),
            relation: host_rel,
            subject: guest_subj.clone(),
        },
        Tuple {
            object: meeting_obj.clone(),
            relation: participant_rel.clone(),
            subject: user_subj,
        },
        Tuple {
            object: meeting_obj,
            relation: participant_rel,
            subject: guest_subj,
        },
    ];
    PgTupleWriter::delete(tx, org, audit, &tuples).await?;
    Ok(())
}

pub(crate) async fn delete_all_meeting_tuples(
    tx: &mut Transaction<'_, Postgres>,
    org_id: Uuid,
    meeting_id: Uuid,
    audit: &AuditContext,
) -> Result<(), MeetingError> {
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT user_id FROM meeting_participants WHERE meeting_id = $1 AND participant_org_id = $2",
    )
    .bind(meeting_id)
    .bind(org_id)
    .fetch_all(&mut **tx)
    .await?;

    if rows.is_empty() {
        return Ok(());
    }

    let org = OrgId::new(org_id)?;
    let meeting_obj = ObjectRef::new(ObjectType::new("meeting")?, meeting_id)?;
    let host_rel = Relation::new("host")?;
    let participant_rel = Relation::new("participant")?;
    let mut tuples = Vec::with_capacity(rows.len() * 4);
    for user_id in rows {
        let user_subj = TupleSubject::Subject(Subject::new(SubjectType::User, user_id)?);
        let guest_subj = TupleSubject::Subject(Subject::new(SubjectType::Guest, user_id)?);
        tuples.push(Tuple {
            object: meeting_obj.clone(),
            relation: host_rel.clone(),
            subject: user_subj.clone(),
        });
        tuples.push(Tuple {
            object: meeting_obj.clone(),
            relation: host_rel.clone(),
            subject: guest_subj.clone(),
        });
        tuples.push(Tuple {
            object: meeting_obj.clone(),
            relation: participant_rel.clone(),
            subject: user_subj,
        });
        tuples.push(Tuple {
            object: meeting_obj.clone(),
            relation: participant_rel.clone(),
            subject: guest_subj,
        });
    }
    PgTupleWriter::delete(tx, org, audit, &tuples).await?;
    Ok(())
}
