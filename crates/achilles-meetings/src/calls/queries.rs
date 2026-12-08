//! Shared SQL queries, lock helpers, snapshot hydration, and scheduled-job helpers for calls.

use std::collections::HashSet;

use achilles_audit::AuditContext;
use achilles_auth::OrgRole;
use achilles_db::jobs::{NewScheduledJob, cancel_job, schedule_job};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PgTupleWriter, Relation, Subject, SubjectType, Tuple,
    TupleSubject,
};
use serde_json::json;
use sqlx::{Executor, PgConnection, Postgres, Row};
use uuid::Uuid;

use super::types::{
    Call, CallEndReason, CallMediaKind, CallParticipant, CallParticipantState, CallScope,
    CallSnapshot, CallState,
};
use super::{KIND_CARD_ENDED, KIND_IDLE_TIMEOUT, KIND_RING_TIMEOUT};
use crate::error::MeetingError;

pub(crate) const RING_TIMEOUT_MS: i64 = 30_000;
pub(crate) const IDLE_TIMEOUT_MS: i64 = 60_000;

/// The `FROM ... WHERE ...` half of the conversation-membership predicate: an active
/// `conversation_members` row whose org member and user are active and which holds the
/// direct `conversation#member` permission tuple. `conversation_expr` is an SQL expression
/// for the conversation id (`$1`, `cl.conversation_id`, ...); `org_param` is a placeholder
/// for the org id. `user_param` pins the member to one user; `None` ranges over every
/// member of the conversation. Compose as `SELECT 1 {this}` under `EXISTS`, or as the
/// driving `FROM` of a member-listing select.
pub(crate) fn conversation_membership_from(
    conversation_expr: &str,
    org_param: Option<&str>,
    user_param: Option<&str>,
) -> String {
    let org = org_param
        .map(|param| format!("AND cm.org_id = {param} "))
        .unwrap_or_default();
    let user = user_param
        .map(|param| format!("AND cm.user_id = {param} "))
        .unwrap_or_default();
    format!(
        "FROM conversations c \
         JOIN conversation_members cm ON cm.conversation_id = c.id \
         JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id \
         JOIN users u ON u.id = cm.user_id \
         WHERE c.id = {conversation_expr} \
           AND c.dissolved_at IS NULL \
           {org}\
           {user}\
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
           )"
    )
}

/// Column list shared by every `calls` row select (`cl` joined with `conversations c`).
pub(crate) const CALL_ROW_COLUMNS: &str = "cl.id, cl.org_id, c.org_id AS conv_org_id, \
        cl.conversation_id, cl.meeting_id, cl.initiator_user_id, cl.media_kind, cl.scope, \
        cl.is_ringing_group, cl.state, cl.end_reason, cl.card_message_id, \
        to_char(cl.ring_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ring_expires_at, \
        to_char(cl.answered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS answered_at, \
        to_char(cl.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ended_at, \
        cl.idle_epoch, \
        to_char(cl.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
        to_char(cl.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
        trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms";

/// Checks conversation membership on the caller's open transaction or pool.
pub(crate) async fn is_conversation_member<'e, E>(
    executor: E,
    conversation_id: Uuid,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<bool, MeetingError>
where
    E: Executor<'e, Database = Postgres>,
{
    let query = format!(
        "SELECT EXISTS (SELECT 1 {})",
        conversation_membership_from("$1", Some("$2"), Some("$3"))
    );
    let allowed: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(query))
        .bind(conversation_id)
        .bind(org_id)
        .bind(user_id)
        .fetch_one(executor)
        .await?;
    Ok(allowed)
}

/// Locks `chat_channel_counters` for `conversation_id` (`FOR UPDATE`). A call transaction takes this
/// row first, before any other row.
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
    pub conv_org_id: Option<Uuid>,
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
        conv_org_id: row.try_get("conv_org_id")?,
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
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {CALL_ROW_COLUMNS} \
         FROM calls cl \
         JOIN conversations c ON c.id = cl.conversation_id \
         WHERE cl.id = $1 \
         FOR UPDATE OF cl"
    )))
    .bind(call_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(parse_call_row).transpose()
}

