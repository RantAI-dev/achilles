//! Signed LiveKit webhook handler (`POST /internal/webhooks/livekit`).

use std::time::{SystemTime, UNIX_EPOCH};

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_meetings::livekit::WebhookVerifier;
use achilles_meetings::{WebhookOutcome, apply_livekit_webhook};
use axum::Router;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use sqlx::PgPool;

use super::MEDIA_UNAVAILABLE_RETRY_AFTER_SECS;

const MAX_WEBHOOK_BODY_BYTES: usize = 256 * 1024;

/// State for `POST /internal/webhooks/livekit`.
#[derive(Clone)]
pub struct LiveKitWebhookState {
    pool: PgPool,
    verifier: Option<WebhookVerifier>,
}

impl LiveKitWebhookState {
    /// Creates [`LiveKitWebhookState`] with an optional [`WebhookVerifier`].
    #[must_use]
    pub fn new(pool: PgPool, verifier: Option<WebhookVerifier>) -> Self {
        Self { pool, verifier }
    }
}

pub(crate) fn router() -> Router<LiveKitWebhookState> {
    Router::new().route("/internal/webhooks/livekit", post(handle_livekit_webhook))
}

async fn handle_livekit_webhook(
    State(state): State<LiveKitWebhookState>,
    headers: HeaderMap,
    request: Request,
) -> Response {
    let Some(verifier) = &state.verifier else {
        return ApiError::new(ErrorCode::Unavailable)
            .with_retry_after(MEDIA_UNAVAILABLE_RETRY_AFTER_SECS)
            .with_cause("LiveKit webhook keys are not configured")
            .into_response();
    };

    if !has_webhook_content_type(&headers) {
        return ApiError::new(ErrorCode::UnsupportedMediaType).into_response();
    }

    let Ok(bytes) = axum::body::to_bytes(request.into_body(), MAX_WEBHOOK_BODY_BYTES).await else {
        return ApiError::new(ErrorCode::PayloadTooLarge).into_response();
    };

    let auth_header = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0);

    if let Err(err) = verifier.verify(auth_header, &bytes, now_secs) {
        return ApiError::new(ErrorCode::Unauthenticated)
            .with_cause(err.to_string())
            .into_response();
    }

    match apply_livekit_webhook(&state.pool, &bytes).await {
        Ok(WebhookOutcome::Invalid) => ApiError::new(ErrorCode::InvalidRequest)
            .with_message("The webhook payload is not valid.")
            .into_response(),
        Ok(WebhookOutcome::Handled) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn has_webhook_content_type(headers: &HeaderMap) -> bool {
    let Some(raw) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let mime = raw.split(';').next().unwrap_or("").trim();
    mime.eq_ignore_ascii_case("application/webhook+json")
        || mime.eq_ignore_ascii_case("application/json")
}
