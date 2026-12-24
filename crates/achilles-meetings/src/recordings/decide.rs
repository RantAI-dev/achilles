//! Pure decision logic for the recording comparing task (`decide`).

use super::finish::{is_start_failure, valid_egress_id};
use super::transitions::{ReasonRule, RecordingRow};
use super::types::{RecordingEndReason, RecordingStatus};
use crate::egress::{EgressJob, EgressStatus};

pub(crate) const STARTING_TIMEOUT_MS: i64 = 30_000;
pub(crate) const NO_JOB_GRACE_MS: i64 = 60_000;
pub(crate) const RECORDER_LEFT_GRACE_MS: i64 = 25_000;
pub(crate) const ENDING_RECORDER_LEFT_GRACE_MS: i64 = 95_000;
pub(crate) const MAX_RECORDING_DURATION_MS: i64 = (4 * 3_600 + 5 * 60) * 1_000;
pub(crate) const MAX_STOPPING_DURATION_MS: i64 = 15 * 60 * 1_000;

/// LiveKit observation gathered without row locks at database time `observed_at_ms`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Observation {
    pub observed_at_ms: i64,
    /// `Some(jobs)` if `list_room` succeeded; `None` if `list_room` failed.
    pub room_jobs: Option<Vec<EgressJob>>,
    /// `Some(present)` if `has_recorder` succeeded; `None` if `has_recorder` failed.
    pub has_recorder: Option<bool>,
}

/// Update to `meeting_recordings.recorder_left_at`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RecorderLeftAction {
    Keep,
    Set,
    Clear,
}

/// Lifecycle status change (or job application) to run inside the decision transaction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum StatusAction {
    None,
    /// Apply a terminal job (or `Active` on `Starting`) through `finish::apply_job`.
    ApplyJob(EgressJob),
    ToStopping {
        reason: RecordingEndReason,
    },
    ToFailed {
        reason: RecordingEndReason,
        rule: ReasonRule,
    },
    /// The bound job failed before the recording became active. The comparing pass retries the
    /// start once, or fails the row with `start_failed` when the retry already ran.
    StartFailed,
}

/// Pure decision produced by [`decide`] for one locked recording row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Action {
    pub bind_egress_id: Option<String>,
    pub recorder_left: RecorderLeftAction,
    pub status: StatusAction,
    /// Egress job id to stop AFTER the database transaction commits.
    pub stop_egress_id: Option<String>,
}

impl Action {
    pub(crate) const fn noop() -> Self {
        Self {
            bind_egress_id: None,
            recorder_left: RecorderLeftAction::Keep,
            status: StatusAction::None,
            stop_egress_id: None,
        }
    }

    pub(crate) fn has_db_work(&self) -> bool {
        self.bind_egress_id.is_some()
            || self.recorder_left != RecorderLeftAction::Keep
            || !matches!(self.status, StatusAction::None)
    }
}

enum JobLookup<'a> {
    CallFailed,
    NoMatch,
    Matched(&'a EgressJob),
}

fn select_job<'a>(row: &RecordingRow, obs: &'a Observation) -> JobLookup<'a> {
    let Some(jobs) = obs.room_jobs.as_deref() else {
        return JobLookup::CallFailed;
    };
    let found = if let Some(ref eid) = row.egress_id {
        jobs.iter().find(|j| j.egress_id == *eid)
    } else {
        jobs.iter()
            .find(|j| j.requested_key.as_deref() == Some(row.storage_key.as_str()))
    };
    match found {
        Some(job) => JobLookup::Matched(job),
        None => JobLookup::NoMatch,
    }
}

fn elapsed_ms(observed_at_ms: i64, since_ms: i64) -> i64 {
    observed_at_ms.saturating_sub(since_ms)
}

/// When the start being timed began: the retry's start once one was issued, else the recording's.
fn start_clock_ms(row: &RecordingRow) -> i64 {
    row.start_retry_started_at_ms.unwrap_or(row.started_at_ms)
}

fn lost_reason_for(row: &RecordingRow) -> RecordingEndReason {
    if row.end_reason == Some(RecordingEndReason::StartTimeout) {
        RecordingEndReason::StartTimeout
    } else {
        RecordingEndReason::EgressLost
    }
}

fn recorder_clear_only(row: &RecordingRow, obs: &Observation) -> RecorderLeftAction {
    if obs.has_recorder == Some(true) && row.recorder_left_at_ms.is_some() {
        RecorderLeftAction::Clear
    } else {
        RecorderLeftAction::Keep
    }
}

/// Evaluates rule 5 (`recorder_left_at` clear/set and `egress_lost` failure) for a row that is
/// `Recording` or `Stopping` (including a row transitioning to `Stopping` in this pass).
fn apply_recorder_rule(
    row: &RecordingRow,
    effective_status: RecordingStatus,
    effective_has_egress_id: bool,
    job: Option<&EgressJob>,
    list_room_ok: bool,
    obs: &Observation,
) -> (RecorderLeftAction, Option<(RecordingEndReason, ReasonRule)>) {
    match obs.has_recorder {
        Some(true) => (
            if row.recorder_left_at_ms.is_some() {
                RecorderLeftAction::Clear
            } else {
                RecorderLeftAction::Keep
            },
            None,
        ),
        Some(false) => {
            if list_room_ok && let Some(left_ms) = row.recorder_left_at_ms {
                let threshold = if effective_status == RecordingStatus::Stopping
                    || job.is_some_and(|j| j.status == EgressStatus::Ending)
                {
                    ENDING_RECORDER_LEFT_GRACE_MS
                } else {
                    RECORDER_LEFT_GRACE_MS
                };
                let can_fail =
                    effective_status == RecordingStatus::Recording || effective_has_egress_id;
                if can_fail && elapsed_ms(obs.observed_at_ms, left_ms) > threshold {
                    return (
                        RecorderLeftAction::Keep,
                        Some((lost_reason_for(row), ReasonRule::Override)),
                    );
                }
            }
            let can_set = effective_status == RecordingStatus::Recording
                || (effective_status == RecordingStatus::Stopping && effective_has_egress_id);
            let left_action = if can_set && row.recorder_left_at_ms.is_none() {
                RecorderLeftAction::Set
            } else {
                RecorderLeftAction::Keep
            };
            (left_action, None)
        }
        None => (RecorderLeftAction::Keep, None),
    }
}

