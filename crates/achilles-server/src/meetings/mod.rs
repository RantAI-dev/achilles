//! Meetings HTTP endpoints (`/v1/meetings*`) and LiveKit webhook (`/internal/webhooks/livekit`).

mod handlers;
mod types;
pub(crate) mod webhook;

use std::sync::Arc;

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_meetings::{Caller, MediaPlane, MeetingService};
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
