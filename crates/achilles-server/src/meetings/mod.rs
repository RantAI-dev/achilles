//! Meetings HTTP endpoints (`/v1/meetings*`) and LiveKit webhook (`/internal/webhooks/livekit`).

mod handlers;
mod invite;
mod types;
pub(crate) mod webhook;

use std::sync::Arc;

use achilles_calendar::PgConferenceOccurrences;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::meetings::{
    ConferenceOccurrences, ConferenceProvisioner, LiveMeetingAvailability,
    NoopConferenceOccurrences, NoopConferenceProvisioner, NoopLiveMeetingAvailability,
};
use achilles_core::request_id::RequestId;
use achilles_meetings::{
    Caller, MediaPlane, MeetingService, MeetingsConferenceProvisioner, PgLiveMeetingAvailability,
};
use achilles_perm::PermissionService;
use axum::Router;
use axum::extract::{DefaultBodyLimit, FromRef, FromRequestParts};
use axum::http::request::Parts;
use sqlx::PgPool;

use crate::auth::{AuthState, Session};

pub use webhook::LiveKitWebhookState;

const MAX_MEETINGS_BODY_BYTES: usize = 64 * 1024;
const MEDIA_UNAVAILABLE_RETRY_AFTER_SECS: u64 = 60;

/// Shared state for `/v1/meetings*` handlers.
#[derive(Clone)]
pub struct MeetingsState {
    pub(crate) auth: AuthState,
    pool: PgPool,
    perm: Arc<dyn PermissionService>,
    media: Option<Arc<dyn MediaPlane>>,
    public_url: String,
    web_origin: String,
}

impl MeetingsState {
    /// Creates [`MeetingsState`] sharing `pool`, `perm`, and optional `media`.
    #[must_use]
    pub fn new(
        auth: AuthState,
        pool: PgPool,
        perm: Arc<dyn PermissionService>,
        media: Option<Arc<dyn MediaPlane>>,
        public_url: impl Into<String>,
    ) -> Self {
        Self {
            auth,
            pool,
            perm,
            media,
            public_url: public_url.into(),
            web_origin: String::new(),
        }
    }

    /// Sets `ACHILLES_WEB_ORIGIN` used to build conference join URLs.
    #[must_use]
    pub fn with_web_origin(mut self, web_origin: impl Into<String>) -> Self {
        self.web_origin = web_origin.into();
        self
    }

    /// Binds the calendar conference provisioner: real when a media plane is configured, else no-op.
    #[must_use]
    pub fn conference_provisioner(&self) -> Arc<dyn ConferenceProvisioner> {
        if self.has_media() {
            Arc::new(MeetingsConferenceProvisioner::new(
                self.pool.clone(),
                self.web_origin.clone(),
            ))
        } else {
            Arc::new(NoopConferenceProvisioner)
        }
    }

    /// Binds the calendar occurrence lookup for the join gate: real when a media plane is
    /// configured (joins cannot succeed without one), else no-op.
    #[must_use]
    pub fn conference_occurrences(&self) -> Arc<dyn ConferenceOccurrences> {
        if self.has_media() {
            Arc::new(PgConferenceOccurrences::new(self.pool.clone()))
        } else {
            Arc::new(NoopConferenceOccurrences)
        }
    }

    /// Binds the live meeting availability reader: real when a media plane is configured, else no-op.
    #[must_use]
    pub fn live_meeting_availability(&self) -> Arc<dyn LiveMeetingAvailability> {
        if self.has_media() {
            Arc::new(PgLiveMeetingAvailability::new(self.pool.clone()))
        } else {
            Arc::new(NoopLiveMeetingAvailability)
        }
    }

    pub(crate) fn has_media(&self) -> bool {
        self.media.is_some()
    }

    pub(crate) fn service(&self) -> MeetingService {
        MeetingService::new(
            self.pool.clone(),
            Arc::clone(&self.perm),
            self.media.clone(),
            self.public_url.clone(),
        )
        .with_occurrences(self.conference_occurrences())
    }
}

impl FromRef<MeetingsState> for AuthState {
    fn from_ref(state: &MeetingsState) -> Self {
        state.auth.clone()
    }
}

/// Authenticated meeting caller extracted from the session cookie and request correlation id.
pub(crate) struct MeetingsCaller(pub Caller);

impl FromRequestParts<MeetingsState> for MeetingsCaller {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &MeetingsState,
    ) -> Result<Self, Self::Rejection> {
        let session = Session::from_request_parts(parts, &state.auth).await?;
        let request_id = parts.extensions.get::<RequestId>().cloned();
        Ok(Self(Caller::from_session(&session.ctx, request_id)))
    }
}

pub(crate) fn media_unavailable_error() -> ApiError {
    ApiError::new(ErrorCode::Unavailable)
        .with_retry_after(MEDIA_UNAVAILABLE_RETRY_AFTER_SECS)
        .with_cause("media plane is not configured")
}

/// All `/v1/meetings*` routes with a 64 KiB body limit.
pub(crate) fn router() -> Router<MeetingsState> {
    handlers::router().layer(DefaultBodyLimit::max(MAX_MEETINGS_BODY_BYTES))
}

/// OpenAPI paths and schemas for meetings endpoints.
pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    use utoipa::OpenApi as _;
    handlers::MeetingsDoc::openapi()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use std::time::Duration;

    use achilles_auth::{AuthService, AuthSettings, LogOnly};
    use achilles_core::config::{DbConfig, WebConfig};
    use achilles_core::meetings::{ConferenceError, ProvisionConferenceRequest};
    use achilles_db::Db;
    use achilles_perm::PgPermissionService;
    use uuid::Uuid;

    use super::*;

    #[tokio::test]
    async fn without_media_plane_conference_ports_use_noops() {
        let db = Db::connect_lazy(&DbConfig {
            url: "postgres://u:p@127.0.0.1:1/db".to_owned(),
            max_connections: 1,
            acquire_timeout: Duration::from_millis(100),
        })
        .unwrap();
        let auth_svc = Arc::new(AuthService::new(
            db.pool().clone(),
            Arc::new(LogOnly),
            AuthSettings {
                web_origin: "http://web.allowed.test".to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        let auth = AuthState::new(
            auth_svc,
            WebConfig {
                cors_allowed_origins: Vec::new(),
                web_origin: "http://web.allowed.test".to_owned(),
                trusted_proxies: Vec::new(),
            },
            true,
            Duration::from_secs(3600),
        );
        let perm = Arc::new(PgPermissionService::new(db.pool().clone()));
        let state = MeetingsState::new(auth, db.pool().clone(), perm, None, "")
            .with_web_origin("http://web.allowed.test");

        let prov = state.conference_provisioner();
        let res = prov
            .provision(ProvisionConferenceRequest {
                org_id: Uuid::now_v7(),
                host_user_id: Uuid::now_v7(),
                calendar_event_id: Uuid::now_v7(),
                title: "Standup".to_owned(),
                attendee_user_ids: Vec::new(),
            })
            .await;
        assert_eq!(res, Err(ConferenceError::Unavailable));

        let avail = state.live_meeting_availability();
        let in_meeting = avail
            .users_in_meeting(Uuid::now_v7(), &[Uuid::now_v7()])
            .await
            .unwrap();
        assert!(in_meeting.is_empty());

        let occurrences = state.conference_occurrences();
        let state_at = occurrences
            .occurrence_at(Uuid::now_v7(), Uuid::now_v7(), 0)
            .await
            .unwrap();
        assert_eq!(state_at, achilles_core::meetings::OccurrenceState::None);
    }
}
