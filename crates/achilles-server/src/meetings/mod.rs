//! Meetings HTTP endpoints (`/v1/meetings*`) and LiveKit webhook (`/internal/webhooks/livekit`).

mod handlers;
mod hold_devices;
mod invite;
mod leftover;
mod messages;
mod recording_consent;
mod recordings;
mod types;
pub(crate) mod webhook;

use std::sync::Arc;

use achilles_blobs::BlobService;
use achilles_calendar::{PgConferenceSeries, PgLinkedMeetingReader};
use achilles_core::config::RecordingConfig;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::meetings::{
    ConferenceProvisioner, ConferenceSeries, LeftoverMeetingFinder, LinkedMeetingReader,
    LiveMeetingAvailability, MeetingOpenCheck, NoopConferenceProvisioner, NoopConferenceSeries,
    NoopLiveMeetingAvailability,
};
use achilles_core::request_id::RequestId;
use achilles_db::jobs::{JobRegistry, JobRegistryError};
use achilles_meetings::{
    Caller, EgressPlane, LogKeyring, MediaPlane, MeetingDetail, MeetingService,
    MeetingsConferenceProvisioner, PgLiveMeetingAvailability, PgMeetingOpenCheck, RecordingService,
    RecordingWakes,
};
use achilles_perm::PermissionService;
use axum::Router;
use axum::extract::{DefaultBodyLimit, FromRef, FromRequestParts};
use axum::http::request::Parts;
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;

use self::types::MeetingDetailResponse;
use crate::auth::{AuthState, Session};

pub use leftover::PgLeftoverMeetingFinder;
pub use webhook::LiveKitWebhookState;

const MAX_MEETINGS_BODY_BYTES: usize = 64 * 1024;
const MEDIA_UNAVAILABLE_RETRY_AFTER_SECS: u64 = 60;

/// What the recording routes need beyond the database. Without one, starting answers 503 while the
/// routes for existing recordings keep working.
#[derive(Clone)]
pub struct RecordingSetup {
    pub egress: Option<Arc<dyn EgressPlane>>,
    pub config: RecordingConfig,
    pub wakes: RecordingWakes,
    /// Signs playback links. `None` without object storage.
    pub blobs: Option<Arc<BlobService>>,
}

impl Default for RecordingSetup {
    fn default() -> Self {
        Self {
            egress: None,
            config: RecordingConfig {
                egress_enabled: false,
                org_quota_bytes: 0,
            },
            wakes: RecordingWakes::default(),
            blobs: None,
        }
    }
}

