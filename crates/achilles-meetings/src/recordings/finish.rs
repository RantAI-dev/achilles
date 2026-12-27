//! Shared recording job application and strict storage-key parsing.

use sqlx::PgConnection;
use uuid::Uuid;

use super::transitions::RecordingRow;
use super::transitions::{
    LockedRecording, ProcessingInput, ReasonRule, bind_egress_id, mark_start_failed, to_failed,
    to_processing, to_recording, to_stopping,
};
use super::types::{RecorderBackend, RecordingEndReason, RecordingStatus};
use crate::egress::{EgressJob, EgressStatus};
use crate::error::MeetingError;

const MAX_EGRESS_ID_CHARS: usize = 128;
const LIMIT_MAX_DURATION_THRESHOLD_SECS: i64 = 4 * 3_600 - 60;

/// Side effects and worker wakes produced by [`apply_job`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct JobEffect {
    pub status_changed: bool,
    pub egress_id_bound: bool,
    pub wake_hash: bool,
    pub wake_reconcile: bool,
    pub wake_outbox: bool,
}

/// Returns `Some(id)` when `id` fits `meeting_recordings.egress_id` (`1..=128` chars).
pub(crate) fn valid_egress_id(id: &str) -> Option<&str> {
    if id.is_empty() || id.chars().count() > MAX_EGRESS_ID_CHARS {
        None
    } else {
        Some(id)
    }
}

fn parse_canonical_lowercase_uuid(raw: &str) -> Option<Uuid> {
    let bytes = raw.as_bytes();
    if bytes.len() != 36 {
        return None;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return None;
            }
        } else if !matches!(b, b'0'..=b'9' | b'a'..=b'f') {
            return None;
        }
    }
    Uuid::parse_str(raw).ok()
}

/// Strictly parses `egress/{org uuid}/{recording uuid}.mp4` with canonical lowercase hyphenated
/// UUIDs and no extra segments or suffixes.
pub(crate) fn parse_recording_key(key: &str) -> Option<(Uuid, Uuid)> {
    let inner = key.strip_prefix("egress/")?.strip_suffix(".mp4")?;
    let (org_raw, rec_raw) = inner.split_once('/')?;
    let org_id = parse_canonical_lowercase_uuid(org_raw)?;
    let recording_id = parse_canonical_lowercase_uuid(rec_raw)?;
    Some((org_id, recording_id))
}

/// Whether `job` failed before the recording became active: the row still waits for its first
/// `egress_active`, the job failed, and it left no output file. Such a job gets one retry of the
/// start (see `start_retry`) instead of ending the recording as `egress_lost`.
pub(crate) fn is_start_failure(row: &RecordingRow, job: &EgressJob) -> bool {
    row.status == RecordingStatus::Starting
        && job.status == EgressStatus::Failed
        && job.finished_file().is_none()
}

