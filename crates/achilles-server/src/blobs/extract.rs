//! Extractors for `/v1/blobs/*`: S3 availability (503) and UUID path id (400).

use std::sync::Arc;

use achilles_blobs::BlobService;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use axum::extract::{FromRequestParts, Path};
use axum::http::request::Parts;
use uuid::Uuid;

use super::BlobState;

/// Seconds clients are asked to wait when S3 blob storage is not configured.
const S3_UNAVAILABLE_RETRY_AFTER_SECS: u64 = 60;

/// Extracts the configured [`BlobService`], or fails with 503 `unavailable` and `Retry-After: 60`.
pub(crate) struct ReadyBlobService(pub Arc<BlobService>);

impl FromRequestParts<BlobState> for ReadyBlobService {
    type Rejection = ApiError;

    async fn from_request_parts(
        _parts: &mut Parts,
        state: &BlobState,
    ) -> Result<Self, Self::Rejection> {
        state.service.clone().map(Self).ok_or_else(|| {
            ApiError::new(ErrorCode::Unavailable)
                .with_retry_after(S3_UNAVAILABLE_RETRY_AFTER_SECS)
                .with_cause("S3 object storage is not configured")
        })
    }
}

/// Parses the `{id}` path segment as a UUID, returning 400 `invalid_request` naming field `id`.
pub(crate) struct BlobId(pub Uuid);

impl<S> FromRequestParts<S> for BlobId
where
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Path(raw) = Path::<String>::from_request_parts(parts, state)
            .await
            .map_err(|_| invalid_id_error())?;
        let id = Uuid::parse_str(&raw).map_err(|_| invalid_id_error())?;
        Ok(Self(id))
    }
}

fn invalid_id_error() -> ApiError {
    ApiError::invalid(vec![FieldError {
        field: "id".to_owned(),
        code: "invalid_format".to_owned(),
        message: "Must be a valid UUID.".to_owned(),
    }])
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use achilles_auth::{AuthService, AuthSettings, LogOnly};
    use achilles_core::config::{DbConfig, WebConfig};
    use achilles_db::Db;
    use axum::Router;
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use axum::routing::{get, post};
    use http_body_util::BodyExt;
    use serde_json::Value;
    use tower::ServiceExt;

    use super::*;
    use crate::auth::AuthState;
    use crate::ready::{AppState, ProbeError, ReadinessProbe};
    use crate::router::build_router_with;

    struct OkProbe;

    impl ReadinessProbe for OkProbe {
        fn check_postgres(
            &self,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), ProbeError>> + Send + '_>>
        {
            Box::pin(async { Ok(()) })
        }
    }

    fn unconfigured_blob_state() -> BlobState {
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
        BlobState::new(auth, None)
    }

    #[tokio::test]
    async fn ready_blob_service_returns_503_with_retry_after_60_when_unconfigured() {
        let state = unconfigured_blob_state();
        let req = Request::builder()
            .uri("/v1/blobs")
            .body(Body::empty())
            .unwrap();
        let (mut parts, _) = req.into_parts();

        let err = match ReadyBlobService::from_request_parts(&mut parts, &state).await {
            Ok(_) => panic!("expected 503 when S3 is unconfigured"),
            Err(err) => err,
        };
        assert_eq!(err.status(), 503);
        assert_eq!(err.code(), ErrorCode::Unavailable);
        assert_eq!(err.retry_after(), Some(60));

        // Verify the full HTTP rendering through the server's middleware.
        let app = build_router_with(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            Router::new()
                .route(
                    "/test-s3",
                    get(|_: ReadyBlobService| async { StatusCode::OK }),
                )
                .with_state(state),
        );
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/test-s3")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(res.headers().get(header::RETRY_AFTER).unwrap(), "60");
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], "unavailable");
    }

    #[tokio::test]
    async fn blob_id_parses_valid_uuid_and_rejects_invalid_with_400_field_id() {
        let valid_id = Uuid::now_v7();
        let app = build_router_with(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            Router::new().route(
                "/test-id/{id}",
                get(|BlobId(id): BlobId| async move { id.to_string() }),
            ),
        );

        let ok_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/test-id/{valid_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_res.status(), StatusCode::OK);
        let ok_bytes = ok_res.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(
            std::str::from_utf8(&ok_bytes).unwrap(),
            valid_id.to_string()
        );

        let bad_res = app
            .oneshot(
                Request::builder()
                    .uri("/test-id/not-a-uuid")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_res.status(), StatusCode::BAD_REQUEST);
        let bytes = bad_res.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], "invalid_request");
        let errors = body["error"]["errors"].as_array().unwrap();
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0]["field"], "id");
        assert_eq!(errors[0]["code"], "invalid_format");
    }

    #[tokio::test]
    async fn ready_blob_service_503_wins_over_bad_id_and_bad_body() {
        let state = unconfigured_blob_state();
        let app = build_router_with(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            Router::new()
                .route(
                    "/test-order/{id}",
                    post(
                        |_: ReadyBlobService, _: BlobId, _: axum::Json<serde_json::Value>| async {
                            StatusCode::OK
                        },
                    ),
                )
                .with_state(state),
        );

        let res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/test-order/not-a-uuid")
                    .header(header::CONTENT_TYPE, "text/plain")
                    .body(Body::from("not json"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(res.headers().get(header::RETRY_AFTER).unwrap(), "60");
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], "unavailable");
    }
}
