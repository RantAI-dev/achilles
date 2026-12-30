//! Startup repair pass that settles open scheduled meetings whose calendar event row no
//! longer exists in the same org (e.g., from team deletes before durable notices existed).

use std::sync::Arc;
use std::time::Duration;

use achilles_core::meetings::{
    CalendarNotice, KIND_CALENDAR_NOTICE, LeftoverMeeting, LeftoverMeetingFinder,
    LinkedMeetingReader, MeetingEnd, not_stored_dedupe_key,
};
use sqlx::{PgConnection, PgPool, Row};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::calendar_notice::{SettleOutcome, has_unfinished_notice, settle_on};
use crate::error::MeetingError;

const REPAIR_RETRY_DELAY: Duration = Duration::from_secs(5);
const REPAIR_BATCH_LIMIT: i64 = 50;

/// Result of one leftover-meeting repair pass.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LeftoverRepairReport {
    pub repaired: usize,
    pub failed: Vec<Uuid>,
    pub stopped: bool,
}

/// Finds and settles all leftover meetings in batches until a pass finishes with no failures
/// or `shutdown` is set.
pub async fn run_leftover_repair(
    pool: PgPool,
    finder: Arc<dyn LeftoverMeetingFinder>,
    reader: Arc<dyn LinkedMeetingReader<PgConnection>>,
    outbox_wake: Option<Arc<Notify>>,
    shutdown: watch::Receiver<bool>,
) {
    run_leftover_repair_every(
        pool,
        finder,
        reader,
        outbox_wake,
        REPAIR_RETRY_DELAY,
        REPAIR_BATCH_LIMIT,
        shutdown,
    )
    .await;
}

/// [`run_leftover_repair`] with configurable retry delay and batch size, for tests.
pub async fn run_leftover_repair_every(
    pool: PgPool,
    finder: Arc<dyn LeftoverMeetingFinder>,
    reader: Arc<dyn LinkedMeetingReader<PgConnection>>,
    outbox_wake: Option<Arc<Notify>>,
    retry_delay: Duration,
    batch_limit: i64,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        if *shutdown.borrow() {
            return;
        }
        let stop = shutdown.clone();
        let pass = repair_leftover_meetings_with_batch(
            &pool,
            finder.as_ref(),
            reader.as_ref(),
            batch_limit,
            Some(&stop),
        );
        // One repair can wait 5 s for a locked meeting row. Each repair is one transaction, so a
        // dropped pass leaves it done or not done, and the next start finds what is left.
        let result = tokio::select! {
            result = pass => result,
            () = stopped(&mut shutdown) => return,
        };
        match result {
            Ok(report) => {
                if report.repaired > 0 {
                    if let Some(wake) = &outbox_wake {
                        wake.notify_one();
                    }
                    tracing::info!(repaired = report.repaired, "leftover meetings repaired");
                }
                if report.stopped || report.failed.is_empty() {
                    return;
                }
            }
            Err(err) => {
                tracing::warn!(error = %err, "leftover meeting repair listing failed");
            }
        }
        tokio::select! {
            () = tokio::time::sleep(retry_delay) => {}
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
            }
        }
    }
}

/// Resolves once `shutdown` is set or its sender is gone.
async fn stopped(shutdown: &mut watch::Receiver<bool>) {
    let _ = shutdown.wait_for(|stop| *stop).await;
}

/// One pass across all batches; returns the meeting ids that failed. Public for tests.
pub async fn repair_leftover_meetings_once(
    pool: &PgPool,
    finder: &dyn LeftoverMeetingFinder,
    reader: &dyn LinkedMeetingReader<PgConnection>,
) -> Result<Vec<Uuid>, MeetingError> {
    repair_leftover_meetings_with_batch(pool, finder, reader, REPAIR_BATCH_LIMIT, None)
        .await
        .map(|report| report.failed)
}