/// Applies one observed [`EgressJob`] (from a webhook or `ListEgress`) to a locked recording row.
///
/// A job that is terminal by status or arrived via `egress_ended` is treated as ended. A row
/// that Egress does not record is left as it is, whatever the job says.
pub(crate) async fn apply_job(
    conn: &mut PgConnection,
    locked: &LockedRecording,
    job: &EgressJob,
    is_ended_event: bool,
) -> Result<JobEffect, MeetingError> {
    let mut effect = JobEffect::default();
    // The transitions below are shared with the other recorder, so they cannot refuse its rows.
    if locked.row.recorder_backend != RecorderBackend::Egress {
        return Ok(effect);
    }

    if let Some(egress_id) = valid_egress_id(&job.egress_id) {
        match locked.row.egress_id.as_deref() {
            Some(existing) if existing != egress_id => return Ok(effect),
            Some(_) => {}
            None => {
                if bind_egress_id(conn, locked.row.id, egress_id).await? {
                    effect.egress_id_bound = true;
                } else {
                    // `locked.row` is locked FOR UPDATE with `egress_id` null, so `false` means
                    // another row already holds this `egress_id`.
                    return Ok(effect);
                }
            }
        }
    }

    let is_ended = is_ended_event || job.status.is_terminal();
    if is_ended {
        if let Some(file) = job.finished_file() {
            let duration_secs_from_file = file.duration_ms.map(|ms| ms.max(0) / 1_000);
            let effective_duration_secs = duration_secs_from_file.unwrap_or_else(|| {
                let end_ms = locked.row.ended_at_ms.unwrap_or(locked.now_ms);
                end_ms.saturating_sub(locked.row.started_at_ms).max(0) / 1_000
            });
            let reason_if_unset = if job.status == EgressStatus::LimitReached {
                if effective_duration_secs >= LIMIT_MAX_DURATION_THRESHOLD_SECS {
                    RecordingEndReason::MaxDuration
                } else {
                    RecordingEndReason::MaxSize
                }
            } else if !locked.meeting_is_live_in_room {
                RecordingEndReason::MeetingEnded
            } else {
                RecordingEndReason::EgressInterrupted
            };

            let changed = to_processing(
                conn,
                locked.row.id,
                ProcessingInput {
                    size_bytes: file.size_bytes,
                    duration_seconds: duration_secs_from_file,
                    reason_if_unset,
                },
            )
            .await?;

            if changed {
                effect.status_changed = true;
                effect.wake_hash = true;
                effect.wake_outbox = true;
            }
        } else if locked.row.status.is_active() {
            if is_start_failure(&locked.row, job) {
                // The comparing pass retries or fails this start, and it needs its own Egress call.
                // Until then, a start answer for this job must not make the recording active.
                mark_start_failed(conn, locked.row.id, &job.egress_id).await?;
                effect.wake_reconcile = true;
                return Ok(effect);
            }
            let changed = to_failed(
                conn,
                locked.row.id,
                RecordingEndReason::EgressLost,
                ReasonRule::KeepFirst,
            )
            .await?;

            if changed {
                effect.status_changed = true;
                effect.wake_outbox = true;
            }
        }
        return Ok(effect);
    }

    match job.status {
        EgressStatus::Active => match locked.row.status {
            RecordingStatus::Starting => {
                if locked.meeting_is_live_in_room {
                    // A job that failed before it became active never makes the recording active.
                    let failed_first = locked.row.start_failed_egress_id.as_deref()
                        == Some(job.egress_id.as_str());
                    if !failed_first && to_recording(conn, locked.row.id).await? {
                        effect.status_changed = true;
                        effect.wake_outbox = true;
                    }
                } else if to_stopping(conn, locked.row.id, RecordingEndReason::MeetingEnded).await?
                {
                    effect.status_changed = true;
                    effect.wake_outbox = true;
                    effect.wake_reconcile = true;
                }
            }
            RecordingStatus::Stopping => {
                effect.wake_reconcile = true;
            }
            RecordingStatus::Recording
            | RecordingStatus::Composing
            | RecordingStatus::Processing
            | RecordingStatus::Ready
            | RecordingStatus::Failed => {}
        },
        EgressStatus::Starting => {
            if locked.row.status == RecordingStatus::Stopping {
                effect.wake_reconcile = true;
            }
        }
        EgressStatus::Ending
        | EgressStatus::Unknown
        | EgressStatus::Complete
        | EgressStatus::Failed
        | EgressStatus::Aborted
        | EgressStatus::LimitReached => {}
    }

    Ok(effect)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn strict_key_parser_accepts_only_canonical_lowercase_hyphenated_uuids() {
        let org = Uuid::parse_str("01900000-0000-7000-8000-000000000001").unwrap();
        let rec = Uuid::parse_str("01900000-0000-7000-8000-000000000002").unwrap();
        let key = format!("egress/{}/{}.mp4", org.hyphenated(), rec.hyphenated());
        assert_eq!(parse_recording_key(&key), Some((org, rec)));

        for bad in [
            "",
            "other/01900000-0000-7000-8000-000000000001/01900000-0000-7000-8000-000000000002.mp4",
            "egress/01900000-0000-7000-8000-000000000001/01900000-0000-7000-8000-000000000002.webm",
            "egress/01900000-0000-7000-8000-000000000001/01900000-0000-7000-8000-000000000002.mp4/",
            "egress/01900000-0000-7000-8000-000000000001/01900000-0000-7000-8000-000000000002.mp4?x=1",
            "egress/01900000-0000-7000-8000-000000000001/extra/01900000-0000-7000-8000-000000000002.mp4",
            "egress/01900000000070008000000000000001/01900000-0000-7000-8000-000000000002.mp4",
            "egress/01900000-0000-7000-8000-000000000001/01900000-0000-7000-8000-00000000000A.mp4",
            "egress/01900000-0000-7000-8000-00000000000A/01900000-0000-7000-8000-000000000002.mp4",
            "egress/{01900000-0000-7000-8000-000000000001}/01900000-0000-7000-8000-000000000002.mp4",
            " egress/01900000-0000-7000-8000-000000000001/01900000-0000-7000-8000-000000000002.mp4",
        ] {
            assert_eq!(parse_recording_key(bad), None, "expected None for {bad:?}");
        }
    }

    #[test]
    fn valid_egress_id_checks_bounds() {
        assert_eq!(valid_egress_id(""), None);
        assert_eq!(valid_egress_id("EG_1"), Some("EG_1"));
        let max_id = "a".repeat(128);
        assert_eq!(valid_egress_id(&max_id), Some(max_id.as_str()));
        let too_long = "a".repeat(129);
        assert_eq!(valid_egress_id(&too_long), None);
    }
}
