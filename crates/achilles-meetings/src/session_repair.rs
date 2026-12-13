//! Startup repair pass that counts live sessions and writes missing records left by an older
//! server version running on the new schema between `migrate` and restart.

use std::time::Duration;

use sqlx::{PgPool, Row};
use tokio::sync::watch;
use uuid::Uuid;

use crate::error::MeetingError;
use crate::sessions::sync_running_session;

const REPAIR_RETRY_DELAY: Duration = Duration::from_secs(5);

/// Goes through every live meeting once and syncs it, retrying the ones that failed until all
/// are done or shutdown.
pub async fn run_session_repair(pool: PgPool, mut shutdown: watch::Receiver<bool>) {
    loop {
        if *shutdown.borrow() {
            return;
        }
        match repair_live_sessions_once(&pool).await {
            Ok(failed) if failed.is_empty() => return,
            Ok(_) => {}
            Err(err) => {
                tracing::warn!(error = %err, "session repair listing failed");
            }
        }
        tokio::select! {
            () = tokio::time::sleep(REPAIR_RETRY_DELAY) => {}
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
            }
        }
    }
}

/// One pass; returns the ids that failed. Public for the tests.
pub async fn repair_live_sessions_once(pool: &PgPool) -> Result<Vec<Uuid>, MeetingError> {
    let meeting_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM meetings WHERE status = 'live' AND kind <> 'call' ORDER BY id ASC",
    )
    .fetch_all(pool)
    .await?;

    let mut failed = Vec::new();
    for meeting_id in meeting_ids {
        if let Err(err) = repair_one_meeting(pool, meeting_id).await {
            tracing::warn!(
                meeting_id = %meeting_id,
                error = %err,
                "session repair failed for meeting"
            );
            failed.push(meeting_id);
        }
    }
    Ok(failed)
}

pub(crate) async fn repair_one_meeting(
    pool: &PgPool,
    meeting_id: Uuid,
) -> Result<(), MeetingError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let row = sqlx::query("SELECT status, kind FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(meeting_id)
        .fetch_optional(&mut *tx)
        .await?;
    if let Some(row) = row {
        let status: String = row.try_get("status")?;
        let kind: String = row.try_get("kind")?;
        if status == "live" && kind != "call" {
            sync_running_session(&mut tx, meeting_id).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}
