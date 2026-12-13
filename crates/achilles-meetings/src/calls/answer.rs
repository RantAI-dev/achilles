//! `accept`, `decline`, `cancel`, and `leave` transitions (docs/calendar-meetings.md "Calls").

use sqlx::{PgConnection, Postgres, Row, Transaction};
use uuid::Uuid;

use super::CallService;
use super::end::end_call_in_tx;
use super::events::{RingStopReason, emit_call_ring_stopped, emit_call_updated_aggregate};
use super::queries::{
    CallRow, bump_idle_epoch_and_schedule, cancel_ring_timeout, check_ext_dm_pair,
    conversation_is_ext_dm, fetch_call_for_viewer, fetch_call_snapshot, is_conversation_member,
    lock_call_by_id, lock_counter, write_participant_tuple,
};
use super::types::{Call, CallEndReason, CallParticipantState, CallScope, CallState};
use crate::caller::Caller;
use crate::error::MeetingError;
use crate::presence::{ReapClock, any_connected, restart_empty_timer};
use crate::queries::schedule_remove_participant;
use crate::types::MeetingStatus;

impl CallService {
    /// `POST /v1/calls/{id}/accept`.
    pub async fn accept(
        &self,
        caller: &Caller,
        call_id: Uuid,
        client_id: Uuid,
    ) -> Result<Call, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        if client_id.is_nil() {
            return Err(MeetingError::field(
                "/clientId",
                "required",
                "clientId is required.",
            ));
        }

        let conv_id = pre_read_call_conversation(&self.pool, call_id).await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        lock_counter(&mut tx, conv_id).await?;
        // The pair check takes its locks before any call row (calls lock order); a non-member
        // gets 404 first, as from `lock_and_check_call`.
        if !is_conversation_member(&mut *tx, conv_id, caller.org_id, caller.user_id).await? {
            return Err(MeetingError::NotFound);
        }
        if conversation_is_ext_dm(&mut tx, conv_id).await? {
            check_ext_dm_pair(&mut tx, conv_id, caller.org_id, caller.user_id).await?;
        }
        let call = lock_and_check_call(&mut tx, call_id, caller).await?;

