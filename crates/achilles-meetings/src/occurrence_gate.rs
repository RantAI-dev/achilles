//! The calendar occurrence join gate: a scheduled meeting backed by a calendar event refuses a
//! join whose target occurrence is cancelled or whose series has ended. Every occurrence of a
//! series shares one meeting, so the answer comes from the `ConferenceOccurrences` port at the
//! database `now` and, for a live session, at its `started_at`.

use std::sync::Arc;

use achilles_core::meetings::{AvailabilityError, ConferenceOccurrences, OccurrenceState};
use uuid::Uuid;

use crate::error::MeetingError;
use crate::service::MeetingService;
use crate::types::{AdmissionState, MeetingKind, MeetingStatus, ParticipantRole};

impl MeetingService {
    /// Binds the calendar occurrence lookup the join gate consults. Without it, joins behave
    /// exactly as they did before the gate existed.
    #[must_use]
    pub fn with_occurrences(mut self, occurrences: Arc<dyn ConferenceOccurrences>) -> Self {
        self.occurrences = Some(occurrences);
        self
    }

    /// Fetches the answers the gate needs for one join attempt, when the meeting is a scheduled
    /// calendar-backed meeting and a port is bound. The answers are taken before the join
    /// transaction starts; the port is never called on a transaction connection.
    pub(crate) async fn occurrence_precheck(
        &self,
        kind: MeetingKind,
        calendar_event_id: Option<Uuid>,
        org_id: Uuid,
        is_live: bool,
        started_at_ms: Option<i64>,
        now_ms: i64,
    ) -> Result<Option<OccurrencePrecheck>, MeetingError> {
        let Some(port) = &self.occurrences else {
            return Ok(None);
        };
        if kind != MeetingKind::Scheduled {
            return Ok(None);
        }
        let Some(calendar_event_id) = calendar_event_id else {
            return Ok(None);
        };
        OccurrencePrecheck::fetch(
            port.as_ref(),
            org_id,
            calendar_event_id,
            is_live,
            started_at_ms,
            now_ms,
        )
        .await
        .map(Some)
    }
}

/// The port answers for one join attempt: at the database `now`, and at the meeting's
/// `started_at` when the pre-lock read saw a live session.
#[derive(Clone, Copy, Debug)]
pub(crate) struct OccurrencePrecheck {
    now: OccurrenceState,
    started: Option<OccurrenceState>,
    pre_started_at_ms: Option<i64>,
}

fn port_failed(org_id: Uuid, calendar_event_id: Uuid, err: AvailabilityError) -> MeetingError {
    // Fail closed: a join we cannot place against the calendar is refused, never waved through.
    tracing::error!(
        org_id = %org_id,
        calendar_event_id = %calendar_event_id,
        error = %err,
        "conference occurrence lookup failed; refusing join"
    );
    MeetingError::Internal(format!("conference occurrence lookup failed: {err}"))
}

impl OccurrencePrecheck {
    pub(crate) async fn fetch(
        port: &dyn ConferenceOccurrences,
        org_id: Uuid,
        calendar_event_id: Uuid,
        is_live: bool,
        started_at_ms: Option<i64>,
        now_ms: i64,
    ) -> Result<Self, MeetingError> {
        let now = port
            .occurrence_at(org_id, calendar_event_id, now_ms)
            .await
            .map_err(|err| port_failed(org_id, calendar_event_id, err))?;
        let started = if is_live {
            let started_ms = started_at_ms.ok_or_else(|| {
                MeetingError::Internal("live meeting missing started_at".to_owned())
            })?;
            Some(
                port.occurrence_at(org_id, calendar_event_id, started_ms)
                    .await
                    .map_err(|err| port_failed(org_id, calendar_event_id, err))?,
            )
        } else {
            None
        };
        Ok(Self {
            now,
            started,
            pre_started_at_ms: started_at_ms,
        })
    }

    /// The decision for the pre-lock read: the live rule when it saw a live session, the idle
    /// rule otherwise.
    pub(crate) fn check_pre_read(&self) -> Result<(), MeetingError> {
        decide(self.now, self.started)
    }

    /// The decision once the meeting row is locked. The live rule applies only when the locked
    /// row is the same live session the pre-lock read saw (same `started_at`); a meeting that
    /// went idle to live in between has a `started_at` of about now, so the idle rule with the
    /// `now` answer is the right one.
    pub(crate) fn check_locked(
        &self,
        locked_status: &str,
        locked_started_at_ms: Option<i64>,
    ) -> Result<(), MeetingError> {
        if locked_status == MeetingStatus::Ended.as_str() {
            return Err(MeetingError::MeetingEnded);
        }
        let same_session = locked_status == MeetingStatus::Live.as_str()
            && self.pre_started_at_ms.is_some()
            && locked_started_at_ms == self.pre_started_at_ms;
        decide(self.now, if same_session { self.started } else { None })
    }
}

