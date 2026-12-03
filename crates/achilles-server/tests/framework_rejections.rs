#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests for docs/conventions.md: what the framework produces on its own (an
//! extractor's 422 or plain-text 400, 413, 415, a missing extension's 500) is converted by the
//! same error function. Written by the lead after the lead-class review; do not edit to make
//! them pass.

use std::future::Future;
use std::io::Write;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_server::{AppState, ProbeError, ReadinessProbe, build_router_with, logging};
use axum::body::Body;
use axum::body::Bytes;
use axum::extract::Path;
use axum::http::{Method, Request, StatusCode};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use http_body_util::{BodyExt, Full};
use serde::Deserialize;
use serde_json::Value;
use tower::ServiceExt;
use tracing::instrument::WithSubscriber;
use tracing::level_filters::LevelFilter;

struct OkProbe;

impl ReadinessProbe for OkProbe {
    fn check_postgres(&self) -> Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    #[expect(dead_code, reason = "only deserialized")]
    name: String,
}

#[derive(Clone)]
struct NeverInserted;

async fn create(Json(_item): Json<Item>) -> StatusCode {
    StatusCode::CREATED
}

async fn by_id(Path(id): Path<u32>) -> String {
    id.to_string()
}

async fn needs_extension(Extension(_x): Extension<NeverInserted>) -> &'static str {
    "unreachable"
}

async fn bare_forbidden() -> StatusCode {
    StatusCode::FORBIDDEN
}

async fn bare_request_timeout() -> StatusCode {
    StatusCode::REQUEST_TIMEOUT
}

async fn bare_internal() -> StatusCode {
    StatusCode::INTERNAL_SERVER_ERROR
}

async fn large_internal() -> (StatusCode, String) {
    (StatusCode::INTERNAL_SERVER_ERROR, "x".repeat(10_000))
}

async fn stalled_bad_gateway() -> (StatusCode, Body) {
    let body =
        Full::new(Bytes::from_static(b"upstream stalled")).with_trailers(std::future::pending());
    (StatusCode::BAD_GATEWAY, Body::new(body))
}

fn router() -> Router {
    let state = AppState {
        probe: Arc::new(OkProbe),
        ready_timeout: Duration::from_millis(200),
    };
    let extra = Router::new()
        .route("/items", post(create))
        .route("/items/{id}", get(by_id))
        .route("/needs-extension", get(needs_extension))
        .route("/forbidden", get(bare_forbidden))
        .route("/request-timeout", get(bare_request_timeout))
        .route("/bare-internal", get(bare_internal))
        .route("/large-internal", get(large_internal))
        .route("/stalled", get(stalled_bad_gateway));
    build_router_with(state, extra)
}

struct Reply {
    status: StatusCode,
    request_id: String,
    content_type: String,
    text: String,
    logs: Vec<Value>,
}

struct Sink(Arc<Mutex<Vec<u8>>>);

impl Write for Sink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

async fn send(request: Request<Body>) -> Reply {
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let sink = buffer.clone();
    let subscriber = logging::subscriber(LevelFilter::INFO, move || Sink(sink.clone()));
    let response = router()
        .oneshot(request)
        .with_subscriber(subscriber)
        .await
        .unwrap();
    let status = response.status();
    let header = |name: &str| {
        response
            .headers()
            .get(name)
            .map(|v| v.to_str().unwrap().to_owned())
            .unwrap_or_default()
    };
    let request_id = header("x-request-id");
    let content_type = header("content-type");
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let logs = String::from_utf8(buffer.lock().unwrap().clone())
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    Reply {
        status,
        request_id,
        content_type,
        text: String::from_utf8(bytes.to_vec()).unwrap(),
        logs,
    }
}

fn post_json(body: impl Into<Body>, content_type: &str) -> Request<Body> {
    Request::builder()
        .method(Method::POST)
        .uri("/items")
        .header("content-type", content_type)
        .body(body.into())
        .unwrap()
}

fn get_req(path: &str) -> Request<Body> {
    Request::builder().uri(path).body(Body::empty()).unwrap()
}

/// The reply is the standard envelope with `code`, and none of `leaks` appears in it.
fn assert_envelope(reply: &Reply, status: StatusCode, code: &str, leaks: &[&str]) {
    assert_eq!(reply.status, status, "body: {}", reply.text);
    assert!(
        reply.content_type.starts_with("application/json"),
        "{}",
        reply.content_type
    );
    let body: Value = serde_json::from_str(&reply.text).unwrap();
    assert_eq!(body["error"]["code"], code, "{}", reply.text);
    assert_eq!(body["error"]["requestId"], reply.request_id.as_str());
    for leak in leaks {
        assert!(
            !reply.text.contains(leak),
            "{leak:?} leaked: {}",
            reply.text
        );
    }
}