        let (result, emitted) = accept_in_tx(&mut tx, caller, &call, client_id).await?;
        tx.commit().await?;
        if emitted {
            self.notify.notify_one();
        }
        Ok(result)
    }

    /// `POST /v1/calls/{id}/decline`.
    pub async fn decline(&self, caller: &Caller, call_id: Uuid) -> Result<Call, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        let conv_id = pre_read_call_conversation(&self.pool, call_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        lock_counter(&mut tx, conv_id).await?;
        let call = lock_and_check_call(&mut tx, call_id, caller).await?;

        if call.state == CallState::Ended {
            return Err(MeetingError::CallEnded);
        }

        let p_row = sqlx::query(
            "SELECT id, state FROM call_participants \
             WHERE call_id = $1 AND org_id = $2 AND user_id = $3 \
             FOR UPDATE",
        )
        .bind(call.id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(p_row) = p_row else {
            return Err(MeetingError::CallNotRinging);
        };
        let participant_row_id: Uuid = p_row.try_get("id")?;
        let state_str: String = p_row.try_get("state")?;
        let state = CallParticipantState::parse(&state_str)
            .ok_or_else(|| MeetingError::Internal(format!("unknown state: {state_str}")))?;

        if state == CallParticipantState::Declined {
            let view =
                fetch_call_for_viewer(&mut tx, call.id, caller.org_id, caller.user_id).await?;
            tx.commit().await?;
            return Ok(view);
        }
        if state != CallParticipantState::Ringing {
            return Err(MeetingError::CallNotRinging);
        }

        sqlx::query(
            "UPDATE call_participants SET state = 'declined', updated_at = now() WHERE id = $1",
        )
        .bind(participant_row_id)
        .execute(&mut *tx)
        .await?;

        emit_call_ring_stopped(
            &mut tx,
            caller.org_id,
            call.conversation_id,
            call.id,
            caller.user_id,
            RingStopReason::Declined,
            None,
        )
        .await?;

        let any_still_ringing: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM call_participants WHERE call_id = $1 AND state = 'ringing')",
        )
        .bind(call.id)
        .fetch_one(&mut *tx)
        .await?;

        if call.state == CallState::Ringing && !any_still_ringing {
            end_call_in_tx(&mut tx, call.id, CallEndReason::Declined, true).await?;
            sqlx::query(
                "UPDATE meeting_participants \
                 SET admission_state = 'rejected', updated_at = now() \
                 WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3",
            )
            .bind(call.meeting_id)
            .bind(caller.org_id)
            .bind(caller.user_id)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
                .bind(call.meeting_id)
                .fetch_optional(&mut *tx)
                .await?;
            sqlx::query(
                "UPDATE meeting_participants \
                 SET admission_state = 'rejected', updated_at = now() \
                 WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3",
            )
            .bind(call.meeting_id)
            .bind(caller.org_id)
            .bind(caller.user_id)
            .execute(&mut *tx)
            .await?;

            let snapshot = fetch_call_snapshot(&mut tx, call.id).await?;
            emit_call_updated_aggregate(&mut tx, call.conv_org_id, call.conversation_id, &snapshot)
                .await?;
        }

        let view = fetch_call_for_viewer(&mut tx, call.id, caller.org_id, caller.user_id).await?;
        tx.commit().await?;
        self.notify.notify_one();
        Ok(view)
    }

    /// `POST /v1/calls/{id}/cancel`.
    pub async fn cancel(&self, caller: &Caller, call_id: Uuid) -> Result<Call, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        let conv_id = pre_read_call_conversation(&self.pool, call_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        lock_counter(&mut tx, conv_id).await?;
        let call = lock_and_check_call(&mut tx, call_id, caller).await?;

        if (call.org_id, call.initiator_user_id) != (caller.org_id, caller.user_id) {
            return Err(MeetingError::PermissionDenied);
        }
        match call.state {
            CallState::Ended => return Err(MeetingError::CallEnded),
            CallState::Active => return Err(MeetingError::CallNotRinging),
            CallState::Ringing => {}
        }

        end_call_in_tx(&mut tx, call.id, CallEndReason::Cancelled, true).await?;
        let view = fetch_call_for_viewer(&mut tx, call.id, caller.org_id, caller.user_id).await?;
        tx.commit().await?;
        self.notify.notify_one();
        Ok(view)
    }

    /// `POST /v1/calls/{id}/leave`.
    pub async fn leave(&self, caller: &Caller, call_id: Uuid) -> Result<Call, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        let conv_id = pre_read_call_conversation(&self.pool, call_id).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        lock_counter(&mut tx, conv_id).await?;
        let call = lock_and_check_call(&mut tx, call_id, caller).await?;

        if call.state == CallState::Ended {
            let view =
                fetch_call_for_viewer(&mut tx, call.id, caller.org_id, caller.user_id).await?;
            tx.commit().await?;
            return Ok(view);
        }

        let p_row = sqlx::query(
            "SELECT id, state FROM call_participants \
             WHERE call_id = $1 AND org_id = $2 AND user_id = $3 \
             FOR UPDATE",
        )
        .bind(call.id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(p_row) = p_row else {
            let view =
                fetch_call_for_viewer(&mut tx, call.id, caller.org_id, caller.user_id).await?;
            tx.commit().await?;
            return Ok(view);
        };
        let participant_row_id: Uuid = p_row.try_get("id")?;
        let state_str: String = p_row.try_get("state")?;
        if state_str != CallParticipantState::Joined.as_str() {
            let view =
                fetch_call_for_viewer(&mut tx, call.id, caller.org_id, caller.user_id).await?;
            tx.commit().await?;
            return Ok(view);
        }

        sqlx::query(
            "UPDATE call_participants \
             SET state = 'left', left_at = now(), updated_at = now() \
             WHERE id = $1",
        )
        .bind(participant_row_id)
        .execute(&mut *tx)
        .await?;

        let end_reason = if (caller.org_id, caller.user_id) == (call.org_id, call.initiator_user_id)
            && call.state == CallState::Ringing
        {
            Some(CallEndReason::Cancelled)
        } else if call.scope == CallScope::Direct && call.state == CallState::Active {
            Some(CallEndReason::Completed)
        } else if call.scope == CallScope::Group {
            let any_joined: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM call_participants WHERE call_id = $1 AND state = 'joined')",
            )
            .bind(call.id)
            .fetch_one(&mut *tx)
            .await?;
            if !any_joined {
                Some(CallEndReason::Completed)
            } else {
                None
            }
        } else {
            None
        };

        if let Some(reason) = end_reason {
            end_call_in_tx(&mut tx, call.id, reason, true).await?;
            sqlx::query(
                "UPDATE meeting_participants \
                 SET admission_state = 'pending', updated_at = now() \
                 WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3",
            )
            .bind(call.meeting_id)
            .bind(caller.org_id)
            .bind(caller.user_id)
            .execute(&mut *tx)
            .await?;
        } else {
            let m_row = sqlx::query(
                "SELECT host_org_id, status, livekit_room_name, reap_epoch, \
                        trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms, \
                        trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms \
                 FROM meetings WHERE id = $1 FOR UPDATE",
            )
            .bind(call.meeting_id)
            .fetch_optional(&mut *tx)
            .await?;

            if let Some(m_row) = m_row {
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
                .bind(caller.org_id)
                .bind(caller.user_id)
                .fetch_optional(&mut *tx)
                .await?;

                if let Some(mp_row) = mp_row {
                    let mp_id: Uuid = mp_row.try_get("id")?;
                    let was_connected: bool = mp_row.try_get("was_connected")?;
                    if status == MeetingStatus::Live.as_str() {
                        sqlx::query(
                            "UPDATE meeting_participants \
                             SET admission_state = 'pending', livekit_sid = NULL, \
                                 connected_at = NULL, updated_at = now() \
                             WHERE id = $1",
                        )
                        .bind(mp_id)
                        .execute(&mut *tx)
                        .await?;

                        if was_connected && !any_connected(&mut tx, call.meeting_id).await? {
                            let clock = ReapClock {
                                host_org_id,
                                reap_epoch,
                                now_ms,
                                started_at_ms,
                            };
                            restart_empty_timer(&mut tx, call.meeting_id, &clock).await?;
                        }
                        let identity = mp_id.hyphenated().to_string();
                        schedule_remove_participant(
                            &mut tx,
                            call.meeting_id,
                            host_org_id,
                            &room_name,
                            &identity,
                            true,
                        )
                        .await?;
                    } else {
                        sqlx::query(
                            "UPDATE meeting_participants \
                             SET admission_state = 'pending', updated_at = now() \
                             WHERE id = $1",
                        )
                        .bind(mp_id)
                        .execute(&mut *tx)
                        .await?;
                    }
                }
            }

            let snapshot = fetch_call_snapshot(&mut tx, call.id).await?;
            emit_call_updated_aggregate(&mut tx, call.conv_org_id, call.conversation_id, &snapshot)
                .await?;
        }

        let view = fetch_call_for_viewer(&mut tx, call.id, caller.org_id, caller.user_id).await?;
        tx.commit().await?;
        self.notify.notify_one();
        Ok(view)
    }
}

