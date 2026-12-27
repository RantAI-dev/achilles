//! Pure decision logic for a `rust` recording in the comparing task (`decide_rust`). It reads the
//! rows only: this recorder works from its job row, so no media server is asked.

use super::decide::{MAX_RECORDING_DURATION_MS, MAX_STOPPING_DURATION_MS};
use super::transitions::{ReasonRule, RecordingRow};
use super::types::{RecorderBackend, RecordingEndReason, RecordingStatus};

/// How long a capture job may wait for its first claim.
const CLAIM_TIMEOUT_MS: i64 = 60_000;
/// How long a recording may stay `starting`, claimed or not.
const STARTING_TIMEOUT_MS: i64 = 90_000;
/// How long after the end of its lease a capture worker counts as lost.
const LEASE_GRACE_MS: i64 = 45_000;
/// How far apart the two sightings of a lapsed lease must be at least. After some time without the
/// database the first pass can run before the worker's next renewal, and one sighting would end a
/// healthy recording.
const LAPSED_CONFIRM_MS: i64 = 5_000;

/// Where the capture job stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CaptureState {
    Queued,
    Running {
        lease_until_ms: i64,
    },
    /// `done` or `failed`.
    Closed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CaptureJob {
    pub fence: i64,
    pub state: CaptureState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ComposeJob {
    pub deadline_ms: Option<i64>,
}

/// A capture lease that a pass saw lapsed: whose claim it was, and when it was first seen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct LapsedLease {
    pub fence: i64,
    pub first_seen_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RustAction {
    None,
    ToStopping {
        reason: RecordingEndReason,
    },
    /// End the capture and lock its worker out: `composing` with a log, `failed` without one.
    CloseCapture {
        reason: RecordingEndReason,
        rule: ReasonRule,
    },
    /// Give up on the file: the compose deadline has passed.
    CloseCompose,
}

/// What a pass does with one row, and what the next pass must know about it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct RustDecision {
    pub action: RustAction,
    pub remember: Option<LapsedLease>,
}

impl RustDecision {
    const NOTHING: Self = Self {
        action: RustAction::None,
        remember: None,
    };
}

/// Decides what the comparing pass does with a `rust` row at `now_ms`. `seen_before` is what the
/// pass right before this one returned in `remember` for the same recording. An `egress` row is
/// never decided here: the answer is always "nothing".
pub(crate) fn decide_rust(
    row: &RecordingRow,
    capture_job: Option<&CaptureJob>,
    compose_job: Option<&ComposeJob>,
    meeting_is_live_in_room: bool,
    now_ms: i64,
    seen_before: Option<LapsedLease>,
) -> RustDecision {
    if row.recorder_backend != RecorderBackend::Rust {
        return RustDecision::NOTHING;
    }
    if row.status == RecordingStatus::Composing {
        let deadline_ms = compose_job.and_then(|job| job.deadline_ms);
        return RustDecision {
            action: if deadline_ms.is_some_and(|deadline_ms| now_ms >= deadline_ms) {
                RustAction::CloseCompose
            } else {
                RustAction::None
            },
            remember: None,
        };
    }
    if !row.status.is_active() {
        return RustDecision::NOTHING;
    }

    let lapsed = lapsed_lease(capture_job, now_ms, seen_before);
    let age_ms = now_ms.saturating_sub(row.started_at_ms);

    if row.status != RecordingStatus::Stopping {
        let reason = if !meeting_is_live_in_room {
            Some(RecordingEndReason::MeetingEnded)
        } else if row.status == RecordingStatus::Recording && age_ms > MAX_RECORDING_DURATION_MS {
            Some(RecordingEndReason::MaxDuration)
        } else {
            None
        };
        if let Some(reason) = reason {
            return RustDecision {
                action: RustAction::ToStopping { reason },
                remember: lapsed,
            };
        }
    }

    let is_unclaimed = capture_job.is_some_and(|job| job.state == CaptureState::Queued);
    if (is_unclaimed && age_ms > CLAIM_TIMEOUT_MS)
        || (row.status == RecordingStatus::Starting && age_ms > STARTING_TIMEOUT_MS)
    {
        return close_capture(RecordingEndReason::StartTimeout, ReasonRule::KeepFirst);
    }

    let is_confirmed = lapsed
        .is_some_and(|lapsed| now_ms.saturating_sub(lapsed.first_seen_ms) >= LAPSED_CONFIRM_MS);
    let stop_since_ms = row.stop_requested_at_ms.unwrap_or(row.started_at_ms);
    let is_stuck = row.status == RecordingStatus::Stopping
        && now_ms.saturating_sub(stop_since_ms) > MAX_STOPPING_DURATION_MS;
    if is_confirmed || is_stuck {
        return close_capture(RecordingEndReason::EgressLost, ReasonRule::Override);
    }

    RustDecision {
        action: RustAction::None,
        remember: lapsed,
    }
}

