//! Membership hook that evicts deactivated org members from live meetings and schedules
//! call cleanup.

use std::sync::Arc;

use achilles_auth::{BoxFuture, MembershipHook, MembershipHookError};
use sqlx::{PgConnection, Row};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::calls::closers::schedule_member_deactivated;
use crate::error::MeetingError;
use crate::presence::{ReapClock, any_connected, restart_empty_timer};
use crate::queries::schedule_remove_participant;

/// Evicts connected participants from live meetings and schedules `calls.member_deactivated`
/// when their org membership is deactivated.
#[derive(Clone, Debug, Default)]
pub struct MeetingsMembershipHook {
    wake: Option<Arc<Notify>>,
}

impl MeetingsMembershipHook {
    /// A hook that wakes the job sweeper waiting on `wake` after each committed deactivation.
    #[must_use]
    pub fn with_wake(wake: Arc<Notify>) -> Self {
        Self { wake: Some(wake) }
    }
}

impl MembershipHook for MeetingsMembershipHook {
    fn membership_changed<'a>(
        &'a self,
        tx: &'a mut PgConnection,
        org_id: Uuid,
        user_id: Uuid,
        is_active: bool,
    ) -> BoxFuture<'a, Result<(), MembershipHookError>> {
        Box::pin(async move {
            if is_active {
                return Ok(());
            }
            evict_deactivated_member(tx, org_id, user_id)
                .await
                .map_err(|err| MembershipHookError(err.to_string()))?;
            schedule_member_deactivated(tx, org_id, user_id)
                .await
                .map_err(|err| MembershipHookError(err.to_string()))
        })
    }

    fn committed(&self) {
        if let Some(wake) = &self.wake {
            wake.notify_one();
        }
    }
}

async fn evict_deactivated_member(
    tx: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<(), MeetingError> {
    let meeting_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT m.id \
         FROM meetings m \
         JOIN meeting_participants mp ON mp.meeting_id = m.id \
         WHERE mp.participant_org_id = $1 \
           AND mp.user_id = $2 \
           AND mp.connected_at IS NOT NULL \
           AND m.status = 'live' \
         ORDER BY m.id ASC",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_all(&mut *tx)
    .await?;

    for meeting_id in meeting_ids {
        let m_row = sqlx::query(
            "SELECT host_org_id, status, livekit_room_name, reap_epoch, \
                    trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms, \
                    trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms \
             FROM meetings \
             WHERE id = $1 \
             FOR UPDATE",
        )
        .bind(meeting_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(m_row) = m_row else {
            continue;
        };
        let host_org_id: Uuid = m_row.try_get("host_org_id")?;
        let status: String = m_row.try_get("status")?;
        let room_name: String = m_row.try_get("livekit_room_name")?;
        let old_epoch: i32 = m_row.try_get("reap_epoch")?;
        let now_ms: i64 = m_row.try_get("now_ms")?;
        let started_at_ms: Option<i64> = m_row.try_get("started_at_ms")?;

        if status != "live" {
            continue;
        }

        let p_row = sqlx::query(
            "SELECT id \
             FROM meeting_participants \
             WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3 \
             FOR UPDATE",
        )
        .bind(meeting_id)
        .bind(org_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(p_row) = p_row else {
            continue;
        };
        let participant_id: Uuid = p_row.try_get("id")?;
        let cleared = sqlx::query(
            "UPDATE meeting_participants \
             SET livekit_sid = NULL, connected_at = NULL, updated_at = now() \
             WHERE id = $1 AND connected_at IS NOT NULL",
        )
        .bind(participant_id)
        .execute(&mut *tx)
        .await?;

        if cleared.rows_affected() == 0 {
            continue;
        }

        if !any_connected(tx, meeting_id).await? {
            let clock = ReapClock {
                host_org_id,
                reap_epoch: old_epoch,
                now_ms,
                started_at_ms,
            };
            restart_empty_timer(tx, meeting_id, &clock).await?;
        }

        let identity = participant_id.hyphenated().to_string();
        schedule_remove_participant(tx, meeting_id, host_org_id, &room_name, &identity, false)
            .await?;
    }

    Ok(())
}
