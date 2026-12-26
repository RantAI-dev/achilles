//! Removes what a `rust` recording leaves in object storage once it ended or was deleted: its raw
//! log, the files of compose runs that no row and no blob owns, and uploads that were started
//! and never finished, unless a file that stays has the same name. `meeting_recording_purges` holds one row for each recording to clean. The
//! transitions to `ready` and `failed` and the delete trigger write it, so it outlives the
//! recording, its meeting and its organization.
//!
//! A pass works on the rows that are due, under one advisory lock over all servers. Object
//! storage is called outside any transaction. A row is counted afterwards, and only when nobody
//! wrote it again meanwhile.

mod lock;
mod pager;
mod second_net;
mod store;
mod sweep;

use std::sync::Arc;
use std::time::{Duration, Instant};

use sqlx::{PgConnection, PgPool};
use tokio::sync::watch;
use uuid::Uuid;

use self::lock::run_locked;
use self::sweep::{RowWork, Scope, Sweep, is_going_on};
use super::types::is_recording_output_key;
use crate::error::MeetingError;

#[doc(hidden)]
pub use self::second_net::purge_second_net_once_with;
pub use self::second_net::{SecondNetReport, purge_second_net_once};
pub use self::store::{OpenUpload, OpenUploadsPage, PurgeObjectPage, RecordingPurgeStore};

/// Rows one pass works on. The loop runs the next pass at once after a full one.
const BATCH_LIMIT: usize = 20;

/// The wait before the next pass, by the number of passes done before this one: 1, 5 and 30
/// minutes, 2, 8 and 24 hours, then daily. The first pass runs at once.
const PASS_DELAYS_SECS: [i64; 6] = [60, 300, 1_800, 7_200, 28_800, 86_400];
const DAILY_SECS: i64 = 86_400;

const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(30);
const DEFAULT_STORE_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_SECOND_NET_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const DEFAULT_SECOND_NET_RETRY: Duration = Duration::from_secs(10 * 60);
const DEFAULT_SECOND_NET_LIMIT: Duration = Duration::from_secs(15 * 60);
const DEFAULT_UNKNOWN_MIN_AGE: Duration = Duration::from_secs(96 * 60 * 60);

/// Dependencies of the recording purge.
#[derive(Clone)]
pub struct RecordingPurgeDeps {
    pub pool: PgPool,
    pub store: Arc<dyn RecordingPurgeStore>,
}

/// Injectable intervals, so tests do not wait for minutes.
#[derive(Clone, Copy, Debug)]
#[doc(hidden)]
pub struct PurgeTimings {
    /// How often the loop looks for due rows.
    pub poll_interval: Duration,
    /// The limit of one call to object storage.
    pub store_timeout: Duration,
    /// How long after a second net that finished the next one runs.
    pub second_net_interval: Duration,
    /// How long after a second net that failed or ran out of time the next one runs.
    pub second_net_retry: Duration,
    /// The limit of the listing of one run of the second net, and once more of writing its rows: at
    /// most 15 minutes for the listing and 15 for the rows. A call or a transaction that has begun
    /// ends first. The run holds the purge lock through both, so no pass or other run overlaps it.
    pub second_net_limit: Duration,
    /// The age that everything of a recording the database does not know must have passed before
    /// the second net writes its row.
    pub unknown_min_age: Duration,
}

impl PurgeTimings {
    pub const DEFAULT: Self = Self {
        poll_interval: DEFAULT_POLL_INTERVAL,
        store_timeout: DEFAULT_STORE_TIMEOUT,
        second_net_interval: DEFAULT_SECOND_NET_INTERVAL,
        second_net_retry: DEFAULT_SECOND_NET_RETRY,
        second_net_limit: DEFAULT_SECOND_NET_LIMIT,
        unknown_min_age: DEFAULT_UNKNOWN_MIN_AGE,
    };
}