const fn close_capture(reason: RecordingEndReason, rule: ReasonRule) -> RustDecision {
    RustDecision {
        action: RustAction::CloseCapture { reason, rule },
        remember: None,
    }
}

/// The lapsed lease this pass sees, if any. It keeps the time of the first sighting while the
/// claim is the same one.
fn lapsed_lease(
    capture_job: Option<&CaptureJob>,
    now_ms: i64,
    seen_before: Option<LapsedLease>,
) -> Option<LapsedLease> {
    let job = capture_job?;
    let CaptureState::Running { lease_until_ms } = job.state else {
        return None;
    };
    if now_ms.saturating_sub(lease_until_ms) <= LEASE_GRACE_MS {
        return None;
    }
    Some(
        seen_before
            .filter(|seen| seen.fence == job.fence)
            .unwrap_or(LapsedLease {
                fence: job.fence,
                first_seen_ms: now_ms,
            }),
    )
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use uuid::Uuid;

    use super::*;

    /// Start of the recording.
    const T0: i64 = 1_800_000_000_000;
    const HOUR_MS: i64 = 3_600_000;

    fn row(status: RecordingStatus) -> RecordingRow {
        let has_ended = matches!(
            status,
            RecordingStatus::Composing
                | RecordingStatus::Processing
                | RecordingStatus::Ready
                | RecordingStatus::Failed
        );
        let has_reason = has_ended || status == RecordingStatus::Stopping;
        RecordingRow {
            id: Uuid::nil(),
            org_id: Uuid::nil(),
            meeting_id: Uuid::nil(),
            session_number: 1,
            status,
            recorder_backend: RecorderBackend::Rust,
            missing_people: false,
            missing_pictures: false,
            livekit_room_name: "m_room".to_owned(),
            storage_key: "egress/org/rec.mp4".to_owned(),
            egress_id: None,
            started_by: None,
            started_at_ms: T0,
            stop_requested_at_ms: (status == RecordingStatus::Stopping).then_some(T0),
            start_retry_started_at_ms: None,
            start_failed_egress_id: None,
            recorder_left_at_ms: None,
            ended_at_ms: has_ended.then_some(T0),
            end_reason: has_reason.then_some(RecordingEndReason::HostStopped),
            duration_seconds: None,
            size_bytes: None,
            blob_id: None,
            processing_attempts: 0,
            processing_lease_until_ms: None,
            processing_next_at_ms: None,
            created_at_ms: T0,
            updated_at_ms: T0,
        }
    }

    fn running(fence: i64, lease_until_ms: i64) -> CaptureJob {
        CaptureJob {
            fence,
            state: CaptureState::Running { lease_until_ms },
        }
    }

    const QUEUED: CaptureJob = CaptureJob {
        fence: 0,
        state: CaptureState::Queued,
    };

    const fn close(reason: RecordingEndReason, rule: ReasonRule) -> RustDecision {
        RustDecision {
            action: RustAction::CloseCapture { reason, rule },
            remember: None,
        }
    }

    const fn lapsed(fence: i64, first_seen_ms: i64) -> Option<LapsedLease> {
        Some(LapsedLease {
            fence,
            first_seen_ms,
        })
    }

    const START_TIMEOUT: RustDecision =
        close(RecordingEndReason::StartTimeout, ReasonRule::KeepFirst);
    const LOST: RustDecision = close(RecordingEndReason::EgressLost, ReasonRule::Override);

    #[test]
    fn a_healthy_recording_is_left_alone() {
        for (status, age_ms) in [
            (RecordingStatus::Starting, 10_000),
            (RecordingStatus::Recording, HOUR_MS),
            (RecordingStatus::Stopping, 60_000),
        ] {
            let now = T0 + age_ms;
            let job = running(1, now + 15_000);
            assert_eq!(
                decide_rust(&row(status), Some(&job), None, true, now, None),
                RustDecision::NOTHING,
                "{status:?}"
            );
        }
    }

    #[test]
    fn a_meeting_that_is_no_longer_live_stops_the_recording_once() {
        let now = T0 + 10_000;
        let job = running(1, now + 15_000);
        for status in [RecordingStatus::Starting, RecordingStatus::Recording] {
            assert_eq!(
                decide_rust(&row(status), Some(&job), None, false, now, None).action,
                RustAction::ToStopping {
                    reason: RecordingEndReason::MeetingEnded
                },
                "{status:?}"
            );
        }
        let stopping = row(RecordingStatus::Stopping);
        assert_eq!(
            decide_rust(&stopping, Some(&job), None, false, now, None),
            RustDecision::NOTHING
        );
    }

    #[test]
    fn a_recording_stops_after_the_length_limit() {
        let limit = 4 * HOUR_MS + 5 * 60_000;
        for (age_ms, expected) in [
            (limit - 1_000, RustAction::None),
            (limit, RustAction::None),
            (
                limit + 1_000,
                RustAction::ToStopping {
                    reason: RecordingEndReason::MaxDuration,
                },
            ),
        ] {
            let now = T0 + age_ms;
            let job = running(1, now + 15_000);
            let recording = row(RecordingStatus::Recording);
            assert_eq!(
                decide_rust(&recording, Some(&job), None, true, now, None).action,
                expected,
                "{age_ms}"
            );
        }
        // A start that nobody looked at for that long did not last long, it never began.
        let starting = row(RecordingStatus::Starting);
        assert_eq!(
            decide_rust(&starting, Some(&QUEUED), None, true, T0 + 2 * limit, None),
            START_TIMEOUT
        );
    }

    #[test]
    fn a_capture_nobody_claimed_ends_after_a_minute() {
        for (age_ms, expected) in [
            (59_000, RustDecision::NOTHING),
            (60_000, RustDecision::NOTHING),
            (61_000, START_TIMEOUT),
        ] {
            // A stop does not change this, and it keeps the reason it wrote.
            for status in [RecordingStatus::Starting, RecordingStatus::Stopping] {
                assert_eq!(
                    decide_rust(&row(status), Some(&QUEUED), None, true, T0 + age_ms, None),
                    expected,
                    "{status:?} {age_ms}"
                );
            }
        }
    }

    #[test]
    fn a_claimed_start_ends_after_ninety_seconds() {
        for (age_ms, expected) in [
            (61_000, RustDecision::NOTHING),
            (89_000, RustDecision::NOTHING),
            (90_000, RustDecision::NOTHING),
            (91_000, START_TIMEOUT),
        ] {
            let now = T0 + age_ms;
            let job = running(1, now + 15_000);
            let starting = row(RecordingStatus::Starting);
            assert_eq!(
                decide_rust(&starting, Some(&job), None, true, now, None),
                expected,
                "{age_ms}"
            );
            let recording = row(RecordingStatus::Recording);
            assert_eq!(
                decide_rust(&recording, Some(&job), None, true, now, None),
                RustDecision::NOTHING,
                "a joined recorder has no start limit: {age_ms}"
            );
        }
    }

    #[test]
    fn a_lease_counts_as_lapsed_after_its_grace() {
        let now = T0 + HOUR_MS;
        for status in [RecordingStatus::Recording, RecordingStatus::Stopping] {
            let mut row = row(status);
            row.stop_requested_at_ms = row.stop_requested_at_ms.map(|_| now - 60_000);
            for (ago_ms, remember) in [(44_000, None), (45_000, None), (46_000, lapsed(3, now))] {
                let job = running(3, now - ago_ms);
                assert_eq!(
                    decide_rust(&row, Some(&job), None, true, now, None),
                    RustDecision {
                        action: RustAction::None,
                        remember
                    },
                    "one sighting only remembers: {status:?} {ago_ms}"
                );
            }
        }
    }

    #[test]
    fn a_lapsed_lease_ends_the_capture_at_the_second_sighting_of_the_same_claim() {
        let first = T0 + HOUR_MS;
        let recording = row(RecordingStatus::Recording);
        let job = running(3, first - 46_000);

        for (apart_ms, expected) in [
            (
                4_000,
                RustDecision {
                    action: RustAction::None,
                    remember: lapsed(3, first),
                },
            ),
            (5_000, LOST),
            (10_000, LOST),
        ] {
            assert_eq!(
                decide_rust(
                    &recording,
                    Some(&job),
                    None,
                    true,
                    first + apart_ms,
                    lapsed(3, first)
                ),
                expected,
                "{apart_ms}"
            );
        }

        // Somebody took over in between and lapsed as well: the count starts again.
        assert_eq!(
            decide_rust(
                &recording,
                Some(&running(4, first - 40_000)),
                None,
                true,
                first + 10_000,
                lapsed(3, first)
            ),
            RustDecision {
                action: RustAction::None,
                remember: lapsed(4, first + 10_000)
            }
        );
        // The worker renewed in between: forgotten.
        assert_eq!(
            decide_rust(
                &recording,
                Some(&running(3, first + 20_000)),
                None,
                true,
                first + 10_000,
                lapsed(3, first)
            ),
            RustDecision::NOTHING
        );
    }

    #[test]
    fn a_lapse_seen_while_the_recording_stops_counts_as_the_first_sighting() {
        let now = T0 + HOUR_MS;
        let job = running(2, now - 60_000);
        assert_eq!(
            decide_rust(
                &row(RecordingStatus::Recording),
                Some(&job),
                None,
                false,
                now,
                None
            ),
            RustDecision {
                action: RustAction::ToStopping {
                    reason: RecordingEndReason::MeetingEnded
                },
                remember: lapsed(2, now)
            }
        );
    }

    #[test]
    fn a_stop_that_takes_longer_than_fifteen_minutes_ends_the_capture() {
        let mut stopping = row(RecordingStatus::Stopping);
        stopping.stop_requested_at_ms = Some(T0 + HOUR_MS);
        for (since_stop_ms, expected) in [
            (14 * 60_000, RustDecision::NOTHING),
            (15 * 60_000, RustDecision::NOTHING),
            (16 * 60_000, LOST),
        ] {
            let now = T0 + HOUR_MS + since_stop_ms;
            // The lease is alive: a worker that renews without an end is not waited for.
            let job = running(1, now + 15_000);
            assert_eq!(
                decide_rust(&stopping, Some(&job), None, true, now, None),
                expected,
                "{since_stop_ms}"
            );
        }
        // Also without an open capture job.
        let closed = CaptureJob {
            fence: 2,
            state: CaptureState::Closed,
        };
        for job in [None, Some(&closed)] {
            assert_eq!(
                decide_rust(&stopping, job, None, true, T0 + 2 * HOUR_MS, None),
                LOST
            );
        }
    }

    #[test]
    fn a_composing_recording_ends_at_its_deadline() {
        let deadline = T0 + 72 * HOUR_MS;
        let composing = row(RecordingStatus::Composing);
        let compose = ComposeJob {
            deadline_ms: Some(deadline),
        };
        // The capture job of a composing row is closed, whatever its lease said.
        let capture = CaptureJob {
            fence: 1,
            state: CaptureState::Closed,
        };
        for (now, action) in [
            (deadline - 1_000, RustAction::None),
            (deadline, RustAction::CloseCompose),
            (deadline + 1_000, RustAction::CloseCompose),
        ] {
            // Whether the meeting is still live makes no difference.
            for is_live in [true, false] {
                assert_eq!(
                    decide_rust(
                        &composing,
                        Some(&capture),
                        Some(&compose),
                        is_live,
                        now,
                        lapsed(1, T0)
                    ),
                    RustDecision {
                        action,
                        remember: None
                    }
                );
            }
        }
        for compose in [None, Some(&ComposeJob { deadline_ms: None })] {
            assert_eq!(
                decide_rust(&composing, None, compose, true, deadline + HOUR_MS, None),
                RustDecision::NOTHING
            );
        }
    }

    #[test]
    fn a_row_that_is_past_its_work_and_an_egress_row_are_never_touched() {
        let now = T0 + 100 * HOUR_MS;
        let compose = ComposeJob {
            deadline_ms: Some(T0),
        };
        let captures = [
            None,
            Some(QUEUED),
            Some(running(1, T0)),
            Some(CaptureJob {
                fence: 1,
                state: CaptureState::Closed,
            }),
        ];
        for (backend, statuses) in [
            (
                RecorderBackend::Rust,
                &[
                    RecordingStatus::Processing,
                    RecordingStatus::Ready,
                    RecordingStatus::Failed,
                ][..],
            ),
            (
                RecorderBackend::Egress,
                &[
                    RecordingStatus::Starting,
                    RecordingStatus::Recording,
                    RecordingStatus::Stopping,
                    RecordingStatus::Composing,
                    RecordingStatus::Processing,
                    RecordingStatus::Ready,
                    RecordingStatus::Failed,
                ][..],
            ),
        ] {
            for &status in statuses {
                for capture in &captures {
                    for is_live in [true, false] {
                        let mut row = row(status);
                        row.recorder_backend = backend;
                        assert_eq!(
                            decide_rust(
                                &row,
                                capture.as_ref(),
                                Some(&compose),
                                is_live,
                                now,
                                lapsed(1, T0)
                            ),
                            RustDecision::NOTHING,
                            "{backend:?} {status:?} {capture:?}"
                        );
                    }
                }
            }
        }
    }
}
