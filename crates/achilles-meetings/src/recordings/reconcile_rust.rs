//! The part of the comparing pass that looks after `rust` recordings. It reads and writes
//! PostgreSQL only and never calls the Egress plane.

use std::collections::HashMap;
use std::time::Duration;

use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::decide_rust::{
    CaptureJob, CaptureState, ComposeJob, LapsedLease, RustAction, decide_rust,
};
use super::reconcile::{ReconcileReport, RecordingReconcileDeps};
use super::transitions::{close_capture, close_overdue_compose, lock_recording, to_stopping};
use crate::error::MeetingError;

/// What one pass tells the next: the capture leases it saw lapsed, by recording. It lives in the
/// comparing loop and nowhere else, so a server that starts begins without it.
#[derive(Debug, Default)]
pub struct ReconcileMemory {
    lapsed: HashMap<Uuid, LapsedLease>,
}

impl ReconcileMemory {
    /// Moves every sighting into the past, so that a test need not wait between two passes.
    #[doc(hidden)]
    pub fn backdate(&mut self, by: Duration) {
        let by_ms = i64::try_from(by.as_millis()).unwrap_or(i64::MAX);
        for lapsed in self.lapsed.values_mut() {
            lapsed.first_seen_ms = lapsed.first_seen_ms.saturating_sub(by_ms);
        }
    }
}

/// The `composing` recordings whose compose deadline has passed. They are not active, so the
/// select of the active rows does not return them.
pub(super) async fn overdue_composing(pool: &PgPool) -> Result<Vec<Uuid>, MeetingError> {
    let ids = sqlx::query_scalar(
        "SELECT r.id \
         FROM meeting_recordings r \
         JOIN meeting_recording_jobs j ON j.recording_id = r.id AND j.kind = 'compose' \
         WHERE r.status = 'composing' \
           AND r.recorder_backend = 'rust' \
           AND j.deadline_at <= now() \
         ORDER BY j.deadline_at ASC, r.id ASC",
    )
    .fetch_all(pool)
    .await?;
    Ok(ids)
}

/// Decides and applies one `rust` row. `seen_before` is what the pass right before this one
/// remembered. What this pass saw goes into `memory`, but only once it is committed: a row whose
/// pass fails starts again.
pub(super) async fn reconcile_rust_row(
    deps: &RecordingReconcileDeps,
    recording_id: Uuid,
    seen_before: &ReconcileMemory,
    memory: &mut ReconcileMemory,
    report: &mut ReconcileReport,
) {
    let seen = seen_before.lapsed.get(&recording_id).copied();
    match apply_rust_decision(&deps.pool, recording_id, seen).await {
        Ok((updated, remember)) => {
            if let Some(lapsed) = remember {
                memory.lapsed.insert(recording_id, lapsed);
            }
            if updated {
                report.active_updated += 1;
                deps.wakes.wake_outbox();
            }
        }
        Err(err) => {
            tracing::warn!(
                recording_id = %recording_id,
                error = %err,
                "recording reconcile decision failed"
            );
            report.active_errors += 1;
        }
    }
}

async fn apply_rust_decision(
    pool: &PgPool,
    recording_id: Uuid,
    seen_before: Option<LapsedLease>,
) -> Result<(bool, Option<LapsedLease>), MeetingError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let Some(locked) = lock_recording(&mut tx, recording_id).await? else {
        tx.commit().await?;
        return Ok((false, None));
    };
    let (capture, compose) = lock_jobs(&mut tx, recording_id).await?;
    let decision = decide_rust(
        &locked.row,
        capture.as_ref(),
        compose.as_ref(),
        locked.meeting_is_live_in_room,
        locked.now_ms,
        seen_before,
    );
    let updated = match decision.action {
        RustAction::None => false,
        RustAction::ToStopping { reason } => to_stopping(&mut tx, recording_id, reason).await?,
        RustAction::CloseCapture { reason, rule } => {
            close_capture(&mut tx, recording_id, reason, rule).await?
        }
        RustAction::CloseCompose => close_overdue_compose(&mut tx, recording_id).await?,
    };
    tx.commit().await?;
    if updated {
        tracing::info!(
            recording_id = %recording_id,
            from = locked.row.status.as_str(),
            action = ?decision.action,
            "recording reconcile moved a recording"
        );
    }
    Ok((updated, decision.remember))
}

/// Locks the job rows, after the recording, so that no worker renews between the decision and its
/// write.
async fn lock_jobs(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<(Option<CaptureJob>, Option<ComposeJob>), MeetingError> {
    let rows = sqlx::query(
        "SELECT kind, status, fence, \
                trunc(extract(epoch FROM lease_until) * 1000)::bigint AS lease_until_ms, \
                trunc(extract(epoch FROM deadline_at) * 1000)::bigint AS deadline_ms \
         FROM meeting_recording_jobs \
         WHERE recording_id = $1 \
         ORDER BY kind \
         FOR UPDATE",
    )
    .bind(recording_id)
    .fetch_all(&mut *conn)
    .await?;

    let (mut capture, mut compose) = (None, None);
    for row in rows {
        let kind: String = row.try_get("kind")?;
        if kind == "compose" {
            compose = Some(ComposeJob {
                deadline_ms: row.try_get("deadline_ms")?,
            });
            continue;
        }
        let status: String = row.try_get("status")?;
        let lease_until_ms: Option<i64> = row.try_get("lease_until_ms")?;
        capture = Some(CaptureJob {
            fence: row.try_get("fence")?,
            state: match (status.as_str(), lease_until_ms) {
                ("queued", _) => CaptureState::Queued,
                ("running", Some(lease_until_ms)) => CaptureState::Running { lease_until_ms },
                _ => CaptureState::Closed,
            },
        });
    }
    Ok((capture, compose))
}
