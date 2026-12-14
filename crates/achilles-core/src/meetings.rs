//! Ports that calendar and profile code call for meetings (W3-0a). `achilles-server` binds the real
//! implementations once a media plane exists; until then the no-op defaults answer.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Boxed future so the ports stay object-safe without `async-trait` or a runtime in this crate.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The durable calendar-to-meeting notice job kind.
pub const KIND_CALENDAR_NOTICE: &str = "meetings.calendar_notice";

/// One calendar write's verdict for one meeting, carried by a `scheduled_jobs` row.
/// `ended: None` means the title or people changed and the handler must read the
/// calendar; `ended: Some(..)` is the verdict the calendar reached under its locks,
/// used only when the calendar no longer links the meeting.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarNotice {
    pub meeting_id: Uuid,
    pub ended: Option<MeetingEnd>,
}

/// Why a meeting is no longer linked, as the calendar write decided it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum MeetingEnd {
    /// The link was removed from a standing event: end the meeting now.
    LinkRemoved,
    /// The event itself was cancelled. `last_attendee_ids` is the meeting's roster
    /// just before that write, without the organizer; `None` when unknown.
    EventCancelled {
        last_attendee_ids: Option<Vec<Uuid>>,
    },
    /// A new meeting whose link the calendar has not stored (yet): end it if it is
    /// still idle and unlinked, or look again after a live call closes.
    NotStored,
}

/// The fixed dedupe key of the `NotStored` notice for `meeting_id`, so the calendar
/// can cancel that one pending job when it stores the link.
#[must_use]
pub fn not_stored_dedupe_key(meeting_id: Uuid) -> String {
    format!("{meeting_id}:not_stored")
}

/// What "Add Achilles Meeting" on a calendar event asks for. Provisioning the same `calendar_event_id`
/// again (a recurring series passes its series id) returns the same meeting and makes its roster match
/// `attendee_user_ids`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProvisionConferenceRequest {
    pub org_id: Uuid,
    pub host_user_id: Uuid,
    pub calendar_event_id: Uuid,
    pub title: String,
    pub attendee_user_ids: Vec<Uuid>,
}

/// The meeting a calendar event links to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConferenceLink {
    pub meeting_id: Uuid,
    pub join_url: String,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ConferenceError {
    /// No media plane is configured, so no meeting can be made.
    #[error("conferencing is unavailable")]
    Unavailable,
    /// The request cannot be provisioned as given: a guest or inactive host, a blank title, a nil id, or a
    /// host other than the existing meeting's.
    #[error("conference request is invalid: {0}")]
    Invalid(String),
    #[error("conference provisioning failed: {0}")]
    Internal(String),
}

/// Makes and removes the meeting behind a calendar event.
pub trait ConferenceProvisioner: Send + Sync {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>>;

    /// Reconciles the existing meeting `meeting_id` with `request`: its title becomes
    /// `request.title` and its participant roster becomes `request.attendee_user_ids`
    /// (the host is `request.host_user_id`, kept as host), evicting removed people from
    /// a live call through the same roster sync `provision` uses on an existing meeting.
    /// Unlike `provision` this never creates a meeting: a missing, ended, other-org or
    /// wrong-event meeting, and a meeting whose whole event was cancelled, are left
    /// untouched and answer `Ok`, so a sync arriving after a removal or a whole cancel
    /// revives nothing and evicts nobody. The host's role and activity are not checked,
    /// so an organizer demoted to guest can still have a roster synced. The default
    /// body delegates to `provision`, so implementers and test fakes that only count
    /// provisions still see exactly one `provision` call.
    fn sync_roster<'a>(
        &'a self,
        _meeting_id: Uuid,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move { self.provision(request).await.map(|_| ()) })
    }

    /// The link was removed from the event: end the meeting now, live or idle, and keep it
    /// ended. This is for `DELETE /conference`, a PATCH that drops or replaces the link or
    /// turns the event `ooo`, and the rollbacks of a failed add or split.
    fn cancel<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>>;

    /// The calendar event or series itself was cancelled. An idle meeting ends now, as with
    /// [`Self::cancel`], and records the cancel; a live meeting keeps running and records the
    /// cancel so that it ends for good when the session closes, instead of returning to idle.
    fn event_cancelled<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>>;

    /// Delivers one durable calendar notice. The default body maps the verdict onto
    /// the calls above (`None` does nothing), so implementers and test fakes that
    /// only count those calls still see exactly the same calls.
    fn deliver<'a>(
        &'a self,
        org_id: Uuid,
        notice: CalendarNotice,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move {
            match notice.ended {
                Some(MeetingEnd::LinkRemoved | MeetingEnd::NotStored) => {
                    self.cancel(org_id, notice.meeting_id).await
                }
                Some(MeetingEnd::EventCancelled { .. }) => {
                    self.event_cancelled(org_id, notice.meeting_id).await
                }
                None => Ok(()),
            }
        })
    }

    /// Whether notices delivered through [`Self::deliver`] reach a real meeting, so a
    /// caller can skip an immediate try and leave the durable row to the sweeper.
    fn delivers(&self) -> bool {
        true
    }
}

