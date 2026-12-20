//! `ConversationLifecycleHook` for calls (docs/calendar-meetings.md "Calls").

use achilles_audit::AuditContext;
use achilles_message::{ConversationCloseReason, ConversationLifecycleHook, LifecycleHookError};
use sqlx::{PgConnection, Postgres, Row, Transaction};
use uuid::Uuid;

use super::end::end_call_in_tx;
use super::events::{
    RingStopReason, emit_call_ring_stopped, emit_call_updated_aggregate, emit_call_updated_targeted,
};
use super::queries::{
    CallRow, delete_all_meeting_tuples, delete_user_meeting_tuples, fetch_call_snapshot,
    fetch_participants, lock_live_call_by_conversation,
};
use super::types::{CallEndReason, CallParticipantState, CallScope, CallState};
use crate::admission::{AdmissionWrite, write_admission};
use crate::error::MeetingError;
use crate::presence::{ReapClock, any_connected, restart_empty_timer};
use crate::queries::schedule_remove_participant;
use crate::types::{AdmissionState, MeetingStatus};

/// The calls implementation of [`ConversationLifecycleHook`].
#[derive(Clone, Copy, Debug, Default)]
pub struct CallsLifecycleHook;

fn map_err(err: MeetingError) -> LifecycleHookError {
    let retry = match &err {
        MeetingError::Internal { retry, .. } => *retry,
        _ => achilles_core::error::RetryClass::Refused,
    };
    LifecycleHookError {
        cause: err.to_string(),
        retry,
    }
}

fn map_sqlx(err: sqlx::Error) -> LifecycleHookError {
    LifecycleHookError {
        cause: err.to_string(),
        retry: achilles_db::retry_class(&err),
    }
}

impl ConversationLifecycleHook for CallsLifecycleHook {
    fn member_left<'a, 'c>(
        &'a self,
        tx: &'a mut Transaction<'c, Postgres>,
        audit: &'a AuditContext,
        conversation_id: Uuid,
        org_id: Uuid,
        user_id: Uuid,
    ) -> achilles_auth::BoxFuture<'a, Result<(), LifecycleHookError>>
    where
        'c: 'a,
    {
        Box::pin(
            async move { handle_member_left(tx, audit, conversation_id, org_id, user_id).await },
        )
    }

    fn conversation_closed<'a, 'c>(
        &'a self,
        tx: &'a mut Transaction<'c, Postgres>,
        audit: &'a AuditContext,
        conversation_id: Uuid,
        reason: ConversationCloseReason,
        departed: Option<(Uuid, Uuid)>,
    ) -> achilles_auth::BoxFuture<'a, Result<(), LifecycleHookError>>
    where
        'c: 'a,
    {
        Box::pin(async move {
            handle_conversation_closed(tx, audit, conversation_id, reason, departed).await
        })
    }
}