/// What one pass did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PurgeReport {
    /// Another server held the lock, so this pass did nothing.
    pub skipped_locked: bool,
    /// Due rows the pass worked on.
    pub rows: usize,
    /// Rows the pass counted or removed afterwards.
    pub settled_rows: usize,
    /// Objects deleted.
    pub deleted: usize,
    /// Open uploads aborted.
    pub aborted: usize,
    /// Store calls that failed, and listed keys that were refused.
    pub failed_calls: usize,
    /// Rows removed because their recording left nothing behind.
    pub removed_rows: usize,
    /// Rows that were written again during the pass and are due at once.
    pub rearmed_rows: usize,
    /// Blobs handed to the blob reclaim because their recording is gone.
    pub reclaims: usize,
}

/// One row of `meeting_recording_purges` as the pass read it.
#[derive(Clone, Copy, Debug)]
struct DueRow {
    recording_id: Uuid,
    org_id: Uuid,
    version: i64,
    passes: i32,
}

/// How a row's pass ended in the database.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Settled {
    /// The pass is counted and the row waits for its next turn.
    Counted,
    /// Two empty passes in a row, the last at least 24 hours after the row was written: removed.
    Removed,
    /// Somebody wrote the row again during the pass. Nothing was changed.
    Rearmed,
}