/// The calendar state behind one meeting: its host, title and roster without the host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinkedMeeting {
    pub host_user_id: Uuid,
    pub title: String,
    pub attendee_user_ids: Vec<Uuid>,
}

/// Reads, on the caller's connection, whether the calendar still links `meeting_id`
/// through `calendar_event_id` in `org_id`, and with what host, title and roster.
/// Generic over the connection so this crate keeps no sqlx.
pub trait LinkedMeetingReader<C>: Send + Sync {
    fn linked<'a>(
        &'a self,
        conn: &'a mut C,
        org_id: Uuid,
        calendar_event_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<Option<LinkedMeeting>, ConferenceError>>;
}

/// One open scheduled meeting whose calendar event row is missing in its organization.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LeftoverMeeting {
    pub org_id: Uuid,
    pub meeting_id: Uuid,
    pub calendar_event_id: Uuid,
}

/// Finds open scheduled meetings whose `calendar_event_id` has no row in the same org,
/// ordered by `(org_id, calendar_event_id)` for keyset pagination.
pub trait LeftoverMeetingFinder: Send + Sync {
    fn find_batch<'a>(
        &'a self,
        after: Option<(Uuid, Uuid)>,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<LeftoverMeeting>, ConferenceError>>;
}

/// Tells whether a meeting is still open (neither ended nor stamped cancelled),
/// locking its row FOR SHARE on the caller's connection: the store guard a calendar
/// write runs after provisioning and before it stores the link.
pub trait MeetingOpenCheck<C>: Send + Sync {
    fn is_open<'a>(
        &'a self,
        conn: &'a mut C,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<bool, ConferenceError>>;
}

/// The default without a media plane: nothing can be provisioned, and cancelling is a no-op.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopConferenceProvisioner;

impl ConferenceProvisioner for NoopConferenceProvisioner {
    fn provision<'a>(
        &'a self,
        _request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        Box::pin(async { Err(ConferenceError::Unavailable) })
    }

    fn cancel<'a>(
        &'a self,
        _org_id: Uuid,
        _meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async { Ok(()) })
    }

    fn event_cancelled<'a>(
        &'a self,
        _org_id: Uuid,
        _meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async { Ok(()) })
    }

    fn sync_roster<'a>(
        &'a self,
        _meeting_id: Uuid,
        _request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async { Ok(()) })
    }

    fn delivers(&self) -> bool {
        false
    }
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("live meeting lookup failed: {0}")]
pub struct AvailabilityError(pub String);

/// Tells which users are in a live meeting now, for profile-card availability (`in_meeting`).
pub trait LiveMeetingAvailability: Send + Sync {
    /// The subset of `user_ids` in `org_id` that are in a live meeting.
    fn users_in_meeting<'a>(
        &'a self,
        org_id: Uuid,
        user_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, AvailabilityError>>;
}

/// Post-event grace window (30 days = 720 hours in milliseconds) during which a past
/// scheduled, calendar-backed meeting remains joinable before closing for idle joins.
pub const MEETING_GRACE_MS: i64 = 30 * 24 * 3_600 * 1_000;

/// Schedule boundary for a scheduled, calendar-backed meeting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConferenceSchedule {
    /// Event or master is cancelled, deleted, or an exception no longer holds its own link.
    Closed,
    /// Unbounded recurring series; never expires.
    Unbounded,
    /// Event, own occurrence, or bounded series whose schedule ends at `end_ms` (epoch ms).
    EndsAt { end_ms: i64 },
}

