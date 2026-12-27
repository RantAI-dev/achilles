use std::any::Any;
use std::time::Instant;

use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use axum::extract::{MatchedPath, Request};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use tracing::Instrument;

const X_REQUEST_ID_NAME: &str = "x-request-id";

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ErrorEnvelope {
    error: ErrorBody,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ErrorBody {
    code: String,
    message: String,
    request_id: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    #[schema(required = false)]
    errors: Vec<FieldError>,
}

/// The single function responsible for rendering `ApiError` into the standard JSON envelope.
#[must_use]
pub fn render_error(err: &ApiError, request_id: &RequestId) -> Response {
    let status = StatusCode::from_u16(err.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let payload = ErrorEnvelope {
        error: ErrorBody {
            code: err.code().as_str().to_owned(),
            message: err.public_message().to_owned(),
            request_id: request_id.as_str().to_owned(),
            errors: err.field_errors().to_vec(),
        },
    };

    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    if let Ok(value) = HeaderValue::from_str(request_id.as_str()) {
        headers.insert(HeaderName::from_static(X_REQUEST_ID_NAME), value);
    }
    if let Some(seconds) = err.retry_after()
        && let Ok(value) = HeaderValue::from_str(&seconds.to_string())
    {
        headers.insert(header::RETRY_AFTER, value);
    }
    if status == StatusCode::UNAUTHORIZED {
        headers.insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    }

    let body = serde_json::to_vec(&payload).unwrap_or_else(|_| {
        br#"{"error":{"code":"internal","message":"Something went wrong on our side.","requestId":""}}"#
            .to_vec()
    });
    (status, headers, body).into_response()
}

/// Converts a caught handler panic payload into an internal `ApiError` response.
pub(crate) fn handle_panic(err: Box<dyn Any + Send + 'static>) -> Response {
    let payload = if let Some(s) = err.downcast_ref::<&str>() {
        (*s).to_owned()
    } else if let Some(s) = err.downcast_ref::<String>() {
        s.clone()
    } else {
        "handler panicked".to_owned()
    };

    ApiError::new(ErrorCode::Internal)
        .with_cause(payload)
        .into_response()
}

/// The most of a framework error body kept as the log-only cause.
const FRAMEWORK_CAUSE_LIMIT: usize = 4096;

/// How long the middleware waits for a framework 5xx body before logging without it.
const FRAMEWORK_CAUSE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(500);

/// An error status the framework produced on its own (an extractor rejection, a bare status, a
/// missing extension): no `ApiError` and no JSON body. `/ready`'s 503 is JSON, so it is left alone.
fn is_framework_error(response: &Response) -> bool {
    let status = response.status();
    let is_json = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/json"));
    (status.is_client_error() || status.is_server_error()) && !is_json
}

/// The log-only cause of a framework error. Only a 5xx body is read, at most
/// `FRAMEWORK_CAUSE_LIMIT` bytes within `FRAMEWORK_CAUSE_TIMEOUT`, so a stalled or endless body
/// cannot hold the response; a 4xx body is dropped unread because a 4xx is not logged.
async fn framework_cause(status: StatusCode, body: axum::body::Body) -> String {
    let fallback = format!(
        "framework response {} without a readable body",
        status.as_u16()
    );
    if !status.is_server_error() {
        return fallback;
    }
    let read = tokio::time::timeout(
        FRAMEWORK_CAUSE_TIMEOUT,
        axum::body::to_bytes(body, FRAMEWORK_CAUSE_LIMIT),
    )
    .await;
    match read {
        Ok(Ok(bytes)) if !bytes.is_empty() => String::from_utf8_lossy(&bytes).into_owned(),
        _ => fallback,
    }
}

/// The registry code for a status the framework chose. docs/conventions.md does not use 422 or
/// 408: a 422 becomes `invalid_request` (400) and a 408 becomes `timeout` (504).
fn code_for_status(status: StatusCode) -> ErrorCode {
    match status.as_u16() {
        401 => ErrorCode::Unauthenticated,
        403 => ErrorCode::PermissionDenied,
        404 => ErrorCode::NotFound,
        405 => ErrorCode::MethodNotAllowed,
        408 | 504 => ErrorCode::Timeout,
        409 => ErrorCode::Conflict,
        413 => ErrorCode::PayloadTooLarge,
        415 => ErrorCode::UnsupportedMediaType,
        429 => ErrorCode::RateLimited,
        502 => ErrorCode::UpstreamFailed,
        503 => ErrorCode::Unavailable,
        code if code >= 500 => ErrorCode::Internal,
        _ => ErrorCode::InvalidRequest,
    }
}

/// Outer middleware: attaches `RequestId`, renders `ApiError` responses, and logs completion.
/// The request runs inside a `request` span carrying `request_id`, so every log line written while
/// it is handled inherits it; auth records `user_id` and `tenant_id` on the same span.
pub(crate) async fn request_layer(mut request: Request, next: Next) -> Response {
    let started = Instant::now();
    let request_id = RequestId::from_header(
        request
            .headers()
            .get(X_REQUEST_ID_NAME)
            .and_then(|value| value.to_str().ok()),
    );
    request.extensions_mut().insert(request_id.clone());
    let span = tracing::info_span!(
        "request",
        request_id = %request_id.as_str(),
        user_id = tracing::field::Empty,
        tenant_id = tracing::field::Empty,
    );
    handle_request(request, next, request_id, started)
        .instrument(span)
        .await
}

async fn handle_request(
    request: Request,
    next: Next,
    request_id: RequestId,
    started: Instant,
) -> Response {
    let method = request.method().clone();
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map_or_else(|| "unmatched".to_owned(), |path| path.as_str().to_owned());

    let mut response = next.run(request).await;

    let api_error = match response.extensions().get::<ApiError>().cloned() {
        Some(api_error) => Some(api_error),
        None if is_framework_error(&response) => {
            let (parts, body) = response.into_parts();
            let cause = framework_cause(parts.status, body).await;
            let api_error = ApiError::new(code_for_status(parts.status)).with_cause(cause);
            response = Response::from_parts(parts, axum::body::Body::empty());
            Some(api_error)
        }
        None => None,
    };

    if let Some(api_error) = api_error {
        if api_error.status() >= 500 {
            let cause = api_error
                .cause()
                .unwrap_or_else(|| api_error.public_message());
            tracing::error!(
                request_id = %request_id.as_str(),
                code = api_error.code().as_str(),
                error = %cause,
                "request failed"
            );
        }

        let mut rendered = render_error(&api_error, &request_id);
        let protected: Vec<HeaderName> = rendered.headers().keys().cloned().collect();
        for (name, value) in response.headers() {
            if *name == header::CONTENT_TYPE
                || *name == header::CONTENT_LENGTH
                || protected.contains(name)
            {
                continue;
            }
            rendered.headers_mut().append(name.clone(), value.clone());
        }
        response = rendered;
    } else if let Ok(value) = HeaderValue::from_str(request_id.as_str()) {
        response
            .headers_mut()
            .insert(HeaderName::from_static(X_REQUEST_ID_NAME), value);
    }

    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    tracing::info!(
        method = %method,
        route = %route,
        status = response.status().as_u16(),
        duration_ms,
        request_id = %request_id.as_str(),
        "request completed"
    );

    response
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use axum::Router;
    use axum::body::Body;
    use axum::routing::get;
    use http_body_util::BodyExt;
    use serde_json::Value;
    use tower::ServiceExt;

    use super::*;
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

    #[tokio::test]
    async fn render_error_sets_401_and_retry_after_and_strips_5xx_details() {
        let req_id = RequestId::from_header(Some("req-1"));

        let unauth = render_error(&ApiError::new(ErrorCode::Unauthenticated), &req_id);
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            unauth.headers().get(header::WWW_AUTHENTICATE).unwrap(),
            "Bearer"
        );
        assert_eq!(unauth.headers().get(X_REQUEST_ID_NAME).unwrap(), "req-1");

        let upstream = render_error(
            &ApiError::new(ErrorCode::UpstreamFailed)
                .with_message("upstream raw 502 text")
                .with_cause("secret-upstream-token")
                .with_retry_after(9),
            &req_id,
        );
        assert_eq!(upstream.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(upstream.headers().get(header::RETRY_AFTER).unwrap(), "9");
        let bytes = upstream.into_body().collect().await.unwrap().to_bytes();
        let json: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json["error"]["code"], "upstream_failed");
        assert_eq!(
            json["error"]["message"],
            ErrorCode::UpstreamFailed.message()
        );
        assert_eq!(json["error"]["requestId"], "req-1");
        assert!(json["error"].get("errors").is_none());
    }

    #[tokio::test]
    async fn middleware_keeps_custom_headers_and_does_not_overwrite_rendered_headers() {
        let extra = Router::new().route(
            "/custom-headers",
            get(|| async {
                let mut res = ApiError::new(ErrorCode::RateLimited)
                    .with_retry_after(30)
                    .into_response();
                res.headers_mut()
                    .insert("x-custom", HeaderValue::from_static("keep-me"));
                res.headers_mut()
                    .insert(header::RETRY_AFTER, HeaderValue::from_static("999"));
                res.headers_mut()
                    .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
                res.headers_mut()
                    .insert(header::CONTENT_LENGTH, HeaderValue::from_static("999"));
                res
            }),
        );
        let state = AppState::new(Arc::new(OkProbe), Duration::from_millis(100));
        let app = build_router_with(state, extra);
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/custom-headers")
                    .header(X_REQUEST_ID_NAME, "keep-req-id")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(res.headers().get("x-custom").unwrap(), "keep-me");
        assert_eq!(res.headers().get(header::RETRY_AFTER).unwrap(), "30");
        assert_eq!(
            res.headers().get(header::CONTENT_TYPE).unwrap(),
            "application/json"
        );
        assert_ne!(res.headers().get(header::CONTENT_LENGTH).unwrap(), "999");
        assert_eq!(res.headers().get(X_REQUEST_ID_NAME).unwrap(), "keep-req-id");
    }

    #[tokio::test]
    async fn blob_rate_limited_renders_429_rate_limited_with_retry_after() {
        // The blob handlers turn a `BlobError` into a response with
        // `ApiError::from(err).into_response()`; replay that exact path here.
        let limited = Router::new().route(
            "/limited",
            get(|| async {
                ApiError::from(achilles_blobs::BlobError::RateLimited {
                    retry_after_seconds: 42,
                })
                .into_response()
            }),
        );
        let state = AppState::new(Arc::new(OkProbe), Duration::from_millis(100));
        let app = build_router_with(state, limited);
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/limited")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(res.headers().get(header::RETRY_AFTER).unwrap(), "42");
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let json: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json["error"]["code"], "rate_limited");
        assert_eq!(json["error"]["message"], ErrorCode::RateLimited.message());
    }

    #[tokio::test]
    async fn a_full_recording_queue_renders_503_with_its_code_and_retry_after() {
        // The meetings handlers turn a `MeetingError` into a response the same way.
        let full = Router::new().route(
            "/full",
            get(|| async {
                ApiError::from(achilles_meetings::MeetingError::RecordingQueueFull).into_response()
            }),
        );
        let state = AppState::new(Arc::new(OkProbe), Duration::from_millis(100));
        let app = build_router_with(state, full);
        let res = app
            .oneshot(Request::builder().uri("/full").body(Body::empty()).unwrap())
            .await
            .unwrap();

        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(res.headers().get(header::RETRY_AFTER).unwrap(), "300");
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let json: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json["error"]["code"], "recording_queue_full");
    }
}
