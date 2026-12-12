//! The series-ended join gate: a scheduled, calendar-backed meeting asks the calendar
//! (`ConferenceSeries`) once before the join transaction whether its series has ended.
//! The answer is used only under the meeting row lock, and only when the locked meeting
//! is idle: a live meeting is never refused for calendar reasons, and one cancelled
//! occurrence never ends the series.

use std::sync::Arc;

use achilles_core::meetings::{AvailabilityError, ConferenceSeries};
use uuid::Uuid;

use crate::error::MeetingError;
use crate::service::MeetingService;
use crate::types::{MeetingKind, MeetingStatus};

impl MeetingService {
    /// Binds the calendar series lookup the join gate consults. Without it, joins behave
    /// exactly as they did before the gate existed.
    #[must_use]
    pub fn with_series(mut self, series: Arc<dyn ConferenceSeries>) -> Self {
        self.series = Some(series);
        self
    }

    /// Asks the series port once for one join attempt, when the meeting is a scheduled
    /// calendar-backed meeting and a port is bound. The call happens before the join
    /// transaction starts; the port is never called on a transaction connection. A port
    /// error is kept in the answer, to be judged under the meeting row lock.
    pub(crate) async fn series_precheck(
        &self,
        kind: MeetingKind,
        calendar_event_id: Option<Uuid>,
        org_id: Uuid,
        now_ms: i64,
    ) -> Option<SeriesPrecheck> {
        let port = self.series.as_ref()?;
        if kind != MeetingKind::Scheduled {
            return None;
        }
        let calendar_event_id = calendar_event_id?;
        Some(SeriesPrecheck::fetch(port.as_ref(), org_id, calendar_event_id, now_ms).await)
    }
}

/// The series port's answer for one join attempt, taken before the join transaction.
#[derive(Debug)]
pub(crate) struct SeriesPrecheck {
    answer: Result<bool, MeetingError>,
}

fn port_failed(org_id: Uuid, calendar_event_id: Uuid, err: AvailabilityError) -> MeetingError {
    // Fail closed when the locked meeting turns out idle; a live meeting ignores it below.
    tracing::error!(
        org_id = %org_id,
        calendar_event_id = %calendar_event_id,
        error = %err,
        "conference series lookup failed; refusing an idle join"
    );
    MeetingError::Internal(format!("conference series lookup failed: {err}"))
}

impl SeriesPrecheck {
    async fn fetch(
        port: &dyn ConferenceSeries,
        org_id: Uuid,
        calendar_event_id: Uuid,
        now_ms: i64,
    ) -> Self {
        let answer = port
            .series_ended(org_id, calendar_event_id, now_ms)
            .await
            .map_err(|err| port_failed(org_id, calendar_event_id, err));
        Self { answer }
    }

    /// Whether the pre-lock eligibility check must be skipped so the error order stays
    /// ended, series ended, locked, admission: the series has ended, or the lookup failed.
    pub(crate) fn blocks_precheck(&self) -> bool {
        matches!(self.answer, Ok(true) | Err(_))
    }

    /// The decision once the meeting row is locked. An ended meeting refuses first; an
    /// idle meeting refuses when the series ended (or the lookup failed); a live meeting
    /// ignores the answer, error included.
    pub(crate) fn check_locked(self, locked_status: &str) -> Result<(), MeetingError> {
        if locked_status == MeetingStatus::Ended.as_str() {
            return Err(MeetingError::MeetingEnded);
        }
        if locked_status == MeetingStatus::Idle.as_str() {
            match self.answer {
                Ok(true) => Err(MeetingError::MeetingEnded),
                Ok(false) => Ok(()),
                Err(err) => Err(err),
            }
        } else {
            Ok(())
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use achilles_core::meetings::BoxFuture;

    use super::*;

    fn precheck(answer: Result<bool, MeetingError>) -> SeriesPrecheck {
        SeriesPrecheck { answer }
    }

    #[test]
    fn an_ended_series_refuses_only_an_idle_meeting() {
        assert!(matches!(
            precheck(Ok(true)).check_locked("idle"),
            Err(MeetingError::MeetingEnded)
        ));
        assert!(precheck(Ok(true)).check_locked("live").is_ok());
        assert!(matches!(
            precheck(Ok(true)).check_locked("ended"),
            Err(MeetingError::MeetingEnded)
        ));
        assert!(precheck(Ok(true)).blocks_precheck());
    }

    #[test]
    fn an_open_series_refuses_nothing() {
        assert!(precheck(Ok(false)).check_locked("idle").is_ok());
        assert!(precheck(Ok(false)).check_locked("live").is_ok());
        assert!(!precheck(Ok(false)).blocks_precheck());
    }

    #[test]
    fn a_failed_lookup_refuses_an_idle_meeting_but_not_a_live_one() {
        let failed = || MeetingError::Internal("boom".to_owned());
        assert!(matches!(
            precheck(Err(failed())).check_locked("idle"),
            Err(MeetingError::Internal(_))
        ));
        assert!(precheck(Err(failed())).check_locked("live").is_ok());
        assert!(matches!(
            precheck(Err(failed())).check_locked("ended"),
            Err(MeetingError::MeetingEnded)
        ));
        assert!(precheck(Err(failed())).blocks_precheck());
    }

    struct FailingPort;

    impl ConferenceSeries for FailingPort {
        fn series_ended<'a>(
            &'a self,
            _org_id: Uuid,
            _calendar_event_id: Uuid,
            _at_ms: i64,
        ) -> BoxFuture<'a, Result<bool, AvailabilityError>> {
            Box::pin(async { Err(AvailabilityError("boom".to_owned())) })
        }
    }

    #[tokio::test]
    async fn a_port_error_is_kept_for_the_locked_decision() {
        let fetched = SeriesPrecheck::fetch(&FailingPort, Uuid::nil(), Uuid::nil(), 0).await;
        assert!(fetched.blocks_precheck());
        assert!(matches!(
            fetched.check_locked("idle"),
            Err(MeetingError::Internal(_))
        ));
    }
}