pub(crate) async fn lock_live_call_by_conversation(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<Option<CallRow>, MeetingError> {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {CALL_ROW_COLUMNS} \
         FROM calls cl \
         JOIN conversations c ON c.id = cl.conversation_id \
         WHERE cl.conversation_id = $1 AND cl.state <> 'ended' \
         FOR UPDATE OF cl"
    )))
    .bind(conversation_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(parse_call_row).transpose()
}

pub(crate) async fn lock_call_by_meeting(
    conn: &mut PgConnection,
    meeting_id: Uuid,
) -> Result<Option<CallRow>, MeetingError> {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {CALL_ROW_COLUMNS} \
         FROM calls cl \
         JOIN conversations c ON c.id = cl.conversation_id \
         WHERE cl.meeting_id = $1 \
         FOR UPDATE OF cl"
    )))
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
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {CALL_ROW_COLUMNS} \
         FROM calls cl \
         JOIN conversations c ON c.id = cl.conversation_id \
         WHERE cl.id = $1"
    )))
    .bind(call_id)
    .fetch_optional(executor)
    .await?;
    row.as_ref().map(parse_call_row).transpose()
}

#[derive(Clone, Debug)]
pub(crate) struct ParticipantDetailRow {
    pub org_id: Uuid,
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
        "SELECT org_id, user_id, state, is_silent, \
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
            org_id: row.try_get("org_id")?,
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
    viewer_org_id: Uuid,
    viewer_user_id: Uuid,
) -> Call {
    let mine = participants
        .iter()
        .find(|p| p.org_id == viewer_org_id && p.user_id == viewer_user_id);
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
    viewer_org_id: Uuid,
    viewer_user_id: Uuid,
) -> Result<Call, MeetingError> {
    let call = fetch_call_row(&mut *conn, call_id)
        .await?
        .ok_or_else(|| MeetingError::Internal("call disappeared in tx".to_owned()))?;
    let participants = fetch_participants(&mut *conn, call.id, call.initiator_user_id).await?;
    Ok(build_call_for_viewer(
        &call,
        &participants,
        viewer_org_id,
        viewer_user_id,
    ))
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
    conn: &mut PgConnection,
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
    PgTupleWriter::write(conn, org, audit, &tuples).await?;
    Ok(())
}

pub(crate) async fn delete_user_meeting_tuples(
    conn: &mut PgConnection,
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
    PgTupleWriter::delete(conn, org, audit, &tuples).await?;
    Ok(())
}

pub(crate) async fn delete_all_meeting_tuples(
    conn: &mut PgConnection,
    meeting_id: Uuid,
    audit: &AuditContext,
) -> Result<(), MeetingError> {
    let rows: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT DISTINCT participant_org_id, user_id \
         FROM meeting_participants \
         WHERE meeting_id = $1 \
         ORDER BY participant_org_id ASC, user_id ASC",
    )
    .bind(meeting_id)
    .fetch_all(&mut *conn)
    .await?;

    if rows.is_empty() {
        return Ok(());
    }

    let meeting_obj = ObjectRef::new(ObjectType::new("meeting")?, meeting_id)?;
    let host_rel = Relation::new("host")?;
    let participant_rel = Relation::new("participant")?;

    let mut current_org: Option<Uuid> = None;
    let mut tuples: Vec<Tuple> = Vec::new();
    for (org_id, user_id) in rows {
        if current_org.is_some_and(|prev| prev != org_id)
            && let Some(prev_org) = current_org.take()
        {
            PgTupleWriter::delete(conn, OrgId::new(prev_org)?, audit, &tuples).await?;
            tuples.clear();
        }
        current_org = Some(org_id);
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
    if let Some(last_org) = current_org {
        PgTupleWriter::delete(conn, OrgId::new(last_org)?, audit, &tuples).await?;
    }
    Ok(())
}

/// Takes the contact pair lock between `user_id` and each of `others`, shared. A block or remove
/// holds it exclusively until it commits, so a reader that holds it sees the pair's last committed
/// state, and a close that starts later waits for this transaction and its call rows. The calls
/// lock order puts it right after the conversation counter and before any `org_members` row, the
/// order `ExternalContactService::request_with_ids` takes them in.
pub(crate) async fn lock_contact_pairs_shared(
    conn: &mut PgConnection,
    user_id: Uuid,
    others: &[Uuid],
) -> Result<(), sqlx::Error> {
    if others.is_empty() {
        return Ok(());
    }
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT pg_advisory_xact_lock_shared(k) \
         FROM (SELECT DISTINCT {} AS k FROM unnest($2::uuid[]) AS o(id)) keys \
         ORDER BY k",
        achilles_auth::contact_pair_lock_key_sql("$1", "o.id")
    )))
    .bind(user_id)
    .bind(others)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Share-locks the `org_members` rows of `members` (`(org_id, user_id)` pairs) that nobody is