/// The prefix of a recording's raw log.
pub(crate) fn log_prefix(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "recording-logs/{}/{}/",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

/// The prefix of every file name of a recording. The dot ends the id, so no other recording's
/// name begins with it.
pub(crate) fn output_prefix(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

/// Runs one pass over the due rows, under the purge lock.
pub async fn purge_once(deps: &RecordingPurgeDeps) -> Result<PurgeReport, MeetingError> {
    purge_once_with(deps, PurgeTimings::DEFAULT).await
}

/// Same as [`purge_once`] with injectable intervals for tests.
#[doc(hidden)]
pub async fn purge_once_with(
    deps: &RecordingPurgeDeps,
    timings: PurgeTimings,
) -> Result<PurgeReport, MeetingError> {
    let report = run_locked(&deps.pool, purge_due_rows(deps, timings)).await?;
    Ok(report.unwrap_or(PurgeReport {
        skipped_locked: true,
        ..PurgeReport::default()
    }))
}

async fn purge_due_rows(
    deps: &RecordingPurgeDeps,
    timings: PurgeTimings,
) -> Result<PurgeReport, MeetingError> {
    let due: Vec<(Uuid, Uuid, i64, i32)> = sqlx::query_as(
        "SELECT recording_id, org_id, version, passes \
         FROM meeting_recording_purges \
         WHERE next_at <= now() \
         ORDER BY next_at ASC, recording_id ASC \
         LIMIT $1",
    )
    .bind(i64::try_from(BATCH_LIMIT).unwrap_or(i64::MAX))
    .fetch_all(&deps.pool)
    .await?;

    let mut report = PurgeReport::default();
    for (recording_id, org_id, version, passes) in due {
        let row = DueRow {
            recording_id,
            org_id,
            version,
            passes,
        };
        report.rows += 1;
        // One recording whose pass fails in the database keeps its row as it is and does not
        // hold up the others.
        match purge_row(deps, timings, row).await {
            Ok((work, settled, reclaims)) => {
                report.deleted += work.deleted;
                report.aborted += work.aborted;
                report.failed_calls += work.failed_calls;
                report.reclaims += reclaims;
                match settled {
                    Settled::Counted => report.settled_rows += 1,
                    Settled::Removed => {
                        report.settled_rows += 1;
                        report.removed_rows += 1;
                    }
                    Settled::Rearmed => report.rearmed_rows += 1,
                }
            }
            Err(err) => {
                tracing::warn!(
                    recording_id = %row.recording_id,
                    error = %err,
                    "recording purge failed for one recording"
                );
            }
        }
    }
    Ok(report)
}

async fn purge_row(
    deps: &RecordingPurgeDeps,
    timings: PurgeTimings,
    row: DueRow,
) -> Result<(RowWork, Settled, usize), MeetingError> {
    // Nothing writes a purge row before the end of a recording. If there is one all the same, it
    // waits: the end writes it again, and then it is due at once.
    if is_going_on(&deps.pool, row.recording_id).await? {
        let work = RowWork {
            waiting: 1,
            ..RowWork::default()
        };
        let (settled, reclaims) = settle(&deps.pool, row, work).await?;
        return Ok((work, settled, reclaims));
    }

    let mut sweep = Sweep {
        store: deps.store.as_ref(),
        pool: &deps.pool,
        timeout: timings.store_timeout,
        work: RowWork::default(),
    };

    let logs = log_prefix(row.org_id, row.recording_id);
    sweep.objects(&logs, Scope::Log).await?;
    sweep.uploads(&logs, Scope::Log).await?;

    let outputs = output_prefix(row.org_id, row.recording_id);
    let scope = Scope::Output {
        org_id: row.org_id,
        recording_id: row.recording_id,
    };
    sweep.objects(&outputs, scope).await?;
    sweep.uploads(&outputs, scope).await?;

    let work = sweep.work;
    let (settled, reclaims) = settle(&deps.pool, row, work).await?;
    Ok((work, settled, reclaims))
}

/// Counts the pass on the row, or removes the row. Both name the version and the pass count that
/// were read before the store work, so a row that a delete or a transition wrote again meanwhile
/// is left exactly as that write made it: due at once, with its counts at zero.
async fn settle(
    pool: &PgPool,
    row: DueRow,
    work: RowWork,
) -> Result<(Settled, usize), MeetingError> {
    let empty = work.is_empty();
    let mut tx = achilles_db::begin_request(pool).await?;

    if empty {
        let removed = sqlx::query(
            "DELETE FROM meeting_recording_purges \
             WHERE recording_id = $1 AND version = $2 AND passes = $3 \
               AND empty_passes >= 1 \
               AND now() >= armed_at + interval '24 hours'",
        )
        .bind(row.recording_id)
        .bind(row.version)
        .bind(row.passes)
        .execute(&mut *tx)
        .await?;
        if removed.rows_affected() > 0 {
            tx.commit().await?;
            return Ok((Settled::Removed, 0));
        }
    }

    let delay_secs = usize::try_from(row.passes)
        .ok()
        .and_then(|done| PASS_DELAYS_SECS.get(done).copied())
        .unwrap_or(DAILY_SECS);
    let counted = sqlx::query(
        "UPDATE meeting_recording_purges \
         SET passes = passes + 1, \
             empty_passes = CASE WHEN $4 THEN empty_passes + 1 ELSE 0 END, \
             next_at = now() + ($5 * interval '1 second'), \
             updated_at = now() \
         WHERE recording_id = $1 AND version = $2 AND passes = $3",
    )
    .bind(row.recording_id)
    .bind(row.version)
    .bind(row.passes)
    .bind(empty)
    .bind(delay_secs)
    .execute(&mut *tx)
    .await?;
    if counted.rows_affected() == 0 {
        return Ok((Settled::Rearmed, 0));
    }

    // Every write of the row starts its passes at zero again, and the delete of a recording is
    // such a write. So the first pass after it is the one that hands the blob over, once, in the
    // transaction that counts the pass.
    let reclaims = if row.passes == 0 {
        reclaim_blobs_of_gone_recording(&mut tx, row).await?
    } else {
        0
    };
    tx.commit().await?;
    Ok((Settled::Counted, reclaims))
}

/// A `ready` recording that went with its meeting leaves a blob that nothing uses any more. The
/// blob still owns the file, so the purge does not delete it: the blob reclaim does, with the
/// blob row. Returns how many blobs were handed over.
async fn reclaim_blobs_of_gone_recording(
    conn: &mut PgConnection,
    row: DueRow,
) -> Result<usize, MeetingError> {
    let gone: bool =
        sqlx::query_scalar("SELECT NOT EXISTS (SELECT 1 FROM meeting_recordings WHERE id = $1)")
            .bind(row.recording_id)
            .fetch_one(&mut *conn)
            .await?;
    if !gone {
        return Ok(0);
    }
    let owned: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT id, storage_key FROM blobs \
         WHERE org_id = $1 AND starts_with(storage_key, $2)",
    )
    .bind(row.org_id)
    .bind(output_prefix(row.org_id, row.recording_id))
    .fetch_all(&mut *conn)
    .await?;
    let mut reclaims = 0;
    for (blob_id, storage_key) in owned {
        if is_recording_output_key(&storage_key, row.org_id, row.recording_id) {
            achilles_blobs::schedule_blob_reclaim(&mut *conn, row.org_id, blob_id).await?;
            reclaims += 1;
        }
    }
    Ok(reclaims)
}

/// Runs the purge until `shutdown` becomes `true`: the second net once a day, and a pass over the
/// due rows every 30 seconds, or at once after a full pass or a row that was written again.
pub async fn run_recording_purge(deps: RecordingPurgeDeps, shutdown: watch::Receiver<bool>) {
    run_recording_purge_with_timings(deps, PurgeTimings::DEFAULT, shutdown).await;
}

/// Same as [`run_recording_purge`] with injectable intervals for tests.
#[doc(hidden)]
pub async fn run_recording_purge_with_timings(
    deps: RecordingPurgeDeps,
    timings: PurgeTimings,
    mut shutdown: watch::Receiver<bool>,
) {
    // When the second net runs next. `None` in a new process, so its first turn runs it.
    let mut second_net_at: Option<Instant> = None;
    loop {
        // A signal during a turn cancels it. The rows it was working on stay due.
        let again = tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            again = turn(&deps, timings, &mut second_net_at) => again,
        };
        if again {
            continue;
        }
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            () = tokio::time::sleep(timings.poll_interval) => {}
        }
    }
}