pub(super) async fn handle_member_left(
    conn: &mut PgConnection,
    audit: &AuditContext,
    conversation_id: Uuid,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<(), LifecycleHookError> {
    let Some(call) = lock_live_call_by_conversation(conn, conversation_id)
        .await
        .map_err(map_err)?
    else {
        return Ok(());
    };

    // Plain reads: the rows are locked again in `meetings` before
    // `meeting_participants` order inside `revoke_meeting_access`.
    let cp_row = sqlx::query(
        "SELECT id, state FROM call_participants \
         WHERE call_id = $1 AND org_id = $2 AND user_id = $3",
    )
    .bind(call.id)
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(map_sqlx)?;

    let mp_row = sqlx::query(
        "SELECT id, admission_state, (connected_at IS NOT NULL) AS was_connected \
         FROM meeting_participants \
         WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3",
    )
    .bind(call.meeting_id)
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(map_sqlx)?;

    let has_active_cp = cp_row
        .as_ref()
        .and_then(|r| r.try_get::<String, _>("state").ok())
        .is_some_and(|s| s != CallParticipantState::Revoked.as_str());
    let has_active_mp = mp_row.as_ref().is_some_and(|r| {
        let adm: String = r.try_get("admission_state").unwrap_or_default();
        let conn_flag: bool = r.try_get("was_connected").unwrap_or(false);
        adm != "rejected" || conn_flag
    });

    if !has_active_cp && !has_active_mp {
        return Ok(());
    }

    revoke_call_participant(conn, &call, org_id, user_id, cp_row.as_ref())
        .await
        .map_err(map_err)?;

    let end_reason = match call.state {
        CallState::Ringing => {
            if call.scope == CallScope::Direct {
                Some(CallEndReason::Cancelled)
            } else {
                let any_joined: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM call_participants WHERE call_id = $1 AND state = 'joined')",
                )
                .bind(call.id)
                .fetch_one(&mut *conn)
                .await
                .map_err(map_sqlx)?;
                let any_ringing: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM call_participants WHERE call_id = $1 AND state = 'ringing')",
                )
                .bind(call.id)
                .fetch_one(&mut *conn)
                .await
                .map_err(map_sqlx)?;
                if !any_joined || !any_ringing {
                    Some(CallEndReason::Cancelled)
                } else {
                    None
                }
            }
        }
        CallState::Active => {
            if call.scope == CallScope::Direct {
                Some(CallEndReason::Completed)
            } else {
                let any_joined: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM call_participants WHERE call_id = $1 AND state = 'joined')",
                )
                .bind(call.id)
                .fetch_one(&mut *conn)
                .await
                .map_err(map_sqlx)?;
                if !any_joined {
                    Some(CallEndReason::Completed)
                } else {
                    None
                }
            }
        }
        CallState::Ended => None,
    };

    let call_will_end = end_reason.is_some();
    revoke_meeting_access(conn, audit, &call, org_id, user_id, call_will_end)
        .await
        .map_err(map_err)?;

    let snapshot = if let Some(reason) = end_reason {
        end_call_in_tx(conn, call.id, reason, true)
            .await
            .map_err(map_err)?
    } else {
        let snap = fetch_call_snapshot(conn, call.id).await.map_err(map_err)?;
        emit_call_updated_aggregate(conn, call.conv_org_id, call.conversation_id, &snap)
            .await
            .map_err(map_err)?;
        snap
    };

    emit_call_updated_targeted(conn, call.conversation_id, org_id, user_id, &snapshot)
        .await
        .map_err(map_err)?;

    Ok(())
}

