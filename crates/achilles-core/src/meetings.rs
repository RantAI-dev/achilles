//! Ports that calendar and profile code call for meetings (W3-0a). `achilles-server` binds the real
//! implementations once a media plane exists; until then the no-op defaults answer.

use std::future::Future;
use std::pin::Pin;

use uuid::Uuid;

/// Boxed future so the ports stay object-safe without `async-trait` or a runtime in this crate.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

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

/// Tells the meetings join path whether the series behind a scheduled, calendar-backed meeting
/// has ended, so an idle meeting of a finished series is refused while a live one runs on.
/// One cancelled occurrence never ends the series. Times are epoch milliseconds from the
/// database clock.
pub trait ConferenceSeries: Send + Sync {
    /// Whether `calendar_event_id` in `org_id` has ended at `at_ms`: the event is cancelled,
    /// its bounded series is finished or was cut, or its row no longer exists. A single event
    /// that is not cancelled has not ended.
    fn series_ended<'a>(
        &'a self,
        org_id: Uuid,
        calendar_event_id: Uuid,
        at_ms: i64,
    ) -> BoxFuture<'a, Result<bool, AvailabilityError>>;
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
#[allow(clippy::panic, reason = "tests")]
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