/// changing right now, and returns those it locked. A deactivation of a locked member then waits for
/// this transaction, so its close job sees the call. A row being changed (a deactivation, a role
/// change) is skipped rather than waited on: admin routes lock several `org_members` rows in their
/// own orders, and waiting here could close a cycle with them.
pub(crate) async fn lock_memberships_shared(
    conn: &mut PgConnection,
    members: &[(Uuid, Uuid)],
) -> Result<HashSet<(Uuid, Uuid)>, sqlx::Error> {
    if members.is_empty() {
        return Ok(HashSet::new());
    }
    let (orgs, users): (Vec<Uuid>, Vec<Uuid>) = members.iter().copied().unzip();
    let locked: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT om.org_id, om.user_id FROM org_members om \
         JOIN unnest($1::uuid[], $2::uuid[]) AS k(org_id, user_id) \
           ON om.org_id = k.org_id AND om.user_id = k.user_id \
         ORDER BY om.id \
         FOR SHARE OF om SKIP LOCKED",
    )
    .bind(orgs)
    .bind(users)
    .fetch_all(&mut *conn)
    .await?;
    Ok(locked.into_iter().collect())
}

/// True when the conversation is an `ext_dm`.
pub(crate) async fn conversation_is_ext_dm(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let kind: Option<String> = sqlx::query_scalar("SELECT kind FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(kind.as_deref() == Some("ext_dm"))
}

/// Checks the `ext_dm` pair under its shared contact pair lock: both `contact_connections` rows
/// must be `accepted` (else 403 `permission_denied`), then both memberships and users must be
/// active and non-guest (else 409 `conflict`). The two `org_members` rows stay share-locked, so a
/// deactivation waits for this transaction.
pub(crate) async fn check_ext_dm_pair(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    caller_org_id: Uuid,
    caller_user_id: Uuid,
) -> Result<(), MeetingError> {
    let peer: Option<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT org_id, user_id \
         FROM conversation_members \
         WHERE conversation_id = $1 AND (org_id, user_id) <> ($2, $3) \
         LIMIT 1",
    )
    .bind(conversation_id)
    .bind(caller_org_id)
    .bind(caller_user_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some((peer_org_id, peer_user_id)) = peer else {
        return Err(MeetingError::PermissionDenied);
    };
    lock_contact_pairs_shared(conn, caller_user_id, &[peer_user_id]).await?;

    let contact_ok: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 \
             FROM contact_connections c1 \
             JOIN contact_connections c2 \
               ON c2.org_id = c1.contact_org_id \
              AND c2.user_id = c1.contact_user_id \
              AND c2.contact_org_id = c1.org_id \
              AND c2.contact_user_id = c1.user_id \
              AND c2.status = 'accepted' \
             WHERE c1.org_id = $1 \
               AND c1.user_id = $2 \
               AND c1.contact_org_id = $3 \
               AND c1.contact_user_id = $4 \
               AND c1.status = 'accepted' \
         )",
    )
    .bind(caller_org_id)
    .bind(caller_user_id)
    .bind(peer_org_id)
    .bind(peer_user_id)
    .fetch_one(&mut *conn)
    .await?;

    if !contact_ok {
        return Err(MeetingError::PermissionDenied);
    }

    let active: Vec<bool> = sqlx::query_scalar(
        "SELECT om.deactivated_at IS NULL AND om.role <> 'guest' AND u.status = 'active' \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         WHERE (om.org_id = $1 AND om.user_id = $2) \
            OR (om.org_id = $3 AND om.user_id = $4) \
         ORDER BY om.id \
         FOR SHARE OF om",
    )
    .bind(caller_org_id)
    .bind(caller_user_id)
    .bind(peer_org_id)
    .bind(peer_user_id)
    .fetch_all(&mut *conn)
    .await?;
    let active_ok = active.len() == 2 && active.iter().all(|ok| *ok);

    if !active_ok {
        return Err(MeetingError::Conflict("The other participant is inactive."));
    }

    Ok(())
}
