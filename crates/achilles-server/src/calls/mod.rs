//! In-org calls HTTP endpoints (`/v1/calls*`).

mod handlers;
mod types;

use std::sync::Arc;

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_meetings::calls::CallService;
use achilles_meetings::{Caller, MediaPlane};
use axum::Router;
use axum::extract::{DefaultBodyLimit, FromRef, FromRequestParts};
use axum::http::request::Parts;

use crate::auth::{AuthState, Session};

const MAX_CALLS_BODY_BYTES: usize = 64 * 1024;
const MEDIA_UNAVAILABLE_RETRY_AFTER_SECS: u64 = 60;

/// Shared state for `/v1/calls*` handlers.
#[derive(Clone)]
pub struct CallsState {
    pub(crate) auth: AuthState,
    service: Arc<CallService>,
    media: Option<Arc<dyn MediaPlane>>,
}

impl CallsState {
    /// Creates [`CallsState`] sharing `auth`, `service`, and optional `media`.
    #[must_use]
    pub fn new(
        auth: AuthState,
        service: Arc<CallService>,
        media: Option<Arc<dyn MediaPlane>>,
    ) -> Self {
        Self {
            auth,
            service,
            media,
        }
    }

    pub(crate) fn has_media(&self) -> bool {
        self.media.is_some()
    }

    pub(crate) fn service(&self) -> &CallService {
        &self.service
    }
}

impl FromRef<CallsState> for AuthState {
    fn from_ref(state: &CallsState) -> Self {
        state.auth.clone()
    }
}

/// Authenticated call caller extracted from the session cookie and request correlation id.
pub(crate) struct CallsCaller(pub Caller);

impl FromRequestParts<CallsState> for CallsCaller {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &CallsState,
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

/// All `/v1/calls*` routes with a 64 KiB body limit.
pub(crate) fn router() -> Router<CallsState> {
    handlers::router().layer(DefaultBodyLimit::max(MAX_CALLS_BODY_BYTES))
}

/// OpenAPI paths and schemas for calls endpoints.
pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    use utoipa::OpenApi as _;
    handlers::CallsDoc::openapi()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::time::Duration;

    use achilles_auth::{AuthService, AuthSettings, LogOnly, OrgRole};
    use achilles_core::config::{DbConfig, WebConfig};
    use achilles_db::Db;
    use achilles_meetings::livekit::NoopMediaPlane;
    use achilles_perm::PgPermissionService;
    use axum::body::Bytes;
    use axum::extract::{Path, State};
    use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
    use http_body_util::BodyExt;
    use serde_json::Value;
    use tokio::sync::Notify;
    use uuid::Uuid;

    use super::*;

    fn test_state(with_media: bool) -> CallsState {
        let db = Db::connect_lazy(&DbConfig {
            url: "postgres://u:p@127.0.0.1:1/db".to_owned(),
            max_connections: 1,
            acquire_timeout: Duration::from_millis(100),
        })
        .unwrap();
        let pool = db.pool().clone();
        let auth_svc = Arc::new(AuthService::new(
            pool.clone(),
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
        let perm: Arc<dyn achilles_perm::PermissionService> =
            Arc::new(PgPermissionService::new(pool.clone()));
        let media: Option<Arc<dyn MediaPlane>> = if with_media {
            Some(Arc::new(NoopMediaPlane::new(None)))
        } else {
            None
        };
        let service = Arc::new(CallService::new(
            pool,
            perm,
            media.clone(),
            Arc::new(Notify::new()),
            Arc::new(achilles_message::CardRegistry::with_builtins()),
        ));
        CallsState::new(auth, service, media)
    }

    fn caller(role: OrgRole) -> CallsCaller {
        CallsCaller(Caller {
            user_id: Uuid::now_v7(),
            org_id: Uuid::now_v7(),
            role,
            request_id: None,
        })
    }

    async fn read_json(res: axum::response::Response) -> (StatusCode, HeaderMap, Value) {
        let res = if let Some(err) = res.extensions().get::<ApiError>() {
            crate::middleware::render_error(err, &RequestId::from_header(None))
        } else {
            res
        };
        let status = res.status();
        let headers = res.headers().clone();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let json = serde_json::from_slice(&bytes).unwrap();
        (status, headers, json)
    }

    #[tokio::test]
    async fn without_media_plane_routes_return_503_before_guest_path_or_body() {
        let state = test_state(false);
        let res = handlers::start_call(
            State(state.clone()),
            caller(OrgRole::Guest),
            HeaderMap::new(),
            Bytes::from_static(b"not-json"),
        )
        .await;
        let (status, headers, json) = read_json(res).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(headers.get(header::RETRY_AFTER).unwrap(), "60");
        assert_eq!(json["error"]["code"], "unavailable");

        let res = handlers::get_call(
            State(state),
            caller(OrgRole::Member),
            Path("not-a-uuid".to_owned()),
        )
        .await;
        let (status, headers, json) = read_json(res).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(headers.get(header::RETRY_AFTER).unwrap(), "60");
        assert_eq!(json["error"]["code"], "unavailable");
    }

    #[tokio::test]
    async fn without_media_plane_the_active_list_is_empty() {
        let res =
            handlers::list_active_calls(State(test_state(false)), caller(OrgRole::Member)).await;
        let (status, _, json) = read_json(res).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json, serde_json::json!({ "data": [], "nextCursor": null }));
    }

    #[tokio::test]
    async fn guest_start_returns_403_before_reading_body() {
        let state = test_state(true);
        let res = handlers::start_call(
            State(state),
            caller(OrgRole::Guest),
            HeaderMap::new(),
            Bytes::from_static(b"not-json"),
        )
        .await;
        let (status, _, json) = read_json(res).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(json["error"]["code"], "permission_denied");
    }

    #[tokio::test]
    async fn path_id_checked_before_body_and_bad_or_nil_bodies_return_400() {
        let state = test_state(true);
        let mut json_headers = HeaderMap::new();
        json_headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );

        let res = handlers::accept_call(
            State(state.clone()),
            caller(OrgRole::Member),
            Path("not-a-uuid".to_owned()),
            HeaderMap::new(),
            Bytes::from_static(b"not-json"),
        )
        .await;
        let (status, _, json) = read_json(res).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"]["code"], "invalid_request");

        let res = handlers::start_call(
            State(state.clone()),
            caller(OrgRole::Member),
            json_headers.clone(),
            Bytes::from_static(br#"{"unknown":1}"#),
        )
        .await;
        let (status, _, json) = read_json(res).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"]["code"], "invalid_request");

        let body = serde_json::to_vec(&serde_json::json!({
            "conversationId": Uuid::nil(),
            "mediaKind": "audio",
            "clientId": Uuid::now_v7(),
        }))
        .unwrap();
        let res = handlers::start_call(
            State(state.clone()),
            caller(OrgRole::Member),
            json_headers.clone(),
            Bytes::from(body),
        )
        .await;
        let (status, _, json) = read_json(res).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"]["code"], "invalid_request");
        assert_eq!(json["error"]["errors"][0]["field"], "/conversationId");

        let res = handlers::decline_call(
            State(state),
            caller(OrgRole::Member),
            Path(Uuid::now_v7().to_string()),
            json_headers,
            Bytes::from_static(br#"{"extra":true}"#),
        )
        .await;
        let (status, _, json) = read_json(res).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"]["code"], "invalid_request");
    }
}