/// One turn of the loop. Returns whether the next turn should run at once.
async fn turn(
    deps: &RecordingPurgeDeps,
    timings: PurgeTimings,
    second_net_at: &mut Option<Instant>,
) -> bool {
    if second_net_at.is_none_or(|at| Instant::now() >= at) {
        match purge_second_net_once_with(deps, timings).await {
            // Another server holds the lock. Ask again on the next turn.
            Ok(report) if report.skipped_locked => {}
            Ok(report) => {
                log_second_net(&report, timings.second_net_limit);
                let wait = if report.listed_everything() {
                    timings.second_net_interval
                } else {
                    timings.second_net_retry
                };
                *second_net_at = Some(Instant::now() + wait);
            }
            Err(err) => {
                tracing::warn!(error = %err, "recording purge second net failed");
                *second_net_at = Some(Instant::now() + timings.second_net_retry);
            }
        }
    }

    match purge_once_with(deps, timings).await {
        Ok(report) => report.rearmed_rows > 0 || report.settled_rows >= BATCH_LIMIT,
        Err(err) => {
            tracing::warn!(error = %err, "recording purge pass failed");
            false
        }
    }
}

/// Writes the one log line of a run of the second net.
fn log_second_net(report: &SecondNetReport, limit: Duration) {
    if report.out_of_time {
        // A store too large for the limit is never listed to its end, so somebody must hear of it.
        tracing::warn!(
            limit_secs = limit.as_secs(),
            found = report.found,
            armed = report.armed,
            held_back = report.held_back,
            failed_calls = report.failed_calls,
            "recording purge second net was cut by its time limit"
        );
    } else {
        tracing::info!(
            found = report.found,
            armed = report.armed,
            held_back = report.held_back,
            failed_calls = report.failed_calls,
            "recording purge second net finished"
        );
    }
}

async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    while !*shutdown.borrow() {
        if shutdown.changed().await.is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefixes_are_built_from_the_ids_and_end_the_recording_id() {
        let org = Uuid::from_u128(1);
        let rec = Uuid::from_u128(2);
        assert_eq!(
            log_prefix(org, rec),
            "recording-logs/00000000-0000-0000-0000-000000000001/\
             00000000-0000-0000-0000-000000000002/"
        );
        assert_eq!(
            output_prefix(org, rec),
            "egress/00000000-0000-0000-0000-000000000001/\
             00000000-0000-0000-0000-000000000002."
        );
    }
}