pub(crate) async fn accept_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    caller: &Caller,
    call: &CallRow,
    client_id: Uuid,
) -> Result<(Call, bool), MeetingError> {
    if call.state == CallState::Ended {
        return Err(MeetingError::CallEnded);
    }

    let p_row = sqlx::query(
        "SELECT id, state, answered_client_id \
         FROM call_participants \
         WHERE call_id = $1 AND org_id = $2 AND user_id = $3 \
         FOR UPDATE",
    )
    .bind(call.id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .fetch_optional(&mut **tx)
    .await?;

    let mut was_ringing = false;
    if let Some(row) = p_row {
        let row_id: Uuid = row.try_get("id")?;
        let state_str: String = row.try_get("state")?;
        let answered_client_id: Option<Uuid> = row.try_get("answered_client_id")?;
        if state_str == CallParticipantState::Joined.as_str() {
            if answered_client_id == Some(client_id) {
                let view =
                    fetch_call_for_viewer(tx, call.id, caller.org_id, caller.user_id).await?;
                return Ok((view, false));
            }
            return Err(MeetingError::CallAlreadyAnswered);
        }
        was_ringing = state_str == CallParticipantState::Ringing.as_str();
        sqlx::query(
            "UPDATE call_participants \
             SET state = 'joined', answered_client_id = $2, joined_at = now(), \
                 left_at = NULL, updated_at = now() \
             WHERE id = $1",
        )
        .bind(row_id)
        .bind(client_id)
        .execute(&mut **tx)
        .await?;
    } else {
        sqlx::query(
            "INSERT INTO call_participants \
             (id, call_id, org_id, user_id, state, is_silent, answered_client_id, joined_at) \
             VALUES ($1, $2, $3, $4, 'joined', false, $5, now())",
        )
        .bind(Uuid::now_v7())
        .bind(call.id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(client_id)
        .execute(&mut **tx)
        .await?;
    }

    if call.state == CallState::Ringing {
        sqlx::query(
            "UPDATE calls \
             SET state = 'active', answered_at = now(), updated_at = now() \
             WHERE id = $1",
        )
        .bind(call.id)
        .execute(&mut **tx)
        .await?;
        bump_idle_epoch_and_schedule(tx, call.id, call.org_id, call.idle_epoch, call.now_ms)
            .await?;
    }

    let any_still_ringing: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM call_participants WHERE call_id = $1 AND state = 'ringing')",
    )
    .bind(call.id)
    .fetch_one(&mut **tx)
    .await?;
    if !any_still_ringing {
        cancel_ring_timeout(tx, call.id, call.org_id).await?;
    }

    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(call.meeting_id)
        .fetch_optional(&mut **tx)
        .await?;

    sqlx::query(
        "INSERT INTO meeting_participants \
         (id, meeting_id, participant_org_id, user_id, role, admission_state) \
         VALUES ($1, $2, $3, $4, 'participant', 'admitted') \
         ON CONFLICT (meeting_id, participant_org_id, user_id) \
         DO UPDATE SET admission_state = 'admitted', updated_at = now()",
    )
    .bind(Uuid::now_v7())
    .bind(call.meeting_id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .execute(&mut **tx)
    .await?;

    let audit = caller.audit_context()?;
    write_participant_tuple(
        tx,
        caller.org_id,
        call.meeting_id,
        caller.user_id,
        caller.role,
        &audit,
    )
    .await?;

    if was_ringing {
        emit_call_ring_stopped(
            tx,
            caller.org_id,
            call.conversation_id,
            call.id,
            caller.user_id,
            RingStopReason::Answered,
            Some(client_id),
        )
        .await?;
    }

    let view = fetch_call_for_viewer(tx, call.id, caller.org_id, caller.user_id).await?;
    emit_call_updated_aggregate(tx, call.conv_org_id, call.conversation_id, &view.snapshot).await?;

    Ok((view, true))
}

async fn pre_read_call_conversation(
    pool: &sqlx::PgPool,
    call_id: Uuid,
) -> Result<Uuid, MeetingError> {
    let conv_id: Option<Uuid> =
        sqlx::query_scalar("SELECT conversation_id FROM calls WHERE id = $1")
            .bind(call_id)
            .fetch_optional(pool)
            .await?;
    conv_id.ok_or(MeetingError::NotFound)
}

async fn lock_and_check_call(
    conn: &mut PgConnection,
    call_id: Uuid,
    caller: &Caller,
) -> Result<CallRow, MeetingError> {
    let Some(call) = lock_call_by_id(conn, call_id).await? else {
        return Err(MeetingError::NotFound);
    };
    if !is_conversation_member(conn, call.conversation_id, caller.org_id, caller.user_id).await? {
        return Err(MeetingError::NotFound);
    }
    Ok(call)
}