#[tokio::test]
async fn json_with_an_unknown_field_is_400_not_422() {
    let reply = send(post_json(r#"{"name":"a","nope":1}"#, "application/json")).await;
    assert_envelope(
        &reply,
        StatusCode::BAD_REQUEST,
        "invalid_request",
        &["deserialize", "nope"],
    );
}

#[tokio::test]
async fn malformed_json_is_400_invalid_request() {
    let reply = send(post_json("{", "application/json")).await;
    assert_envelope(
        &reply,
        StatusCode::BAD_REQUEST,
        "invalid_request",
        &["EOF", "parse"],
    );
}

#[tokio::test]
async fn wrong_content_type_is_415() {
    let reply = send(post_json(r#"{"name":"a"}"#, "text/plain")).await;
    assert_envelope(
        &reply,
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "unsupported_media_type",
        &["Content-Type", "application/json"],
    );
}

#[tokio::test]
async fn body_over_the_default_limit_is_413() {
    let body = format!(r#"{{"name":"{}"}}"#, "a".repeat(3 * 1024 * 1024));
    let reply = send(post_json(body, "application/json")).await;
    assert_envelope(
        &reply,
        StatusCode::PAYLOAD_TOO_LARGE,
        "payload_too_large",
        &["length limit"],
    );
}

#[tokio::test]
async fn bad_path_parameter_is_400_without_rust_types() {
    let reply = send(get_req("/items/not-a-number")).await;
    assert_envelope(
        &reply,
        StatusCode::BAD_REQUEST,
        "invalid_request",
        &["u32", "parse"],
    );
}

#[tokio::test]
async fn missing_extension_is_500_internal_and_logged_once() {
    let reply = send(get_req("/needs-extension")).await;
    assert_envelope(
        &reply,
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal",
        &["Extension", "NeverInserted"],
    );
    let errors: Vec<&Value> = reply
        .logs
        .iter()
        .filter(|r| r["level"] == "error")
        .collect();
    assert_eq!(errors.len(), 1, "{:?}", reply.logs);
    assert_eq!(errors[0]["request_id"], reply.request_id.as_str());
    assert!(
        errors[0]["error"]
            .as_str()
            .is_some_and(|e| e.contains("NeverInserted")),
        "the cause is in the log: {:?}",
        errors[0]
    );
}

#[tokio::test]
async fn bare_error_status_gets_the_envelope() {
    let reply = send(get_req("/forbidden")).await;
    assert_envelope(&reply, StatusCode::FORBIDDEN, "permission_denied", &[]);
}

#[tokio::test]
async fn a_success_body_is_left_alone() {
    let reply = send(get_req("/health")).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.text, r#"{"status":"ok"}"#);
}

#[tokio::test]
async fn request_timeout_408_becomes_504_timeout() {
    let reply = send(get_req("/request-timeout")).await;
    assert_envelope(&reply, StatusCode::GATEWAY_TIMEOUT, "timeout", &[]);
}

/// The one `error` line for a converted 5xx has a non-empty `error`.
fn assert_logged_with_cause(reply: &Reply) {
    let errors: Vec<&Value> = reply
        .logs
        .iter()
        .filter(|r| r["level"] == "error")
        .collect();
    assert_eq!(errors.len(), 1, "{:?}", reply.logs);
    assert!(
        errors[0]["error"].as_str().is_some_and(|e| !e.is_empty()),
        "{:?}",
        errors[0]
    );
}

#[tokio::test]
async fn bare_and_oversized_500_are_logged_with_a_cause() {
    for path in ["/bare-internal", "/large-internal"] {
        let reply = send(get_req(path)).await;
        assert_envelope(
            &reply,
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            &["xxxx"],
        );
        assert_logged_with_cause(&reply);
    }
}

#[tokio::test]
async fn a_stalled_error_body_does_not_hang_the_response() {
    let started = std::time::Instant::now();
    let reply = tokio::time::timeout(Duration::from_secs(3), send(get_req("/stalled")))
        .await
        .expect("the middleware must not wait for a stalled body");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "{:?}",
        started.elapsed()
    );
    assert_envelope(
        &reply,
        StatusCode::BAD_GATEWAY,
        "upstream_failed",
        &["stalled"],
    );
    assert_logged_with_cause(&reply);
}