impl ConferenceSchedule {
    /// Whether an idle join at `at_ms` (epoch ms) is refused.
    #[must_use]
    pub fn is_join_refused(self, at_ms: i64) -> bool {
        match self {
            Self::Closed => true,
            Self::Unbounded => false,
            Self::EndsAt { end_ms } => at_ms >= end_ms.saturating_add(MEETING_GRACE_MS),
        }
    }

    /// Epoch millisecond timestamp when the 30-day post-end grace window closes, if bounded.
    #[must_use]
    pub fn expires_at_ms(self) -> Option<i64> {
        match self {
            Self::Closed | Self::Unbounded => None,
            Self::EndsAt { end_ms } => Some(end_ms.saturating_add(MEETING_GRACE_MS)),
        }
    }
}

/// Tells the meetings join path whether the series behind a scheduled, calendar-backed meeting
/// has ended, so an idle meeting of a finished series or past its 30-day grace window is refused
/// while a live one runs on. One cancelled occurrence never ends the series. Times are epoch
/// milliseconds from the database clock.
pub trait ConferenceSeries: Send + Sync {
    /// Whether `calendar_event_id` in `org_id` has ended at `at_ms`: the event is cancelled,
    /// its bounded series is finished or its event/series is past the 30-day grace window, or its
    /// row no longer exists.
    fn series_ended<'a>(
        &'a self,
        org_id: Uuid,
        calendar_event_id: Uuid,
        at_ms: i64,
    ) -> BoxFuture<'a, Result<bool, AvailabilityError>>;

    /// Resolves the [`ConferenceSchedule`] for each `calendar_event_id` in `org_id` in one batch.
    fn schedules<'a>(
        &'a self,
        org_id: Uuid,
        calendar_event_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashMap<Uuid, ConferenceSchedule>, AvailabilityError>>;
}

/// The default without a calendar bound: no series ever ends a join.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopConferenceSeries;

impl ConferenceSeries for NoopConferenceSeries {
    fn series_ended<'a>(
        &'a self,
        _org_id: Uuid,
        _calendar_event_id: Uuid,
        _at_ms: i64,
    ) -> BoxFuture<'a, Result<bool, AvailabilityError>> {
        Box::pin(async { Ok(false) })
    }

    fn schedules<'a>(
        &'a self,
        _org_id: Uuid,
        calendar_event_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashMap<Uuid, ConferenceSchedule>, AvailabilityError>> {
        Box::pin(async move {
            Ok(calendar_event_ids
                .iter()
                .map(|&id| (id, ConferenceSchedule::Unbounded))
                .collect())
        })
    }
}

/// The default without a media plane: nobody is ever in a live meeting.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopLiveMeetingAvailability;

impl LiveMeetingAvailability for NoopLiveMeetingAvailability {
    fn users_in_meeting<'a>(
        &'a self,
        _org_id: Uuid,
        _user_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, AvailabilityError>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used, reason = "tests")]
mod tests {
    use std::sync::Arc;
    use std::task::{Context, Poll, Waker};

    use super::*;

