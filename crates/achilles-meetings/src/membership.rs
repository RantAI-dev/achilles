//! Membership hook that evicts deactivated org members from live meetings.

use achilles_auth::{BoxFuture, MembershipHook, MembershipHookError};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::error::MeetingError;
use crate::queries::{EMPTY_REAP_MS, MAX_DURATION_MS, schedule_reap, schedule_remove_participant};

/// Evicts connected participants from live meetings when their org membership is deactivated.
#[derive(Clone, Copy, Debug, Default)]
pub struct MeetingsMembershipHook;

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
                .map_err(|err| MembershipHookError(err.to_string()))
        })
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

        let any_connected: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 FROM meeting_participants \
                 WHERE meeting_id = $1 AND connected_at IS NOT NULL \
             )",
        )
        .bind(meeting_id)
        .fetch_one(&mut *tx)
        .await?;

        if !any_connected {
            let new_epoch = old_epoch.saturating_add(1);
            sqlx::query(
                "UPDATE meetings \
                 SET empty_since = now(), reap_epoch = $2, updated_at = now() \
                 WHERE id = $1",
            )
            .bind(meeting_id)
            .bind(new_epoch)
            .execute(&mut *tx)
            .await?;

            let started_ms = started_at_ms.ok_or_else(|| {
                MeetingError::Internal("live meeting missing started_at".to_owned())
            })?;
            let deadline_ms = now_ms
                .saturating_add(EMPTY_REAP_MS)
                .min(started_ms.saturating_add(MAX_DURATION_MS));
            schedule_reap(
                tx,
                meeting_id,
                host_org_id,
                old_epoch,
                new_epoch,
                deadline_ms,
            )
            .await?;
        }

        let identity = participant_id.hyphenated().to_string();
        schedule_remove_participant(tx, meeting_id, host_org_id, &room_name, &identity).await?;
    }

    Ok(())
}