/// Decides what the comparing pass must do for `row` based on `observation` at `observed_at_ms`.
pub(crate) fn decide(
    row: &RecordingRow,
    meeting_is_live_in_room: bool,
    obs: &Observation,
) -> Action {
    let lookup = select_job(row, obs);

    // Rule 1: terminal job applies like `egress_ended` (including `failed -> processing` recovery).
    if let JobLookup::Matched(job) = lookup
        && job.status.is_terminal()
    {
        if is_start_failure(row, job) {
            // The job is the one this row is waiting on. A row that has no egress id (the server
            // stopped before it saved one) binds the job here, and the retry acts on that id.
            let bind_egress_id = if row.egress_id.is_none() {
                valid_egress_id(&job.egress_id).map(str::to_owned)
            } else {
                None
            };
            // A meeting that is no longer live gets no new start. The job already failed, so the
            // row ends here, with no Stopping step and no job left to stop.
            if !meeting_is_live_in_room {
                return Action {
                    bind_egress_id,
                    recorder_left: recorder_clear_only(row, obs),
                    status: StatusAction::ToFailed {
                        reason: RecordingEndReason::StartFailed,
                        rule: ReasonRule::KeepFirst,
                    },
                    stop_egress_id: None,
                };
            }
            return Action {
                bind_egress_id,
                status: StatusAction::StartFailed,
                ..Action::noop()
            };
        }
        if row.status.is_active() || row.status == RecordingStatus::Failed {
            return Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ApplyJob(job.clone()),
                stop_egress_id: None,
            };
        }
        return Action::noop();
    }

    if !row.status.is_active() {
        return Action::noop();
    }

    let non_terminal_job = match lookup {
        JobLookup::Matched(job) => Some(job),
        JobLookup::CallFailed | JobLookup::NoMatch => None,
    };
    let bind_egress_id = non_terminal_job
        .filter(|_| row.egress_id.is_none())
        .and_then(|j| valid_egress_id(&j.egress_id))
        .map(str::to_owned);
    let effective_egress_id = row.egress_id.as_deref().or(bind_egress_id.as_deref());

    // Rule 6 (stopping > 15 min): fails regardless of LiveKit observation or failure.
    if row.status == RecordingStatus::Stopping {
        let stop_since = row.stop_requested_at_ms.unwrap_or(row.started_at_ms);
        if elapsed_ms(obs.observed_at_ms, stop_since) > MAX_STOPPING_DURATION_MS {
            // One last stop goes out for the known id even when the list never answered, unless
            // the observed job is `Ending` and finishes on its own.
            let job_ending = matches!(
                lookup,
                JobLookup::Matched(job) if job.status == EgressStatus::Ending
            );
            let stop_egress_id = if job_ending {
                None
            } else {
                effective_egress_id.map(str::to_owned)
            };
            return Action {
                bind_egress_id,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToFailed {
                    reason: lost_reason_for(row),
                    rule: ReasonRule::Override,
                },
                stop_egress_id,
            };
        }
    }

    // Rule 2: non-terminal job found in `list_room`.
    if let Some(job) = non_terminal_job {
        let has_effective_egress_id = effective_egress_id.is_some();
        let stop_if_not_ending: Option<String> = if job.status != EgressStatus::Ending {
            effective_egress_id.map(str::to_owned)
        } else {
            None
        };

        return match row.status {
            RecordingStatus::Stopping => {
                let (recorder_left, fail) = apply_recorder_rule(
                    row,
                    RecordingStatus::Stopping,
                    has_effective_egress_id,
                    Some(job),
                    true,
                    obs,
                );
                if let Some((reason, rule)) = fail {
                    Action {
                        bind_egress_id,
                        recorder_left,
                        status: StatusAction::ToFailed { reason, rule },
                        stop_egress_id: stop_if_not_ending,
                    }
                } else {
                    Action {
                        bind_egress_id,
                        recorder_left,
                        status: StatusAction::None,
                        stop_egress_id: stop_if_not_ending,
                    }
                }
            }
            RecordingStatus::Starting => {
                if !meeting_is_live_in_room {
                    Action {
                        bind_egress_id,
                        recorder_left: recorder_clear_only(row, obs),
                        status: StatusAction::ToStopping {
                            reason: RecordingEndReason::MeetingEnded,
                        },
                        stop_egress_id: stop_if_not_ending,
                    }
                } else if job.status == EgressStatus::Active {
                    Action {
                        bind_egress_id: None,
                        recorder_left: recorder_clear_only(row, obs),
                        status: StatusAction::ApplyJob(job.clone()),
                        stop_egress_id: None,
                    }
                } else if elapsed_ms(obs.observed_at_ms, start_clock_ms(row)) > STARTING_TIMEOUT_MS
                {
                    Action {
                        bind_egress_id,
                        recorder_left: recorder_clear_only(row, obs),
                        status: StatusAction::ToStopping {
                            reason: RecordingEndReason::StartTimeout,
                        },
                        stop_egress_id: stop_if_not_ending,
                    }
                } else {
                    Action {
                        bind_egress_id,
                        recorder_left: recorder_clear_only(row, obs),
                        status: StatusAction::None,
                        stop_egress_id: None,
                    }
                }
            }
            RecordingStatus::Recording => {
                let stop_reason = if !meeting_is_live_in_room {
                    Some(RecordingEndReason::MeetingEnded)
                } else if elapsed_ms(obs.observed_at_ms, row.started_at_ms)
                    > MAX_RECORDING_DURATION_MS
                {
                    Some(RecordingEndReason::MaxDuration)
                } else {
                    None
                };
                let effective_status = if stop_reason.is_some() {
                    RecordingStatus::Stopping
                } else {
                    RecordingStatus::Recording
                };
                let (recorder_left, fail) = apply_recorder_rule(
                    row,
                    effective_status,
                    has_effective_egress_id,
                    Some(job),
                    true,
                    obs,
                );
                if let Some((reason, rule)) = fail {
                    Action {
                        bind_egress_id,
                        recorder_left,
                        status: StatusAction::ToFailed { reason, rule },
                        stop_egress_id: stop_if_not_ending,
                    }
                } else if let Some(reason) = stop_reason {
                    Action {
                        bind_egress_id,
                        recorder_left,
                        status: StatusAction::ToStopping { reason },
                        stop_egress_id: stop_if_not_ending,
                    }
                } else {
                    Action {
                        bind_egress_id,
                        recorder_left,
                        status: StatusAction::None,
                        stop_egress_id: None,
                    }
                }
            }
            RecordingStatus::Composing
            | RecordingStatus::Processing
            | RecordingStatus::Ready
            | RecordingStatus::Failed => Action::noop(),
        };
    }

    let list_room_ok = matches!(lookup, JobLookup::NoMatch);

    // Rule 4: `list_room` succeeded with no matching job, `egress_id` null, > 60 s since
    // `started_at`, and `has_recorder` confirmed false -> failed (keeping earlier reason).
    if list_room_ok
        && row.egress_id.is_none()
        && elapsed_ms(obs.observed_at_ms, row.started_at_ms) > NO_JOB_GRACE_MS
        && obs.has_recorder == Some(false)
    {
        return Action {
            bind_egress_id: None,
            recorder_left: RecorderLeftAction::Keep,
            status: StatusAction::ToFailed {
                reason: row.end_reason.unwrap_or(RecordingEndReason::StartTimeout),
                rule: ReasonRule::KeepFirst,
            },
            stop_egress_id: None,
        };
    }

    match row.status {
        RecordingStatus::Starting => {
            // Rule 3 (`list_room` had no job) and Rule 6 (`list_room` failed).
            let status =
                if elapsed_ms(obs.observed_at_ms, start_clock_ms(row)) > STARTING_TIMEOUT_MS {
                    StatusAction::ToStopping {
                        reason: RecordingEndReason::StartTimeout,
                    }
                } else {
                    StatusAction::None
                };
            let stop_egress_id = if !list_room_ok && !matches!(status, StatusAction::None) {
                row.egress_id.clone()
            } else {
                None
            };
            Action {
                bind_egress_id: None,
                recorder_left: recorder_clear_only(row, obs),
                status,
                stop_egress_id,
            }
        }
        RecordingStatus::Recording => {
            // Rule 6 (`recording` > 4 h 5 min -> stopping with `max_duration`), plus Rule 5.
            let over_max =
                elapsed_ms(obs.observed_at_ms, row.started_at_ms) > MAX_RECORDING_DURATION_MS;
            let effective_status = if over_max {
                RecordingStatus::Stopping
            } else {
                RecordingStatus::Recording
            };
            let (recorder_left, fail) = apply_recorder_rule(
                row,
                effective_status,
                row.egress_id.is_some(),
                None,
                list_room_ok,
                obs,
            );
            if let Some((reason, rule)) = fail {
                Action {
                    bind_egress_id: None,
                    recorder_left,
                    status: StatusAction::ToFailed { reason, rule },
                    stop_egress_id: row.egress_id.clone(),
                }
            } else if over_max {
                Action {
                    bind_egress_id: None,
                    recorder_left,
                    status: StatusAction::ToStopping {
                        reason: RecordingEndReason::MaxDuration,
                    },
                    stop_egress_id: if list_room_ok {
                        None
                    } else {
                        row.egress_id.clone()
                    },
                }
            } else {
                Action {
                    bind_egress_id: None,
                    recorder_left,
                    status: StatusAction::None,
                    stop_egress_id: None,
                }
            }
        }
        RecordingStatus::Stopping => {
            // Rule 5 (recorder absent > 95 s when `list_room` ok and `egress_id` known, or set/clear).
            let (recorder_left, fail) = apply_recorder_rule(
                row,
                RecordingStatus::Stopping,
                row.egress_id.is_some(),
                None,
                list_room_ok,
                obs,
            );
            if let Some((reason, rule)) = fail {
                Action {
                    bind_egress_id: None,
                    recorder_left,
                    status: StatusAction::ToFailed { reason, rule },
                    stop_egress_id: row.egress_id.clone(),
                }
            } else {
                Action {
                    bind_egress_id: None,
                    recorder_left,
                    status: StatusAction::None,
                    stop_egress_id: None,
                }
            }
        }
        RecordingStatus::Composing
        | RecordingStatus::Processing
        | RecordingStatus::Ready
        | RecordingStatus::Failed => Action::noop(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use uuid::Uuid;

    use super::*;
    use crate::egress::EgressFile;
    use crate::recordings::types::RecorderBackend;

    const ORG_ID: Uuid = Uuid::from_u128(1);
    const MEETING_ID: Uuid = Uuid::from_u128(2);
    const REC_ID: Uuid = Uuid::from_u128(3);
    const BASE_MS: i64 = 1_700_000_000_000;

    fn storage_key() -> String {
        format!("egress/{}/{}.mp4", ORG_ID.hyphenated(), REC_ID.hyphenated())
    }

    fn base_row(status: RecordingStatus) -> RecordingRow {
        let (stop_requested_at_ms, end_reason) = match status {
            RecordingStatus::Stopping => (Some(BASE_MS), Some(RecordingEndReason::HostStopped)),
            RecordingStatus::Composing | RecordingStatus::Processing | RecordingStatus::Ready => {
                (Some(BASE_MS), Some(RecordingEndReason::HostStopped))
            }
            RecordingStatus::Failed => (Some(BASE_MS), Some(RecordingEndReason::EgressLost)),
            RecordingStatus::Starting | RecordingStatus::Recording => (None, None),
        };
        RecordingRow {
            id: REC_ID,
            org_id: ORG_ID,
            meeting_id: MEETING_ID,
            session_number: 1,
            status,
            recorder_backend: if status == RecordingStatus::Composing {
                RecorderBackend::Rust
            } else {
                RecorderBackend::Egress
            },
            missing_people: false,
            missing_pictures: false,
            livekit_room_name: "m_room".to_owned(),
            storage_key: storage_key(),
            egress_id: Some("EG_row".to_owned()),
            started_by: None,
            started_at_ms: BASE_MS,
            stop_requested_at_ms,
            start_retry_started_at_ms: None,
            start_failed_egress_id: None,
            recorder_left_at_ms: None,
            ended_at_ms: matches!(
                status,
                RecordingStatus::Composing
                    | RecordingStatus::Processing
                    | RecordingStatus::Ready
                    | RecordingStatus::Failed
            )
            .then_some(BASE_MS + 1_000),
            end_reason,
            duration_seconds: None,
            size_bytes: None,
            blob_id: None,
            processing_attempts: 0,
            processing_lease_until_ms: None,
            processing_next_at_ms: None,
            created_at_ms: BASE_MS,
            updated_at_ms: BASE_MS,
        }
    }

    fn job(egress_id: &str, status: EgressStatus, key: Option<String>) -> EgressJob {
        EgressJob {
            egress_id: egress_id.to_owned(),
            room_name: "m_room".to_owned(),
            requested_key: key,
            status,
            file: None,
        }
    }

    fn complete_job(egress_id: &str, key: Option<String>) -> EgressJob {
        EgressJob {
            egress_id: egress_id.to_owned(),
            room_name: "m_room".to_owned(),
            requested_key: key,
            status: EgressStatus::Complete,
            file: Some(EgressFile {
                filename: storage_key(),
                location: "s3://bucket/file.mp4".to_owned(),
                size_bytes: 2048,
                duration_ms: Some(12_000),
            }),
        }
    }

    #[test]
    fn a_composing_row_is_left_alone_whatever_the_room_reports() {
        let row = base_row(RecordingStatus::Composing);
        for room_jobs in [
            None,
            Some(Vec::new()),
            Some(vec![complete_job("EG_row", Some(storage_key()))]),
            Some(vec![job(
                "EG_row",
                EgressStatus::Active,
                Some(storage_key()),
            )]),
        ] {
            for (meeting_is_live, has_recorder) in [(true, Some(true)), (false, Some(false))] {
                let obs = Observation {
                    // Long past every limit an active row has.
                    observed_at_ms: BASE_MS + 24 * 60 * 60 * 1_000,
                    room_jobs: room_jobs.clone(),
                    has_recorder,
                };
                assert_eq!(decide(&row, meeting_is_live, &obs), Action::noop());
            }
        }
    }

    #[test]
    fn rule1_terminal_job_applied_and_old_room_jobs_ignored() {
        let mut row = base_row(RecordingStatus::Recording);
        row.egress_id = None;
        let old_job = complete_job("EG_old", Some("egress/other/key.mp4".to_owned()));
        let ours = complete_job("EG_ours", Some(storage_key()));
        let obs = Observation {
            observed_at_ms: BASE_MS + 5_000,
            room_jobs: Some(vec![old_job, ours.clone()]),
            has_recorder: Some(false),
        };
        assert_eq!(
            decide(&row, true, &obs),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ApplyJob(ours),
                stop_egress_id: None,
            }
        );

        // When `egress_id` is already set on the row, a job with matching `storage_key` but a
        // different `egress_id` is ignored.
        let mut row_with_id = base_row(RecordingStatus::Recording);
        row_with_id.egress_id = Some("EG_row".to_owned());
        let other_id_job = complete_job("EG_different", Some(storage_key()));
        let obs_mismatch = Observation {
            observed_at_ms: BASE_MS + 5_000,
            room_jobs: Some(vec![other_id_job]),
            has_recorder: Some(true),
        };
        assert_eq!(decide(&row_with_id, true, &obs_mismatch), Action::noop());

        // `Failed` row with terminal job still recovers via `apply_job`.
        let failed = base_row(RecordingStatus::Failed);
        let ours_for_row = complete_job("EG_row", None);
        let obs_failed = Observation {
            observed_at_ms: BASE_MS + 5_000,
            room_jobs: Some(vec![ours_for_row.clone()]),
            has_recorder: Some(false),
        };
        assert_eq!(
            decide(&failed, true, &obs_failed).status,
            StatusAction::ApplyJob(ours_for_row)
        );
    }

    #[test]
    fn rule2_all_subrules_and_edges() {
        // 2a: stopping -> stop unless Ending; also binds null egress_id.
        let mut stopping = base_row(RecordingStatus::Stopping);
        stopping.egress_id = None;
        let active = job("EG_new", EgressStatus::Active, Some(storage_key()));
        let obs = Observation {
            observed_at_ms: BASE_MS + 5_000,
            room_jobs: Some(vec![active]),
            has_recorder: Some(true),
        };
        assert_eq!(
            decide(&stopping, true, &obs),
            Action {
                bind_egress_id: Some("EG_new".to_owned()),
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::None,
                stop_egress_id: Some("EG_new".to_owned()),
            }
        );

        let ending = job("EG_row", EgressStatus::Ending, None);
        let stopping_with_id = base_row(RecordingStatus::Stopping);
        assert_eq!(
            decide(
                &stopping_with_id,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + 5_000,
                    room_jobs: Some(vec![ending]),
                    has_recorder: Some(true),
                },
            ),
            Action::noop()
        );

        // 2b: meeting not live in room -> stopping with `meeting_ended`, stop.
        let recording = base_row(RecordingStatus::Recording);
        let active_row = job("EG_row", EgressStatus::Active, None);
        assert_eq!(
            decide(
                &recording,
                false,
                &Observation {
                    observed_at_ms: BASE_MS + 5_000,
                    room_jobs: Some(vec![active_row.clone()]),
                    has_recorder: Some(true),
                },
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToStopping {
                    reason: RecordingEndReason::MeetingEnded,
                },
                stop_egress_id: Some("EG_row".to_owned()),
            }
        );

        // 2c: starting > 30 s and job not Active -> stopping with `start_timeout`, stop.
        let mut starting = base_row(RecordingStatus::Starting);
        starting.egress_id = None;
        let job_starting = job("EG_s", EgressStatus::Starting, Some(storage_key()));
        // Exactly 30_000 ms: binds id, does not timeout yet.
        assert_eq!(
            decide(
                &starting,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + STARTING_TIMEOUT_MS,
                    room_jobs: Some(vec![job_starting.clone()]),
                    has_recorder: Some(false),
                },
            ),
            Action {
                bind_egress_id: Some("EG_s".to_owned()),
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::None,
                stop_egress_id: None,
            }
        );
        // 30_001 ms: stopping with `start_timeout` and stop.
        assert_eq!(
            decide(
                &starting,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + STARTING_TIMEOUT_MS + 1,
                    room_jobs: Some(vec![job_starting]),
                    has_recorder: Some(false),
                },
            ),
            Action {
                bind_egress_id: Some("EG_s".to_owned()),
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToStopping {
                    reason: RecordingEndReason::StartTimeout,
                },
                stop_egress_id: Some("EG_s".to_owned()),
            }
        );

        // 2d: starting and job Active -> ApplyJob (`to_recording`).
        let job_active = job("EG_s", EgressStatus::Active, Some(storage_key()));
        assert_eq!(
            decide(
                &starting,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + STARTING_TIMEOUT_MS + 10_000,
                    room_jobs: Some(vec![job_active.clone()]),
                    has_recorder: Some(true),
                },
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ApplyJob(job_active),
                stop_egress_id: None,
            }
        );

        // 2e: recording > 4 h 5 min -> stopping with `max_duration`, stop.
        assert_eq!(
            decide(
                &recording,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + MAX_RECORDING_DURATION_MS,
                    room_jobs: Some(vec![active_row.clone()]),
                    has_recorder: Some(true),
                },
            ),
            Action::noop()
        );
        assert_eq!(
            decide(
                &recording,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + MAX_RECORDING_DURATION_MS + 1,
                    room_jobs: Some(vec![active_row]),
                    has_recorder: Some(true),
                },
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToStopping {
                    reason: RecordingEndReason::MaxDuration,
                },
                stop_egress_id: Some("EG_row".to_owned()),
            }
        );
    }

    #[test]
    fn rule3_and_rule4_edges_and_precedence() {
        let mut starting = base_row(RecordingStatus::Starting);
        starting.egress_id = None;

        // At exactly 30_000 ms with no job: nothing happens.
        assert_eq!(
            decide(
                &starting,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + STARTING_TIMEOUT_MS,
                    room_jobs: Some(Vec::new()),
                    has_recorder: Some(false),
                },
            ),
            Action::noop()
        );

        // At 30_001 ms with no job -> Rule 3: stopping with `start_timeout`.
        assert_eq!(
            decide(
                &starting,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + STARTING_TIMEOUT_MS + 1,
                    room_jobs: Some(Vec::new()),
                    has_recorder: Some(false),
                },
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToStopping {
                    reason: RecordingEndReason::StartTimeout,
                },
                stop_egress_id: None,
            }
        );

        // Rule 4 on Stopping with null `egress_id` and `host_stopped`: keeps reason after 60 s.
        let mut stopping = base_row(RecordingStatus::Stopping);
        stopping.egress_id = None;
        stopping.end_reason = Some(RecordingEndReason::HostStopped);
        // Exactly 60_000 ms -> lock stays held.
        assert_eq!(
            decide(
                &stopping,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + NO_JOB_GRACE_MS,
                    room_jobs: Some(Vec::new()),
                    has_recorder: Some(false),
                },
            ),
            Action::noop()
        );
        // 60_001 ms -> failed keeping `host_stopped`.
        assert_eq!(
            decide(
                &stopping,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + NO_JOB_GRACE_MS + 1,
                    room_jobs: Some(Vec::new()),
                    has_recorder: Some(false),
                },
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToFailed {
                    reason: RecordingEndReason::HostStopped,
                    rule: ReasonRule::KeepFirst,
                },
                stop_egress_id: None,
            }
        );

        // Rule 4 beats Rule 3 when Starting is > 60 s with no job, no egress_id, no recorder.
        assert_eq!(
            decide(
                &starting,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + NO_JOB_GRACE_MS + 1,
                    room_jobs: Some(Vec::new()),
                    has_recorder: Some(false),
                },
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToFailed {
                    reason: RecordingEndReason::StartTimeout,
                    rule: ReasonRule::KeepFirst,
                },
                stop_egress_id: None,
            }
        );

        // Rule 4 does NOT fire when recorder is present, or `egress_id` is set, or `has_recorder` failed.
        assert_eq!(
            decide(
                &stopping,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + NO_JOB_GRACE_MS + 1,
                    room_jobs: Some(Vec::new()),
                    has_recorder: Some(true),
                },
            ),
            Action::noop()
        );
        let mut stopping_with_id = stopping.clone();
        stopping_with_id.egress_id = Some("EG_stored_in_between".to_owned());
        assert_eq!(
            decide(
                &stopping_with_id,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + NO_JOB_GRACE_MS + 1,
                    room_jobs: Some(Vec::new()),
                    has_recorder: Some(false),
                },
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Set,
                status: StatusAction::None,
                stop_egress_id: None,
            }
        );
    }

    #[test]
    fn rule5_recorder_clear_set_and_25s_vs_95s_edges() {
        let mut recording = base_row(RecordingStatus::Recording);
        let active = job("EG_row", EgressStatus::Active, None);
        let ending = job("EG_row", EgressStatus::Ending, None);

        // `has_recorder == true` clears `recorder_left_at`.
        recording.recorder_left_at_ms = Some(BASE_MS + 1_000);
        assert_eq!(
            decide(
                &recording,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + 50_000,
                    room_jobs: Some(vec![active.clone()]),
                    has_recorder: Some(true),
                },
            )
            .recorder_left,
            RecorderLeftAction::Clear
        );

        // `recorder_left_at` set AFTER `observed_at` is not > 25 s.
        recording.recorder_left_at_ms = Some(BASE_MS + 60_000);
        assert_eq!(
            decide(
                &recording,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + 30_000,
                    room_jobs: Some(vec![active.clone()]),
                    has_recorder: Some(false),
                },
            ),
            Action::noop()
        );

        // `has_recorder == false` sets `recorder_left_at` when null.
        recording.recorder_left_at_ms = None;
        assert_eq!(
            decide(
                &recording,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + 1_000,
                    room_jobs: Some(vec![active.clone()]),
                    has_recorder: Some(false),
                },
            )
            .recorder_left,
            RecorderLeftAction::Set
        );

        // Recording + Active job: 25_000 ms stays active; 25_001 ms fails `egress_lost` and the
        // known id goes out as one last stop.
        recording.recorder_left_at_ms = Some(BASE_MS + 1_000);
        assert_eq!(
            decide(
                &recording,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + 1_000 + RECORDER_LEFT_GRACE_MS,
                    room_jobs: Some(vec![active.clone()]),
                    has_recorder: Some(false),
                },
            ),
            Action::noop()
        );
        let gone_25 = decide(
            &recording,
            true,
            &Observation {
                observed_at_ms: BASE_MS + 1_000 + RECORDER_LEFT_GRACE_MS + 1,
                room_jobs: Some(vec![active]),
                has_recorder: Some(false),
            },
        );
        assert_eq!(
            gone_25.status,
            StatusAction::ToFailed {
                reason: RecordingEndReason::EgressLost,
                rule: ReasonRule::Override,
            }
        );
        assert_eq!(gone_25.stop_egress_id, Some("EG_row".to_owned()));

        // Recording + Ending job uses 95 s grace, not 25 s; an Ending job is never stopped.
        assert_eq!(
            decide(
                &recording,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + 1_000 + ENDING_RECORDER_LEFT_GRACE_MS,
                    room_jobs: Some(vec![ending.clone()]),
                    has_recorder: Some(false),
                },
            ),
            Action::noop()
        );
        let gone_95 = decide(
            &recording,
            true,
            &Observation {
                observed_at_ms: BASE_MS + 1_000 + ENDING_RECORDER_LEFT_GRACE_MS + 1,
                room_jobs: Some(vec![ending]),
                has_recorder: Some(false),
            },
        );
        assert_eq!(
            gone_95.status,
            StatusAction::ToFailed {
                reason: RecordingEndReason::EgressLost,
                rule: ReasonRule::Override,
            }
        );
        assert_eq!(gone_95.stop_egress_id, None);

        // Stopping row uses 95 s grace and keeps `start_timeout`; the row's id still stops.
        let mut stopping = base_row(RecordingStatus::Stopping);
        stopping.end_reason = Some(RecordingEndReason::StartTimeout);
        stopping.recorder_left_at_ms = Some(BASE_MS + 1_000);
        assert_eq!(
            decide(
                &stopping,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + 1_000 + ENDING_RECORDER_LEFT_GRACE_MS,
                    room_jobs: Some(Vec::new()),
                    has_recorder: Some(false),
                },
            ),
            Action::noop()
        );
        let stopping_gone = decide(
            &stopping,
            true,
            &Observation {
                observed_at_ms: BASE_MS + 1_000 + ENDING_RECORDER_LEFT_GRACE_MS + 1,
                room_jobs: Some(Vec::new()),
                has_recorder: Some(false),
            },
        );
        assert_eq!(
            stopping_gone.status,
            StatusAction::ToFailed {
                reason: RecordingEndReason::StartTimeout,
                rule: ReasonRule::Override,
            }
        );
        assert_eq!(stopping_gone.stop_egress_id, Some("EG_row".to_owned()));

        // Stopping with null `egress_id` does not set `recorder_left_at`.
        stopping.egress_id = None;
        stopping.recorder_left_at_ms = None;
        assert_eq!(
            decide(
                &stopping,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + 5_000,
                    room_jobs: Some(Vec::new()),
                    has_recorder: Some(false),
                },
            ),
            Action::noop()
        );
    }

    #[test]
    fn rule6_and_failed_livekit_calls_and_rule_ordering() {
        // Both LiveKit calls fail:
        let failed_calls = |dt: i64| Observation {
            observed_at_ms: BASE_MS + dt,
            room_jobs: None,
            has_recorder: None,
        };

        // Starting > 30 s with LiveKit unreachable -> stopping with `start_timeout`.
        let mut starting = base_row(RecordingStatus::Starting);
        starting.egress_id = None;
        assert_eq!(
            decide(&starting, true, &failed_calls(STARTING_TIMEOUT_MS)),
            Action::noop()
        );
        assert_eq!(
            decide(&starting, true, &failed_calls(STARTING_TIMEOUT_MS + 1)),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToStopping {
                    reason: RecordingEndReason::StartTimeout,
                },
                stop_egress_id: None,
            }
        );

        // Recording > 4 h 5 min with LiveKit unreachable -> stopping with `max_duration` + stop.
        let recording = base_row(RecordingStatus::Recording);
        assert_eq!(
            decide(&recording, true, &failed_calls(MAX_RECORDING_DURATION_MS)),
            Action::noop()
        );
        assert_eq!(
            decide(
                &recording,
                true,
                &failed_calls(MAX_RECORDING_DURATION_MS + 1)
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToStopping {
                    reason: RecordingEndReason::MaxDuration,
                },
                stop_egress_id: Some("EG_row".to_owned()),
            }
        );

        // Stopping > 15 min with LiveKit unreachable -> failed; `host_stopped` becomes `egress_lost`,
        // `start_timeout` is kept.
        let stopping_host = base_row(RecordingStatus::Stopping);
        assert_eq!(
            decide(
                &stopping_host,
                true,
                &failed_calls(MAX_STOPPING_DURATION_MS)
            ),
            Action::noop()
        );
        assert_eq!(
            decide(
                &stopping_host,
                true,
                &failed_calls(MAX_STOPPING_DURATION_MS + 1)
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToFailed {
                    reason: RecordingEndReason::EgressLost,
                    rule: ReasonRule::Override,
                },
                stop_egress_id: Some("EG_row".to_owned()),
            }
        );
        let mut stopping_start_timeout = stopping_host.clone();
        stopping_start_timeout.end_reason = Some(RecordingEndReason::StartTimeout);
        let start_timeout_action = decide(
            &stopping_start_timeout,
            true,
            &failed_calls(MAX_STOPPING_DURATION_MS + 1),
        );
        assert_eq!(
            start_timeout_action.status,
            StatusAction::ToFailed {
                reason: RecordingEndReason::StartTimeout,
                rule: ReasonRule::Override,
            }
        );
        assert_eq!(
            start_timeout_action.stop_egress_id,
            Some("EG_row".to_owned())
        );

        // Rule 6 (> 15 min) beats Rule 2 (Active job) and Rule 5 (recorder present).
        let active_job = job("EG_row", EgressStatus::Active, None);
        let rule6_beats = decide(
            &stopping_host,
            true,
            &Observation {
                observed_at_ms: BASE_MS + MAX_STOPPING_DURATION_MS + 1,
                room_jobs: Some(vec![active_job]),
                has_recorder: Some(true),
            },
        );
        assert_eq!(
            rule6_beats.status,
            StatusAction::ToFailed {
                reason: RecordingEndReason::EgressLost,
                rule: ReasonRule::Override,
            }
        );
        assert_eq!(rule6_beats.stop_egress_id, Some("EG_row".to_owned()));

        // Rule 1 (terminal job) beats Rule 6 (> 15 min).
        let done_job = complete_job("EG_row", None);
        assert_eq!(
            decide(
                &stopping_host,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + MAX_STOPPING_DURATION_MS + 1,
                    room_jobs: Some(vec![done_job.clone()]),
                    has_recorder: Some(false),
                },
            )
            .status,
            StatusAction::ApplyJob(done_job)
        );

        // Rule 2: `!meeting_is_live_in_room` beats `starting + Active` -> `recording` and beats
        // `recording > 4 h 5 min` -> `max_duration`.
        let active_starting = job("EG_row", EgressStatus::Active, Some(storage_key()));
        assert_eq!(
            decide(
                &starting,
                false,
                &Observation {
                    observed_at_ms: BASE_MS + 5_000,
                    room_jobs: Some(vec![active_starting.clone()]),
                    has_recorder: Some(true),
                },
            )
            .status,
            StatusAction::ToStopping {
                reason: RecordingEndReason::MeetingEnded,
            }
        );
        assert_eq!(
            decide(
                &recording,
                false,
                &Observation {
                    observed_at_ms: BASE_MS + MAX_RECORDING_DURATION_MS + 1,
                    room_jobs: Some(vec![active_starting]),
                    has_recorder: Some(true),
                },
            )
            .status,
            StatusAction::ToStopping {
                reason: RecordingEndReason::MeetingEnded,
            }
        );

        // `list_room` failed + `has_recorder == false` on Recording > 25 s: sets `recorder_left_at`
        // if null, does NOT fail via Rule 5 because `list_room` failed (job might be Ending/Complete).
        let mut rec_left = recording.clone();
        rec_left.recorder_left_at_ms = Some(BASE_MS + 1_000);
        assert_eq!(
            decide(
                &rec_left,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + 35_000,
                    room_jobs: None,
                    has_recorder: Some(false),
                },
            ),
            Action::noop()
        );

        // `list_room` succeeded + `has_recorder` failed on Stopping: Rule 2 still stops Active job,
        // Rule 4 and Rule 5 do nothing.
        assert_eq!(
            decide(
                &stopping_host,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + 70_000,
                    room_jobs: Some(vec![job("EG_row", EgressStatus::Active, None)]),
                    has_recorder: None,
                },
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::None,
                stop_egress_id: Some("EG_row".to_owned()),
            }
        );
    }

    #[test]
    fn to_failed_returns_known_stop_egress_id_per_rule() {
        let failed_calls = |dt: i64| Observation {
            observed_at_ms: BASE_MS + dt,
            room_jobs: None,
            has_recorder: None,
        };

        // 15 minute rule with `list_room` unanswered: the row's known id still goes out as one
        // last stop after the commit.
        let stopping = base_row(RecordingStatus::Stopping);
        let unreachable = decide(&stopping, true, &failed_calls(MAX_STOPPING_DURATION_MS + 1));
        assert_eq!(
            unreachable.status,
            StatusAction::ToFailed {
                reason: RecordingEndReason::EgressLost,
                rule: ReasonRule::Override,
            }
        );
        assert_eq!(unreachable.stop_egress_id, Some("EG_row".to_owned()));

        // 15 minute rule with a matched Active job still stops; a matched Ending job is left to
        // finish on its own.
        let over_15_min = MAX_STOPPING_DURATION_MS + 1;
        let active_stop = decide(
            &stopping,
            true,
            &Observation {
                observed_at_ms: BASE_MS + over_15_min,
                room_jobs: Some(vec![job("EG_row", EgressStatus::Active, None)]),
                has_recorder: Some(false),
            },
        );
        assert_eq!(active_stop.stop_egress_id, Some("EG_row".to_owned()));
        let ending_stop = decide(
            &stopping,
            true,
            &Observation {
                observed_at_ms: BASE_MS + over_15_min,
                room_jobs: Some(vec![job("EG_row", EgressStatus::Ending, None)]),
                has_recorder: Some(false),
            },
        );
        assert_eq!(ending_stop.stop_egress_id, None);

        // Recorder-gone rule with no matched job (`list_room` ok): the row's id still stops.
        let mut stopping_gone = base_row(RecordingStatus::Stopping);
        stopping_gone.recorder_left_at_ms = Some(BASE_MS + 1_000);
        let no_job_stop = decide(
            &stopping_gone,
            true,
            &Observation {
                observed_at_ms: BASE_MS + 1_000 + ENDING_RECORDER_LEFT_GRACE_MS + 1,
                room_jobs: Some(Vec::new()),
                has_recorder: Some(false),
            },
        );
        assert_eq!(
            no_job_stop.status,
            StatusAction::ToFailed {
                reason: RecordingEndReason::EgressLost,
                rule: ReasonRule::Override,
            }
        );
        assert_eq!(no_job_stop.stop_egress_id, Some("EG_row".to_owned()));

        // Recorder-gone rule while binding a new id: the id being bound is what stops.
        let mut stopping_null = base_row(RecordingStatus::Stopping);
        stopping_null.egress_id = None;
        stopping_null.recorder_left_at_ms = Some(BASE_MS + 1_000);
        let bind_action = decide(
            &stopping_null,
            true,
            &Observation {
                observed_at_ms: BASE_MS + 1_000 + ENDING_RECORDER_LEFT_GRACE_MS + 1,
                room_jobs: Some(vec![job(
                    "EG_bound",
                    EgressStatus::Active,
                    Some(storage_key()),
                )]),
                has_recorder: Some(false),
            },
        );
        assert_eq!(
            bind_action.status,
            StatusAction::ToFailed {
                reason: RecordingEndReason::EgressLost,
                rule: ReasonRule::Override,
            }
        );
        assert_eq!(bind_action.bind_egress_id, Some("EG_bound".to_owned()));
        assert_eq!(bind_action.stop_egress_id, Some("EG_bound".to_owned()));

        // Rule 4 knows no id (`egress_id` null, nothing being bound): nothing to stop.
        let mut starting_null = base_row(RecordingStatus::Starting);
        starting_null.egress_id = None;
        let rule4 = decide(
            &starting_null,
            true,
            &Observation {
                observed_at_ms: BASE_MS + NO_JOB_GRACE_MS + 1,
                room_jobs: Some(Vec::new()),
                has_recorder: Some(false),
            },
        );
        assert_eq!(
            rule4.status,
            StatusAction::ToFailed {
                reason: RecordingEndReason::StartTimeout,
                rule: ReasonRule::KeepFirst,
            }
        );
        assert_eq!(rule4.stop_egress_id, None);
    }

    #[test]
    fn rule4_needs_a_confirmed_absent_recorder() {
        // Rule 4 requires `has_recorder == Some(false)`: a failed recorder check (`None`) must
        // never fail the row. Changing the condition to `!= Some(true)` (treating a failed check
        // as "no recorder") makes this test fail.
        let mut starting = base_row(RecordingStatus::Starting);
        starting.egress_id = None;
        assert_eq!(
            decide(
                &starting,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + NO_JOB_GRACE_MS + 1,
                    room_jobs: Some(Vec::new()),
                    has_recorder: None,
                },
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToStopping {
                    reason: RecordingEndReason::StartTimeout,
                },
                stop_egress_id: None,
            }
        );
    }

    #[test]
    fn starting_timeout_with_list_failed_stops_the_stored_id() {
        // A `starting` row past 30 s with a stored `egress_id` and a failed `list_room`: the row
        // moves to `stopping(start_timeout)` and the stored id still goes out as one last stop.
        // Removing that stop makes this test fail.
        let starting = base_row(RecordingStatus::Starting);
        assert_eq!(
            decide(
                &starting,
                true,
                &Observation {
                    observed_at_ms: BASE_MS + STARTING_TIMEOUT_MS + 1,
                    room_jobs: None,
                    has_recorder: None,
                },
            ),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToStopping {
                    reason: RecordingEndReason::StartTimeout,
                },
                stop_egress_id: Some("EG_row".to_owned()),
            }
        );
    }

    /// A starting row whose retry was already issued at `retry_at_ms`.
    fn retried_row(retry_at_ms: i64) -> RecordingRow {
        let mut row = base_row(RecordingStatus::Starting);
        row.start_retry_started_at_ms = Some(retry_at_ms);
        row
    }

    #[test]
    fn starting_row_whose_first_job_failed_asks_for_a_start_retry() {
        let row = base_row(RecordingStatus::Starting);
        let obs = Observation {
            observed_at_ms: BASE_MS + 20_000,
            room_jobs: Some(vec![job(
                "EG_row",
                EgressStatus::Failed,
                Some(storage_key()),
            )]),
            has_recorder: Some(false),
        };
        assert_eq!(
            decide(&row, true, &obs),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::StartFailed,
                stop_egress_id: None,
            }
        );
    }

    #[test]
    fn starting_row_without_egress_id_binds_its_failed_key_job_and_asks_for_a_retry() {
        // The server stopped before it saved the egress id, so only the job's key identifies it.
        let mut row = base_row(RecordingStatus::Starting);
        row.egress_id = None;
        let obs = Observation {
            observed_at_ms: BASE_MS + 20_000,
            room_jobs: Some(vec![job(
                "EG_row",
                EgressStatus::Failed,
                Some(storage_key()),
            )]),
            has_recorder: Some(false),
        };
        assert_eq!(
            decide(&row, true, &obs),
            Action {
                bind_egress_id: Some("EG_row".to_owned()),
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::StartFailed,
                stop_egress_id: None,
            }
        );
    }

    #[test]
    fn start_failed_job_for_a_meeting_that_is_not_live_ends_without_a_retry() {
        let row = base_row(RecordingStatus::Starting);
        let obs = Observation {
            observed_at_ms: BASE_MS + 20_000,
            room_jobs: Some(vec![job(
                "EG_row",
                EgressStatus::Failed,
                Some(storage_key()),
            )]),
            has_recorder: Some(false),
        };
        assert_eq!(
            decide(&row, false, &obs).status,
            StatusAction::ToFailed {
                reason: RecordingEndReason::StartFailed,
                rule: ReasonRule::KeepFirst,
            }
        );
    }

    #[test]
    fn recording_row_whose_job_fails_still_ends_as_egress_lost() {
        let row = base_row(RecordingStatus::Recording);
        let failed = job("EG_row", EgressStatus::Failed, Some(storage_key()));
        let obs = Observation {
            observed_at_ms: BASE_MS + 20_000,
            room_jobs: Some(vec![failed.clone()]),
            has_recorder: Some(false),
        };
        assert_eq!(
            decide(&row, true, &obs),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ApplyJob(failed),
                stop_egress_id: None,
            }
        );
    }

    #[test]
    fn start_timeout_counts_from_the_retry_not_the_first_start() {
        // 45 s after the recording began but 25 s after its retry: still within the 30 s start.
        let row = retried_row(BASE_MS + 20_000);
        let obs = Observation {
            observed_at_ms: BASE_MS + 45_000,
            room_jobs: Some(vec![job(
                "EG_row",
                EgressStatus::Starting,
                Some(storage_key()),
            )]),
            has_recorder: Some(false),
        };
        assert_eq!(
            decide(&row, true, &obs),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::None,
                stop_egress_id: None,
            }
        );
    }

    #[test]
    fn start_timeout_still_applies_thirty_seconds_after_the_retry() {
        let row = retried_row(BASE_MS + 20_000);
        let obs = Observation {
            observed_at_ms: BASE_MS + 51_000,
            room_jobs: Some(vec![job(
                "EG_row",
                EgressStatus::Starting,
                Some(storage_key()),
            )]),
            has_recorder: Some(false),
        };
        assert_eq!(
            decide(&row, true, &obs),
            Action {
                bind_egress_id: None,
                recorder_left: RecorderLeftAction::Keep,
                status: StatusAction::ToStopping {
                    reason: RecordingEndReason::StartTimeout,
                },
                stop_egress_id: Some("EG_row".to_owned()),
            }
        );
    }
}