/// The join decision over the port answers `A_now` (at the database `now`) and `A_start` (at a
/// live session's `started_at`, when known):
///
/// 1. `A_now` is `Open` -> allow.
/// 2. `A_start` is `Open` -> allow (an overrunning session stays joinable).
/// 3. `A_start` is `Cancelled` -> refuse as occurrence-cancelled; `SeriesEnded` -> meeting-ended.
/// 4. `A_now` is `Cancelled` -> refuse as occurrence-cancelled; `SeriesEnded` -> meeting-ended.
/// 5. Otherwise (`None`, between occurrences) -> allow.
fn decide(now: OccurrenceState, started: Option<OccurrenceState>) -> Result<(), MeetingError> {
    if matches!(now, OccurrenceState::Open { .. }) {
        return Ok(());
    }
    if let Some(started_state) = started {
        match started_state {
            OccurrenceState::Open { .. } => return Ok(()),
            OccurrenceState::Cancelled { .. } => {
                return Err(MeetingError::MeetingOccurrenceCancelled);
            }
            OccurrenceState::SeriesEnded => return Err(MeetingError::MeetingEnded),
            OccurrenceState::None => {}
        }
    }
    match now {
        OccurrenceState::Cancelled { .. } => Err(MeetingError::MeetingOccurrenceCancelled),
        OccurrenceState::SeriesEnded => Err(MeetingError::MeetingEnded),
        OccurrenceState::Open { .. } | OccurrenceState::None => Ok(()),
    }
}

pub(crate) fn check_join_eligible(
    status: &str,
    is_locked: bool,
    role: &str,
    admission_state: &str,
    kind: MeetingKind,
) -> Result<(), MeetingError> {
    if status == MeetingStatus::Ended.as_str() {
        return Err(MeetingError::MeetingEnded);
    }
    let is_host = role == ParticipantRole::Host.as_str();
    if is_locked && !is_host {
        return Err(MeetingError::MeetingLocked);
    }
    if !is_host || kind == MeetingKind::Call {
        if admission_state == AdmissionState::Rejected.as_str() {
            return Err(MeetingError::MeetingRejected);
        }
        if admission_state != AdmissionState::Admitted.as_str() {
            return Err(MeetingError::MeetingNotAdmitted);
        }
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use achilles_core::meetings::BoxFuture;

    use super::*;

    const OPEN: OccurrenceState = OccurrenceState::Open {
        start_ms: 1_000,
        end_ms: 2_000,
    };
    const CANCELLED: OccurrenceState = OccurrenceState::Cancelled {
        start_ms: 1_000,
        end_ms: 2_000,
    };

    #[test]
    fn decide_allows_when_now_is_open_even_if_the_session_occurrence_was_cancelled() {
        assert!(decide(OPEN, Some(CANCELLED)).is_ok());
        assert!(decide(OPEN, None).is_ok());
    }

    #[test]
    fn decide_allows_an_overrunning_session_whose_start_was_open() {
        assert!(decide(CANCELLED, Some(OPEN)).is_ok());
        assert!(decide(OccurrenceState::SeriesEnded, Some(OPEN)).is_ok());
    }

    #[test]
    fn decide_refuses_when_the_sessions_own_occurrence_was_cancelled_or_ended() {
        assert!(matches!(
            decide(CANCELLED, Some(CANCELLED)),
            Err(MeetingError::MeetingOccurrenceCancelled)
        ));
        assert!(matches!(
            decide(OccurrenceState::None, Some(CANCELLED)),
            Err(MeetingError::MeetingOccurrenceCancelled)
        ));
        assert!(matches!(
            decide(OccurrenceState::None, Some(OccurrenceState::SeriesEnded)),
            Err(MeetingError::MeetingEnded)
        ));
    }

    #[test]
    fn decide_applies_the_idle_rule_without_a_session_answer() {
        assert!(matches!(
            decide(CANCELLED, None),
            Err(MeetingError::MeetingOccurrenceCancelled)
        ));
        assert!(matches!(
            decide(CANCELLED, Some(OccurrenceState::None)),
            Err(MeetingError::MeetingOccurrenceCancelled)
        ));
        assert!(matches!(
            decide(OccurrenceState::SeriesEnded, None),
            Err(MeetingError::MeetingEnded)
        ));
        assert!(decide(OccurrenceState::None, None).is_ok());
        assert!(decide(OccurrenceState::None, Some(OccurrenceState::None)).is_ok());
    }

    #[test]
    fn check_locked_applies_the_live_rule_only_to_the_same_session() {
        let precheck = OccurrencePrecheck {
            now: CANCELLED,
            started: Some(OPEN),
            pre_started_at_ms: Some(100),
        };
        // Same live session (same started_at): the overrun rule allows.
        assert!(precheck.check_locked("live", Some(100)).is_ok());
        // A different session started in between: the idle rule with A_now refuses.
        assert!(matches!(
            precheck.check_locked("live", Some(200)),
            Err(MeetingError::MeetingOccurrenceCancelled)
        ));
        assert!(matches!(
            precheck.check_locked("idle", None),
            Err(MeetingError::MeetingOccurrenceCancelled)
        ));
        assert!(matches!(
            precheck.check_locked("ended", Some(100)),
            Err(MeetingError::MeetingEnded)
        ));
    }

    struct FailingPort;

    impl ConferenceOccurrences for FailingPort {
        fn occurrence_at<'a>(
            &'a self,
            _org_id: Uuid,
            _calendar_event_id: Uuid,
            _at_ms: i64,
        ) -> BoxFuture<'a, Result<OccurrenceState, AvailabilityError>> {
            Box::pin(async { Err(AvailabilityError("boom".to_owned())) })
        }
    }

    #[tokio::test]
    async fn a_port_error_refuses_the_fetch_fail_closed() {
        let err = OccurrencePrecheck::fetch(&FailingPort, Uuid::nil(), Uuid::nil(), false, None, 0)
            .await
            .expect_err("a failing port must refuse");
        assert!(matches!(err, MeetingError::Internal(_)), "{err:?}");
    }
}
