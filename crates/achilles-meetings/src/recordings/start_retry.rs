//! The one start retry for a recording whose first Egress job failed before it became active.
//! The comparing pass claims the retry under the row lock, issues the Egress start outside any
//! transaction (as it does every Egress call), and records the answer under a new lock.

use sqlx::PgPool;
use uuid::Uuid;

use super::service::{RecordingWakes, StartAnswer};
use super::transitions::{
    ReasonRule, lock_recording, replace_retry_egress_id, to_failed, to_stopping,
};
use super::types::{RecordingEndReason, RecordingStatus};
use crate::error::MeetingError;

/// A retry the comparing pass claimed in its transaction and must now issue.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StartRetry {
    pub recording_id: Uuid,
    pub room_name: String,
    pub storage_key: String,
    /// The failed job the row still names; the retry's job replaces it.
    pub failed_egress_id: String,
}

/// Records the answer to a retry's Egress start under the row lock.
///
/// Returns `Some(egress_id)` when the start produced a job that the row no longer wants, because
/// the host stopped the recording meanwhile. The caller stops that job.
pub(crate) async fn finish_start_retry(
    pool: &PgPool,
    wakes: &RecordingWakes,
    retry: &StartRetry,
    answer: StartAnswer,
) -> Result<Option<String>, MeetingError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let locked = lock_recording(&mut tx, retry.recording_id).await?;
    // Only a row that is still starting on the failed job takes the retry's answer.
    let still_waiting = locked.is_some_and(|l| {
        l.row.status == RecordingStatus::Starting
            && l.row.egress_id.as_deref() == Some(retry.failed_egress_id.as_str())
    });
    match answer {
        StartAnswer::Job(job) => {
            let bound = still_waiting
                && replace_retry_egress_id(
                    &mut tx,
                    retry.recording_id,
                    &retry.failed_egress_id,
                    &job.egress_id,
                )
                .await?;
            tx.commit().await?;
            if bound {
                // The next pass sees the retry's job: active, or failed again.
                wakes.wake_reconcile();
                return Ok(None);
            }
            Ok(Some(job.egress_id))
        }
        StartAnswer::CertainRefusal(_) => {
            let changed = still_waiting
                && to_failed(
                    &mut tx,
                    retry.recording_id,
                    RecordingEndReason::StartFailed,
                    ReasonRule::KeepFirst,
                )
                .await?;
            tx.commit().await?;
            if changed {
                wakes.wake_outbox();
            }
            Ok(None)
        }
        StartAnswer::Ambiguous(_) => {
            // The start may have produced a job that nothing names yet, so the recording stops and
            // the comparing pass settles it, as it does an ambiguous first start.
            let changed = still_waiting
                && to_stopping(
                    &mut tx,
                    retry.recording_id,
                    RecordingEndReason::StartTimeout,
                )
                .await?;
            tx.commit().await?;
            if changed {
                wakes.wake_outbox();
            }
            wakes.wake_reconcile();
            Ok(None)
        }
    }
}
