//! The series-ended join gate and schedule-state enrichment: a scheduled, calendar-backed
//! meeting asks the calendar (`ConferenceSeries`) once before the join transaction whether
//! its event or series has closed/expired, and list/detail endpoints enrich eligible
//! meetings with `scheduleState` and `expiresAt` in one batched lookup after commit.

use std::collections::HashSet;
use std::sync::Arc;

use achilles_core::meetings::{
    AvailabilityError, ConferenceSchedule, ConferenceSeries, MEETING_GRACE_MS,
};
use achilles_core::time::format_epoch_ms;
use uuid::Uuid;

use crate::error::MeetingError;
use crate::service::MeetingService;
use crate::types::{Meeting, MeetingDetail, MeetingKind, MeetingScheduleState, MeetingStatus};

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

    /// Enriches eligible scheduled meetings with `schedule_state` and `expires_at` using
    /// one batched `ConferenceSeries::schedules` call. Never called inside a transaction;
    /// a lookup failure logs a warning and leaves labels as `None`.
    pub(crate) async fn enrich_meeting_schedules(
        &self,
        org_id: Uuid,
        items: &mut [(&mut Meeting, bool)],
        now_ms: i64,
    ) {
        let Some(port) = self.series.as_ref() else {
            return;
        };
        let mut ids = Vec::new();
        let mut seen = HashSet::new();
        for (meeting, is_cancelled) in items.iter() {
            if is_schedule_eligible(meeting, *is_cancelled)
                && let Some(event_id) = meeting.calendar_event_id
                && seen.insert(event_id)
            {
                ids.push(event_id);
            }
        }
        if ids.is_empty() {
            return;
        }

        let schedules = match port.schedules(org_id, &ids).await {
            Ok(map) => map,
            Err(err) => {
                tracing::warn!(
                    org_id = %org_id,
                    error = %err,
                    "conference schedule lookup failed; omitting schedule labels"
                );
                return;
            }
        };

        for (meeting, is_cancelled) in items.iter_mut() {
            if !is_schedule_eligible(meeting, *is_cancelled) {
                continue;
            }
            let Some(event_id) = meeting.calendar_event_id else {
                continue;
            };
            if let Some(&sched) = schedules.get(&event_id) {
                apply_schedule(meeting, sched, now_ms);
            }
        }
    }

    /// Enriches a single [`MeetingDetail`] after its transaction has committed.
    pub(crate) async fn enrich_meeting_detail(
        &self,
        org_id: Uuid,
        detail: &mut MeetingDetail,
        is_cancelled: bool,
        now_ms: i64,
    ) {
        let mut items = [(&mut detail.meeting, is_cancelled)];
        self.enrich_meeting_schedules(org_id, &mut items, now_ms)
            .await;
    }
}

fn is_schedule_eligible(meeting: &Meeting, is_cancelled: bool) -> bool {
    meeting.kind == MeetingKind::Scheduled
        && meeting.status != MeetingStatus::Ended
        && !is_cancelled
        && meeting.calendar_event_id.is_some()
}