/// One pass with an explicit batch limit and optional shutdown signal. Public for tests.
pub async fn repair_leftover_meetings_with_batch(
    pool: &PgPool,
    finder: &dyn LeftoverMeetingFinder,
    reader: &dyn LinkedMeetingReader<PgConnection>,
    batch_limit: i64,
    shutdown: Option<&watch::Receiver<bool>>,
) -> Result<LeftoverRepairReport, MeetingError> {
    if batch_limit <= 0 {
        return Ok(LeftoverRepairReport::default());
    }
    let batch_limit_usize = usize::try_from(batch_limit).unwrap_or(usize::MAX);
    let mut after: Option<(Uuid, Uuid)> = None;
    let mut report = LeftoverRepairReport::default();

    loop {
        if shutdown.is_some_and(|rx| *rx.borrow()) {
            report.stopped = true;
            return Ok(report);
        }
        let batch =
            finder
                .find_batch(after, batch_limit)
                .await
                .map_err(|err| MeetingError::Internal {
                    cause: err.to_string(),
                    retry: match &err {
                        achilles_core::meetings::ConferenceError::Internal { retry, .. } => *retry,
                        _ => achilles_core::error::RetryClass::Refused,
                    },
                })?;
        if batch.is_empty() {
            break;
        }
        let batch_len = batch.len();
        for entry in &batch {
            if shutdown.is_some_and(|rx| *rx.borrow()) {
                report.stopped = true;
                return Ok(report);
            }
            match repair_one_leftover_meeting(pool, reader, *entry).await {
                Ok(true) => report.repaired += 1,
                Ok(false) => {}
                Err(err) => {
                    tracing::warn!(
                        meeting_id = %entry.meeting_id,
                        org_id = %entry.org_id,
                        error = %err,
                        "leftover meeting repair failed"
                    );
                    report.failed.push(entry.meeting_id);
                }
            }
        }
        if batch_len < batch_limit_usize {
            break;
        }
        after = batch.last().map(|e| (e.org_id, e.calendar_event_id));
    }

    Ok(report)
}

async fn has_pending_not_stored(
    conn: &mut PgConnection,
    org_id: Uuid,
    meeting_id: Uuid,
) -> Result<bool, MeetingError> {
    let pending: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM scheduled_jobs \
             WHERE org_id = $1 AND kind = $2 AND dedupe_key = $3 AND status = 'pending' \
         )",
    )
    .bind(org_id)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(not_stored_dedupe_key(meeting_id))
    .fetch_one(&mut *conn)
    .await?;
    Ok(pending)
}

async fn has_unfinished_owning_notice(
    conn: &mut PgConnection,
    org_id: Uuid,
    meeting_id: Uuid,
) -> Result<bool, MeetingError> {
    if has_pending_not_stored(conn, org_id, meeting_id).await? {
        return Ok(true);
    }
    let link_removed = serde_json::to_value(CalendarNotice {
        meeting_id,
        ended: Some(MeetingEnd::LinkRemoved),
    })
    .map_err(|err| MeetingError::Internal {
        cause: err.to_string(),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    has_unfinished_notice(conn, org_id, &link_removed)
        .await
        .map_err(|err| MeetingError::Internal {
            cause: err.to_string(),
            retry: match &err {
                achilles_core::meetings::ConferenceError::Internal { retry, .. } => *retry,
                _ => achilles_core::error::RetryClass::Refused,
            },
        })
}

async fn repair_one_leftover_meeting(
    pool: &PgPool,
    reader: &dyn LinkedMeetingReader<PgConnection>,
    entry: LeftoverMeeting,
) -> Result<bool, MeetingError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    // Leave meetings with an in-flight `NotStored` provision or an unfinished
    // `LinkRemoved` notice to that notice (the pass's `EventCancelled` stamp
    // would otherwise make `LinkRemoved` do nothing on a live call).
    if has_unfinished_owning_notice(&mut tx, entry.org_id, entry.meeting_id).await? {
        tx.commit().await?;
        return Ok(false);
    }

    let pre_row = sqlx::query(
        "SELECT kind, status, (cancelled_at IS NOT NULL) AS cancelled_stamp \
         FROM meetings WHERE id = $1 AND org_id = $2",
    )
    .bind(entry.meeting_id)
    .bind(entry.org_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(pre_row) = pre_row else {
        tx.commit().await?;
        return Ok(false);
    };
    let kind: String = pre_row.try_get("kind")?;
    let pre_status: String = pre_row.try_get("status")?;
    let pre_stamp: bool = pre_row.try_get("cancelled_stamp")?;
    if kind != "scheduled" || pre_status == "ended" || pre_stamp {
        tx.commit().await?;
        return Ok(false);
    }

    let notice = CalendarNotice {
        meeting_id: entry.meeting_id,
        ended: Some(MeetingEnd::EventCancelled {
            last_attendee_ids: None,
        }),
    };
    let outcome = settle_on(&mut tx, reader, entry.org_id, &notice, false)
        .await
        .map_err(|err| MeetingError::Internal {
            cause: err.to_string(),
            retry: match &err {
                achilles_core::meetings::ConferenceError::Internal { retry, .. } => *retry,
                _ => achilles_core::error::RetryClass::Refused,
            },
        })?;
    tx.commit().await?;

    Ok(outcome == SettleOutcome::EndedOrStamped)
}