    /// Polls a future that never waits; the no-ops are ready at once, and core has no runtime.
    fn ready<T>(mut fut: BoxFuture<'_, T>) -> T {
        let mut cx = Context::from_waker(Waker::noop());
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(value) => value,
            Poll::Pending => panic!("a no-op port future was pending"),
        }
    }

    #[test]
    fn the_noop_provisioner_is_unavailable_and_cancel_succeeds() {
        let port: Arc<dyn ConferenceProvisioner> = Arc::new(NoopConferenceProvisioner);
        let request = ProvisionConferenceRequest {
            org_id: Uuid::nil(),
            host_user_id: Uuid::nil(),
            calendar_event_id: Uuid::nil(),
            title: "Quarterly planning".to_owned(),
            attendee_user_ids: Vec::new(),
        };
        assert_eq!(
            ready(port.provision(request)),
            Err(ConferenceError::Unavailable)
        );
        assert_eq!(ready(port.cancel(Uuid::nil(), Uuid::nil())), Ok(()));
        assert_eq!(
            ready(port.event_cancelled(Uuid::nil(), Uuid::nil())),
            Ok(())
        );
    }

    #[test]
    fn the_noop_provisioner_syncs_a_roster_without_provisioning_anything() {
        let port: Arc<dyn ConferenceProvisioner> = Arc::new(NoopConferenceProvisioner);
        let request = ProvisionConferenceRequest {
            org_id: Uuid::nil(),
            host_user_id: Uuid::nil(),
            calendar_event_id: Uuid::nil(),
            title: "Quarterly planning".to_owned(),
            attendee_user_ids: Vec::new(),
        };
        assert_eq!(ready(port.sync_roster(Uuid::nil(), request)), Ok(()));
    }

    #[test]
    fn the_noop_series_never_ends_a_join() {
        let port: Arc<dyn ConferenceSeries> = Arc::new(NoopConferenceSeries);
        assert_eq!(
            ready(port.series_ended(Uuid::nil(), Uuid::nil(), 0)),
            Ok(false)
        );
        let id = Uuid::nil();
        assert_eq!(
            ready(port.schedules(Uuid::nil(), &[id])),
            Ok(HashMap::from([(id, ConferenceSchedule::Unbounded)]))
        );
    }

    #[test]
    fn conference_schedule_grace_edges_match_720_hours() {
        assert_eq!(MEETING_GRACE_MS, 2_592_000_000);
        assert!(ConferenceSchedule::Closed.is_join_refused(0));
        assert_eq!(ConferenceSchedule::Closed.expires_at_ms(), None);

        assert!(!ConferenceSchedule::Unbounded.is_join_refused(i64::MAX));
        assert_eq!(ConferenceSchedule::Unbounded.expires_at_ms(), None);

        let end_ms = 1_700_000_000_000;
        let sched = ConferenceSchedule::EndsAt { end_ms };
        let exp = end_ms + MEETING_GRACE_MS;
        assert_eq!(sched.expires_at_ms(), Some(exp));
        assert!(!sched.is_join_refused(end_ms));
        assert!(!sched.is_join_refused(exp - 1));
        assert!(sched.is_join_refused(exp));
        assert!(sched.is_join_refused(exp + 1));
    }

    #[derive(Default)]
    struct RecordingFake {
        calls: std::sync::Mutex<Vec<&'static str>>,
    }

    impl ConferenceProvisioner for RecordingFake {
        fn provision<'a>(
            &'a self,
            _request: ProvisionConferenceRequest,
        ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
            Box::pin(async { Err(ConferenceError::Unavailable) })
        }

        fn cancel<'a>(
            &'a self,
            _org_id: Uuid,
            _meeting_id: Uuid,
        ) -> BoxFuture<'a, Result<(), ConferenceError>> {
            Box::pin(async move {
                self.calls.lock().unwrap().push("cancel");
                Ok(())
            })
        }

        fn event_cancelled<'a>(
            &'a self,
            _org_id: Uuid,
            _meeting_id: Uuid,
        ) -> BoxFuture<'a, Result<(), ConferenceError>> {
            Box::pin(async move {
                self.calls.lock().unwrap().push("event_cancelled");
                Ok(())
            })
        }
    }

    #[test]
    fn deliver_maps_the_verdict_onto_the_existing_calls() {
        let fake = RecordingFake::default();
        let port: &dyn ConferenceProvisioner = &fake;
        let meeting = Uuid::nil();
        for ended in [
            Some(MeetingEnd::LinkRemoved),
            Some(MeetingEnd::NotStored),
            Some(MeetingEnd::EventCancelled {
                last_attendee_ids: None,
            }),
            None,
        ] {
            assert_eq!(
                ready(port.deliver(
                    Uuid::nil(),
                    CalendarNotice {
                        meeting_id: meeting,
                        ended,
                    },
                )),
                Ok(())
            );
        }
        assert_eq!(
            *fake.calls.lock().unwrap(),
            vec!["cancel", "cancel", "event_cancelled"]
        );
        assert!(port.delivers());
        assert!(!NoopConferenceProvisioner.delivers());
    }

    #[test]
    fn the_not_stored_key_is_fixed_per_meeting() {
        let meeting = Uuid::nil();
        assert_eq!(
            not_stored_dedupe_key(meeting),
            format!("{meeting}:not_stored")
        );
    }

    #[test]
    fn the_noop_availability_reports_nobody_in_a_meeting() {
        let port: Arc<dyn LiveMeetingAvailability> = Arc::new(NoopLiveMeetingAvailability);
        let users = [Uuid::nil()];
        assert_eq!(
            ready(port.users_in_meeting(Uuid::nil(), &users)),
            Ok(Vec::new())
        );
    }
}