fn apply_schedule(meeting: &mut Meeting, sched: ConferenceSchedule, now_ms: i64) {
    if let ConferenceSchedule::EndsAt { end_ms } = sched {
        let expires_at_ms = end_ms.saturating_add(MEETING_GRACE_MS);
        let state = if now_ms < end_ms {
            MeetingScheduleState::Upcoming
        } else if now_ms < expires_at_ms {
            MeetingScheduleState::Grace
        } else {
            MeetingScheduleState::Expired
        };
        meeting.schedule_state = Some(state);
        meeting.expires_at = Some(format_epoch_ms(expires_at_ms));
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
    MeetingError::Internal {
        cause: format!("conference series lookup failed: {err}"),
        retry: achilles_core::error::RetryClass::Refused,
    }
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
    use std::collections::HashMap;

    use achilles_core::meetings::BoxFuture;

    use super::*;

    fn precheck(answer: Result<bool, MeetingError>) -> SeriesPrecheck {
        SeriesPrecheck { answer }
    }

    fn sample_meeting(
        kind: MeetingKind,
        status: MeetingStatus,
        calendar_event_id: Option<Uuid>,
    ) -> Meeting {
        Meeting {
            id: Uuid::nil(),
            kind,
            status,
            title: "Sync".to_owned(),
            host_id: Uuid::nil(),
            calendar_event_id,
            conversation_id: None,
            is_lobby_enabled: false,
            is_locked: false,
            is_chat_enabled: true,
            started_at: None,
            ended_at: None,
            end_reason: None,
            schedule_state: None,
            expires_at: None,
            active_recording: None,
            created_at: "2026-01-01T00:00:00.000Z".to_owned(),
            updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
        }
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
        let failed = || MeetingError::Internal {
            cause: "boom".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        };
        assert!(matches!(
            precheck(Err(failed())).check_locked("idle"),
            Err(MeetingError::Internal {
                cause: _,
                retry: achilles_core::error::RetryClass::Refused
            })
        ));
        assert!(precheck(Err(failed())).check_locked("live").is_ok());
        assert!(matches!(
            precheck(Err(failed())).check_locked("ended"),
            Err(MeetingError::MeetingEnded)
        ));
        assert!(precheck(Err(failed())).blocks_precheck());
    }

    #[test]
    fn apply_schedule_transitions_at_exact_boundaries() {
        let end_ms = 1_700_000_000_000;
        let expires_ms = end_ms + MEETING_GRACE_MS;
        let expected_exp = format_epoch_ms(expires_ms);

        let mut m = sample_meeting(
            MeetingKind::Scheduled,
            MeetingStatus::Idle,
            Some(Uuid::nil()),
        );
        apply_schedule(&mut m, ConferenceSchedule::EndsAt { end_ms }, end_ms - 1);
        assert_eq!(m.schedule_state, Some(MeetingScheduleState::Upcoming));
        assert_eq!(m.expires_at.as_deref(), Some(expected_exp.as_str()));

        apply_schedule(&mut m, ConferenceSchedule::EndsAt { end_ms }, end_ms);
        assert_eq!(m.schedule_state, Some(MeetingScheduleState::Grace));

        apply_schedule(
            &mut m,
            ConferenceSchedule::EndsAt { end_ms },
            expires_ms - 1,
        );
        assert_eq!(m.schedule_state, Some(MeetingScheduleState::Grace));

        apply_schedule(&mut m, ConferenceSchedule::EndsAt { end_ms }, expires_ms);
        assert_eq!(m.schedule_state, Some(MeetingScheduleState::Expired));

        let mut closed = sample_meeting(
            MeetingKind::Scheduled,
            MeetingStatus::Idle,
            Some(Uuid::nil()),
        );
        apply_schedule(&mut closed, ConferenceSchedule::Closed, end_ms);
        assert_eq!(closed.schedule_state, None);
        assert_eq!(closed.expires_at, None);

        apply_schedule(&mut closed, ConferenceSchedule::Unbounded, end_ms);
        assert_eq!(closed.schedule_state, None);
        assert_eq!(closed.expires_at, None);
    }

    #[test]
    fn eligibility_skips_non_scheduled_ended_cancelled_and_unlinked() {
        let ev = Some(Uuid::nil());
        assert!(is_schedule_eligible(
            &sample_meeting(MeetingKind::Scheduled, MeetingStatus::Idle, ev),
            false
        ));
        assert!(is_schedule_eligible(
            &sample_meeting(MeetingKind::Scheduled, MeetingStatus::Live, ev),
            false
        ));
        assert!(!is_schedule_eligible(
            &sample_meeting(MeetingKind::Scheduled, MeetingStatus::Ended, ev),
            false
        ));
        assert!(!is_schedule_eligible(
            &sample_meeting(MeetingKind::Scheduled, MeetingStatus::Idle, ev),
            true
        ));
        assert!(!is_schedule_eligible(
            &sample_meeting(MeetingKind::Scheduled, MeetingStatus::Idle, None),
            false
        ));
        assert!(!is_schedule_eligible(
            &sample_meeting(MeetingKind::Instant, MeetingStatus::Idle, ev),
            false
        ));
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

        fn schedules<'a>(
            &'a self,
            _org_id: Uuid,
            _calendar_event_ids: &'a [Uuid],
        ) -> BoxFuture<'a, Result<HashMap<Uuid, ConferenceSchedule>, AvailabilityError>> {
            Box::pin(async { Err(AvailabilityError("boom".to_owned())) })
        }
    }

    #[tokio::test]
    async fn a_port_error_is_kept_for_the_locked_decision() {
        let fetched = SeriesPrecheck::fetch(&FailingPort, Uuid::nil(), Uuid::nil(), 0).await;
        assert!(fetched.blocks_precheck());
        assert!(matches!(
            fetched.check_locked("idle"),
            Err(MeetingError::Internal {
                cause: _,
                retry: achilles_core::error::RetryClass::Refused
            })
        ));
    }
}