async fn handle_conversation_closed(
    tx: &mut Transaction<'_, Postgres>,
    audit: &AuditContext,
    conversation_id: Uuid,
    reason: ConversationCloseReason,
    departed: Option<(Uuid, Uuid)>,
) -> Result<(), LifecycleHookError> {
    let Some(call) = lock_live_call_by_conversation(tx, conversation_id)
        .await
        .map_err(map_err)?
    else {
        return Ok(());
    };

    if let Some((dep_org_id, dep_user_id)) = departed {
        let cp_row = sqlx::query(
            "SELECT id, state FROM call_participants \
             WHERE call_id = $1 AND org_id = $2 AND user_id = $3 \
             FOR UPDATE",
        )
        .bind(call.id)
        .bind(dep_org_id)
        .bind(dep_user_id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(map_sqlx)?;

        revoke_call_participant(tx, &call, dep_org_id, dep_user_id, cp_row.as_ref())
            .await
            .map_err(map_err)?;
        revoke_meeting_access(tx, audit, &call, dep_org_id, dep_user_id, true)
            .await
            .map_err(map_err)?;
    }

    let emit_aggregate = reason == ConversationCloseReason::Archived;
    let snapshot = end_call_in_tx(
        tx,
        call.id,
        CallEndReason::ConversationClosed,
        emit_aggregate,
    )
    .await
    .map_err(map_err)?;

    if let Some((dep_org_id, dep_user_id)) = departed {
        emit_call_updated_targeted(tx, call.conversation_id, dep_org_id, dep_user_id, &snapshot)
            .await
            .map_err(map_err)?;
    }

    if reason == ConversationCloseReason::Dissolved {
        delete_all_meeting_tuples(tx, call.meeting_id, audit)
            .await
            .map_err(map_err)?;
        let participants = fetch_participants(&mut **tx, call.id, call.initiator_user_id)
            .await
            .map_err(map_err)?;
        for participant in &participants {
            if participant.state != CallParticipantState::Revoked {
                emit_call_updated_targeted(
                    tx,
                    call.conversation_id,
                    participant.org_id,
                    participant.user_id,
                    &snapshot,
                )
                .await
                .map_err(map_err)?;
            }
        }
    }

    Ok(())
}

pub(super) async fn revoke_call_participant(
    conn: &mut PgConnection,
    call: &CallRow,
    org_id: Uuid,
    user_id: Uuid,
    cp_row: Option<&sqlx::postgres::PgRow>,
) -> Result<(), MeetingError> {
    let Some(cp) = cp_row else {
        return Ok(());
    };
    let cp_id: Uuid = cp.try_get("id")?;
    let state_str: String = cp.try_get("state")?;
    if state_str == CallParticipantState::Revoked.as_str() {
        return Ok(());
    }
    let was_joined = state_str == CallParticipantState::Joined.as_str();
    let was_ringing = state_str == CallParticipantState::Ringing.as_str();

    sqlx::query(
        "UPDATE call_participants \
         SET state = 'revoked', \
             left_at = CASE WHEN $2 THEN COALESCE(left_at, now()) ELSE left_at END, \
             updated_at = now() \
         WHERE id = $1",
    )
    .bind(cp_id)
    .bind(was_joined)
    .execute(&mut *conn)
    .await?;

    if was_ringing {
        emit_call_ring_stopped(
            conn,
            org_id,
            call.conversation_id,
            call.id,
            user_id,
            RingStopReason::Revoked,
            None,
        )
        .await?;
    }

    Ok(())
}

pub(super) async fn revoke_meeting_access(
    conn: &mut PgConnection,
    audit: &AuditContext,
    call: &CallRow,
    org_id: Uuid,
    user_id: Uuid,
    call_will_end: bool,
) -> Result<(), MeetingError> {
    delete_user_meeting_tuples(conn, org_id, call.meeting_id, user_id, audit).await?;

    let m_row = sqlx::query(
        "SELECT host_org_id, status, livekit_room_name, reap_epoch, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms, \
                trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms \
         FROM meetings WHERE id = $1 FOR UPDATE",
    )
    .bind(call.meeting_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(m_row) = m_row else {
        return Ok(());
    };
    let host_org_id: Uuid = m_row.try_get("host_org_id")?;
    let status: String = m_row.try_get("status")?;
    let room_name: String = m_row.try_get("livekit_room_name")?;
    let reap_epoch: i32 = m_row.try_get("reap_epoch")?;
    let now_ms: i64 = m_row.try_get("now_ms")?;
    let started_at_ms: Option<i64> = m_row.try_get("started_at_ms")?;

    let mp_row = sqlx::query(
        "SELECT id, (connected_at IS NOT NULL) AS was_connected \
         FROM meeting_participants \
         WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3 \
         FOR UPDATE",
    )
    .bind(call.meeting_id)
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(mp_row) = mp_row else {
        return Ok(());
    };
    let mp_id: Uuid = mp_row.try_get("id")?;
    let was_connected: bool = mp_row.try_get("was_connected")?;

    if status == MeetingStatus::Live.as_str() {
        write_admission(
            conn,
            call.meeting_id,
            AdmissionWrite::Row {
                participant_id: mp_id,
                state: AdmissionState::Rejected,
                disconnect: true,
            },
        )
        .await?;

        if !call_will_end {
            if was_connected && !any_connected(conn, call.meeting_id).await? {
                let clock = ReapClock {
                    host_org_id,
                    reap_epoch,
                    now_ms,
                    started_at_ms,
                };
                restart_empty_timer(conn, call.meeting_id, &clock).await?;
            }
            let identity = mp_id.hyphenated().to_string();
            schedule_remove_participant(
                conn,
                call.meeting_id,
                host_org_id,
                &room_name,
                &identity,
                false,
            )
            .await?;
        }
    } else {
        write_admission(
            conn,
            call.meeting_id,
            AdmissionWrite::Row {
                participant_id: mp_id,
                state: AdmissionState::Rejected,
                disconnect: false,
            },
        )
        .await?;
    }

    Ok(())
}
