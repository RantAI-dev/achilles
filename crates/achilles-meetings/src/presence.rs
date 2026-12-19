//! Presence helpers shared by every path that disconnects someone from a live meeting: member
//! deactivation, kick, roster removal by the provisioner, and the LiveKit webhook.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::MeetingError;
use crate::queries::{EMPTY_REAP_MS, MAX_DURATION_MS, schedule_reap};

/// Whether anyone in `meeting_id` is connected now.
pub(crate) async fn any_connected(
    conn: &mut PgConnection,
    meeting_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM meeting_participants \
             WHERE meeting_id = $1 AND connected_at IS NOT NULL \
         )",
    )
    .bind(meeting_id)
    .fetch_one(&mut *conn)
    .await
}

/// The `meetings` row fields needed to restart the empty timer, read under `FOR UPDATE`.
pub(crate) struct ReapClock {
    pub host_org_id: Uuid,
    pub reap_epoch: i32,
    pub now_ms: i64,
    pub started_at_ms: Option<i64>,
}

/// Starts the 60 s empty timer of a live meeting whose last connected person just left: sets
/// `empty_since`, bumps `reap_epoch` and moves the reap job to the earlier of now + 60 s and the 12 h
/// cap. Call it with the meetings row locked, only after checking that nobody is connected.
pub(crate) async fn restart_empty_timer(
    conn: &mut PgConnection,
    meeting_id: Uuid,
    clock: &ReapClock,
) -> Result<(), MeetingError> {
    let new_epoch = clock.reap_epoch.saturating_add(1);
    sqlx::query(
        "UPDATE meetings \
         SET empty_since = now(), reap_epoch = $2, updated_at = now() \
         WHERE id = $1",
    )
    .bind(meeting_id)
    .bind(new_epoch)
    .execute(&mut *conn)
    .await?;

    let started_ms = clock.started_at_ms.ok_or_else(|| MeetingError::Internal {
        cause: "live meeting missing started_at".to_owned(),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    let deadline_ms = clock
        .now_ms
        .saturating_add(EMPTY_REAP_MS)
        .min(started_ms.saturating_add(MAX_DURATION_MS));
    schedule_reap(
        conn,
        meeting_id,
        clock.host_org_id,
        clock.reap_epoch,
        new_epoch,
        deadline_ms,
    )
    .await?;
    Ok(())
}
