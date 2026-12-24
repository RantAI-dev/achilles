//! What the hash worker does with a recording whose file it gives up on.

use std::time::Duration;

use sqlx::PgConnection;
use uuid::Uuid;

use super::hash_worker::HashOutcome;
use super::transitions::{
    ReasonRule, RecordingRow, fail_claimed_processing, processing_to_composing, to_failed,
};
use super::types::{RecorderBackend, RecordingEndReason};
use crate::error::MeetingError;

/// Gives up on the file of a `processing` row that the caller holds `FOR UPDATE`. An `egress` row
/// fails. The file of a `rust` row can be made again from its log, so before the compose deadline
/// the row goes back to `composing`, and only from the deadline on it fails.
///
/// `claim` is the hash attempt that gives up, with its lease in microseconds. `None` is for a row
/// whose last attempt never came back. Answers `None` when the claim is no longer the live one.
pub(super) async fn give_up_file(
    conn: &mut PgConnection,
    row: &RecordingRow,
    claim: Option<(i32, i64)>,
) -> Result<Option<HashOutcome>, MeetingError> {
    if row.recorder_backend == RecorderBackend::Rust && compose_again(conn, row.id, claim).await? {
        return Ok(Some(HashOutcome::ComposeAgain));
    }
    let failed = match claim {
        Some((attempt, lease_until_us)) => {
            fail_claimed_processing(conn, row.id, attempt, lease_until_us).await?
        }
        None => {
            to_failed(
                conn,
                row.id,
                RecordingEndReason::ProcessingFailed,
                ReasonRule::Override,
            )
            .await?
        }
    };
    Ok(failed.then_some(HashOutcome::Failed))
}

async fn compose_again(
    conn: &mut PgConnection,
    recording_id: Uuid,
    claim: Option<(i32, i64)>,
) -> Result<bool, MeetingError> {
    let runs: Option<i32> = sqlx::query_scalar(
        "SELECT attempts FROM meeting_recording_jobs \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(recording_id)
    .fetch_optional(&mut *conn)
    .await?;
    let delay = compose_again_delay(runs.unwrap_or(0));
    processing_to_composing(conn, recording_id, claim, delay).await
}

/// How long the next compose run waits after `runs` runs. The same log mostly gives the same file,
/// and one compose runs at a time, so after three tries the wait is long.
const fn compose_again_delay(runs: i32) -> Duration {
    const MINUTE: u64 = 60;
    Duration::from_secs(match runs {
        ..=1 => MINUTE,
        2 => 5 * MINUTE,
        3 => 15 * MINUTE,
        _ => 12 * 60 * MINUTE,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn three_compose_tries_come_soon_and_the_later_ones_twice_a_day() {
        for (runs, minutes) in [(0, 1), (1, 1), (2, 5), (3, 15), (4, 720), (90, 720)] {
            assert_eq!(
                compose_again_delay(runs),
                Duration::from_secs(minutes * 60),
                "{runs}"
            );
        }
    }
}
