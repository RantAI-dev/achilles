//! The real `ConferenceProvisioner` and `LiveMeetingAvailability` (W3-6) that `achilles-server` binds
//! for Calendar. Slice C of W3-6 fills them in; the plan's items 25 to 30 are the spec.

use achilles_core::meetings::{
    AvailabilityError, BoxFuture, ConferenceError, ConferenceLink, ConferenceProvisioner,
    LiveMeetingAvailability, ProvisionConferenceRequest,
};
use sqlx::PgPool;
use uuid::Uuid;

/// Makes the scheduled meeting behind a calendar event or series, keeps its roster in step with the
/// event's attendees, and ends it when the event is cancelled.
#[derive(Clone, Debug)]
pub struct MeetingsConferenceProvisioner {
    #[allow(dead_code, reason = "slice C reads it")]
    pool: PgPool,
    #[allow(dead_code, reason = "slice C reads it")]
    web_origin: String,
}

impl MeetingsConferenceProvisioner {
    /// `web_origin` is `ACHILLES_WEB_ORIGIN`; join URLs are `{web_origin}/meetings/{id}`.
    #[must_use]
    pub fn new(pool: PgPool, web_origin: impl Into<String>) -> Self {
        Self {
            pool,
            web_origin: web_origin.into(),
        }
    }
}

impl ConferenceProvisioner for MeetingsConferenceProvisioner {
    fn provision<'a>(
        &'a self,
        _request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        Box::pin(async { Err(ConferenceError::Internal("not built yet".to_owned())) })
    }

    fn cancel<'a>(
        &'a self,
        _org_id: Uuid,
        _meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async { Err(ConferenceError::Internal("not built yet".to_owned())) })
    }
}

/// Reads who is connected to a live meeting now, for profile-card availability.
#[derive(Clone, Debug)]
pub struct PgLiveMeetingAvailability {
    #[allow(dead_code, reason = "slice C reads it")]
    pool: PgPool,
}

impl PgLiveMeetingAvailability {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl LiveMeetingAvailability for PgLiveMeetingAvailability {
    fn users_in_meeting<'a>(
        &'a self,
        _org_id: Uuid,
        _user_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, AvailabilityError>> {
        Box::pin(async { Err(AvailabilityError("not built yet".to_owned())) })
    }
}