/// Shared state for `/v1/meetings*` handlers.
#[derive(Clone)]
pub struct MeetingsState {
    pub(crate) auth: AuthState,
    pool: PgPool,
    perm: Arc<dyn PermissionService>,
    media: Option<Arc<dyn MediaPlane>>,
    public_url: String,
    web_origin: String,
    outbox_wake: Option<Arc<Notify>>,
    recording: RecordingSetup,
    /// Set when new recordings use the `rust` recorder.
    rust_keyring: Option<Arc<LogKeyring>>,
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
            outbox_wake: None,
            recording: RecordingSetup::default(),
            rust_keyring: None,
        }
    }

    /// Sets `ACHILLES_WEB_ORIGIN` used to build conference join URLs.
    #[must_use]
    pub fn with_web_origin(mut self, web_origin: impl Into<String>) -> Self {
        self.web_origin = web_origin.into();
        self
    }

    /// Attaches the shared outbox dispatcher wake.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    /// Attaches Egress, the recording settings, the worker wakes and the blob service.
    #[must_use]
    pub fn with_recording(mut self, recording: RecordingSetup) -> Self {
        self.recording = recording;
        self
    }

    /// Makes new recordings use the `rust` recorder, sealed under `keyring`.
    #[must_use]
    pub fn with_rust_recorder(mut self, keyring: Arc<LogKeyring>) -> Self {
        self.rust_keyring = Some(keyring);
        self
    }

    /// The recording service behind `/v1/meetings/{id}/recordings*`.
    #[must_use]
    pub fn recording_service(&self) -> RecordingService {
        let service = RecordingService::new(
            self.pool.clone(),
            Arc::clone(&self.perm),
            self.recording.egress.clone(),
            &self.recording.config,
            self.recording.wakes.clone(),
        );
        match &self.rust_keyring {
            Some(keyring) => service.with_rust_recorder(Arc::clone(keyring)),
            None => service,
        }
    }

    /// Binds the calendar conference provisioner: real when a media plane is configured, else no-op.
    #[must_use]
    pub fn conference_provisioner(&self) -> Arc<dyn ConferenceProvisioner> {
        if self.has_media() {
            let provisioner =
                MeetingsConferenceProvisioner::new(self.pool.clone(), self.web_origin.clone())
                    .with_calendar(Arc::new(PgLinkedMeetingReader::new()));
            let provisioner = match &self.outbox_wake {
                Some(wake) => provisioner.with_outbox_wake(Arc::clone(wake)),
                None => provisioner,
            };
            Arc::new(provisioner)
        } else {
            Arc::new(NoopConferenceProvisioner)
        }
    }

    /// The store guard the calendar checks after a provision and before it
    /// stores the link.
    #[must_use]
    pub fn meeting_open_check(&self) -> Arc<dyn MeetingOpenCheck<PgConnection>> {
        Arc::new(PgMeetingOpenCheck::new())
    }

    /// The calendar reader the durable notice handler settles against.
    #[must_use]
    pub fn calendar_notice_reader(&self) -> Arc<dyn LinkedMeetingReader<PgConnection>> {
        Arc::new(PgLinkedMeetingReader::new())
    }

    /// The finder the startup repair pass uses to locate meetings whose calendar event
    /// no longer exists.
    #[must_use]
    pub fn leftover_meeting_finder(&self) -> Arc<dyn LeftoverMeetingFinder> {
        Arc::new(PgLeftoverMeetingFinder::new(self.pool.clone()))
    }

    /// Registers the calendar notice handler on `registry`. `serve` calls this
    /// whether or not a media plane is configured, so a cancel made with meetings
    /// disabled still ends its meeting when the media plane returns.
    pub(crate) fn register_calendar_notice_handler(
        &self,
        registry: JobRegistry,
    ) -> Result<JobRegistry, JobRegistryError> {
        achilles_meetings::register_calendar_notice_handler(registry, self.calendar_notice_reader())
    }

    /// Binds the calendar series lookup for the join gate: real when a media plane is
    /// configured (joins cannot succeed without one), else no-op.
    #[must_use]
    pub fn conference_series(&self) -> Arc<dyn ConferenceSeries> {
        if self.has_media() {
            Arc::new(PgConferenceSeries::new(self.pool.clone()))
        } else {
            Arc::new(NoopConferenceSeries)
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

    pub(crate) fn recording_egress_enabled(&self) -> bool {
        self.recording.config.egress_enabled
    }

    pub(crate) fn detail_response(&self, detail: MeetingDetail) -> MeetingDetailResponse {
        MeetingDetailResponse::new(detail, self.recording_egress_enabled())
    }

    /// Whether a new recording can start: the `rust` recorder is chosen, or Go Egress is switched
    /// on and has a plane.
    pub(crate) fn can_start_recordings(&self) -> bool {
        self.rust_keyring.is_some()
            || (self.recording.config.egress_enabled && self.recording.egress.is_some())
    }

    pub(crate) fn recording_blobs(&self) -> Option<&Arc<BlobService>> {
        self.recording.blobs.as_ref()
    }

    pub(crate) fn service(&self) -> MeetingService {
        let service = MeetingService::new(
            self.pool.clone(),
            Arc::clone(&self.perm),
            self.media.clone(),
            self.public_url.clone(),
        )
        .with_series(self.conference_series());
        match &self.outbox_wake {
            Some(wake) => service.with_outbox_wake(Arc::clone(wake)),
            None => service,
        }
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

pub(crate) fn unavailable_error(cause: &'static str) -> ApiError {
    ApiError::new(ErrorCode::Unavailable)
        .with_retry_after(MEDIA_UNAVAILABLE_RETRY_AFTER_SECS)
        .with_cause(cause)
}

pub(crate) fn media_unavailable_error() -> ApiError {
    unavailable_error("media plane is not configured")
}

/// All `/v1/meetings*` routes with a 64 KiB body limit.
pub(crate) fn router() -> Router<MeetingsState> {
    handlers::router().layer(DefaultBodyLimit::max(MAX_MEETINGS_BODY_BYTES))
}

/// OpenAPI paths and schemas for meetings endpoints.
pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    use utoipa::OpenApi as _;
    let mut doc = handlers::MeetingsDoc::openapi();
    doc.merge(recordings::RecordingsDoc::openapi());
    doc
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

        let series = state.conference_series();
        let ended = series
            .series_ended(Uuid::now_v7(), Uuid::now_v7(), 0)
            .await
            .unwrap();
        assert!(!ended);

        // Without a media plane the calendar notice handler is still registered,
        // through the same call `serve` makes.
        let registry = state
            .register_calendar_notice_handler(achilles_db::jobs::JobRegistry::new())
            .unwrap();
        assert!(
            registry
                .handler(achilles_core::meetings::KIND_CALENDAR_NOTICE)
                .is_some()
        );
        assert!(!prov.delivers());
    }
}
