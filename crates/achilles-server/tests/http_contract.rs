#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests for the W1-1 HTTP contract (plan behaviours 1 to 12).
//! Written before the build; do not edit to make them pass.

use std::future::Future;
use std::io::Write;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_server::{
    AppState, ProbeError, ReadinessProbe, build_router, build_router_with, logging,
};
use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode};
use axum::routing::get;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use tracing::instrument::WithSubscriber;
use tracing::level_filters::LevelFilter;

const READY_TIMEOUT: Duration = Duration::from_millis(200);

#[derive(Clone, Copy)]
enum Mode {
    Ok,
    Fail,
    Hang,
}

struct FakeProbe {
    mode: Mode,
    calls: AtomicUsize,
}

impl ReadinessProbe for FakeProbe {
    fn check_postgres(&self) -> Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        match self.mode {
            Mode::Ok => Box::pin(async { Ok(()) }),
            Mode::Fail => {
                Box::pin(async { Err(ProbeError::new("connection refused probe-secret")) })
            }
            Mode::Hang => Box::pin(std::future::pending()),
        }
    }
}

fn state(mode: Mode) -> (AppState, Arc<FakeProbe>) {
    let probe = Arc::new(FakeProbe {
        mode,
        calls: AtomicUsize::new(0),
    });
    let state = AppState {
        probe: probe.clone(),
        ready_timeout: READY_TIMEOUT,
    };
    (state, probe)
}

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

struct CapturedWriter(Arc<Mutex<Vec<u8>>>);

impl Write for CapturedWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Captured {
    fn lines(&self) -> Vec<String> {
        let bytes = self.0.lock().unwrap().clone();
        String::from_utf8(bytes)
            .unwrap()
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(str::to_owned)
            .collect()
    }

    fn records(&self) -> Vec<Value> {
        self.lines()
            .iter()
            .map(|line| {
                serde_json::from_str(line).unwrap_or_else(|e| panic!("not JSON: {line:?}: {e}"))
            })
            .collect()
    }

    fn with_msg(&self, msg: &str) -> Vec<Value> {
        self.records()
            .into_iter()
            .filter(|r| r["msg"] == msg)
            .collect()
    }
}

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    text: String,
    logs: Captured,
}

impl Reply {
    fn json(&self) -> Value {
        let value: Value = serde_json::from_str(&self.text)
            .unwrap_or_else(|e| panic!("not JSON: {:?}: {e}", self.text));
        assert_no_snake_case_keys(&value);
        value
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(|v| v.to_str().unwrap())
    }

    fn request_id(&self) -> &str {
        self.header("x-request-id")
            .expect("every response carries X-Request-Id")
    }

    fn assert_error(&self, status: StatusCode, code: &str) -> Value {
        assert_eq!(self.status, status, "body: {}", self.text);
        let body = self.json();
        let error = body["error"].as_object().expect("error object");
        assert_eq!(error["code"], code);
        assert!(
            error["message"].as_str().is_some_and(|m| !m.is_empty()),
            "message must be a non-empty string"
        );
        assert_eq!(
            error["requestId"],
            self.request_id(),
            "requestId equals the header"
        );
        for key in error.keys() {
            assert!(
                ["code", "message", "requestId", "errors", "details"].contains(&key.as_str()),
                "unexpected key {key}"
            );
        }
        body
    }
}

fn assert_no_snake_case_keys(value: &Value) {
    match value {
        Value::Object(map) => {
            for (key, inner) in map {
                assert!(!key.contains('_'), "response key {key:?} contains '_'");
                assert_no_snake_case_keys(inner);
            }
        }
        Value::Array(items) => items.iter().for_each(assert_no_snake_case_keys),
        _ => {}
    }
}

async fn send(router: Router, request: Request<Body>) -> Reply {
    let logs = Captured::default();
    let sink = logs.0.clone();
    let subscriber = logging::subscriber(LevelFilter::INFO, move || CapturedWriter(sink.clone()));
    let response = router
        .oneshot(request)
        .with_subscriber(subscriber)
        .await
        .unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    Reply {
        status,
        headers,
        text: String::from_utf8(bytes.to_vec()).unwrap(),
        logs,
    }
}

fn get_req(path: &str) -> Request<Body> {
    Request::builder().uri(path).body(Body::empty()).unwrap()
}

fn get_with_id(path: &str, id: &str) -> Request<Body> {
    Request::builder()
        .uri(path)
        .header("x-request-id", id)
        .body(Body::empty())
        .unwrap()
}

fn is_uuid_v7(id: &str) -> bool {
    id.len() == 36
        && id.chars().nth(14) == Some('7')
        && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

async fn boom() -> &'static str {
    panic!("kaboom-secret")
}

fn with_extra(extra: Router) -> Router {
    build_router_with(state(Mode::Ok).0, extra)
}

// 1
#[tokio::test]
async fn health_is_200_ok_and_checks_nothing() {
    let (state, probe) = state(Mode::Fail);
    let reply = send(build_router(state), get_req("/health")).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert!(
        reply
            .header("content-type")
            .unwrap()
            .starts_with("application/json")
    );
    assert_eq!(reply.json(), json!({"status": "ok"}));
    assert_eq!(probe.calls.load(Ordering::SeqCst), 0);
}

// 2
#[tokio::test]
async fn ready_is_200_when_postgres_answers() {
    let (state, probe) = state(Mode::Ok);
    let reply = send(build_router(state), get_req("/ready")).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(
        reply.json(),
        json!({"status": "ok", "checks": {"postgres": "ok"}})
    );
    assert_eq!(probe.calls.load(Ordering::SeqCst), 1);
}

// 3
#[tokio::test]
async fn ready_is_503_degraded_when_postgres_fails() {
    let reply = send(build_router(state(Mode::Fail).0), get_req("/ready")).await;
    assert_eq!(reply.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(reply.header("retry-after"), Some("5"));
    assert_eq!(
        reply.json(),
        json!({"status": "degraded", "checks": {"postgres": "failed"}})
    );
    assert!(!reply.text.contains("probe-secret"));
    let warns = reply.logs.with_msg("readiness check failed");
    assert_eq!(warns.len(), 1, "{:?}", reply.logs.lines());
    assert_eq!(warns[0]["level"], "warn");
    assert!(warns[0]["error"].as_str().unwrap().contains("probe-secret"));
    assert_eq!(warns[0]["request_id"], reply.request_id());
}

// 4
#[tokio::test]
async fn ready_is_503_when_postgres_hangs_past_the_timeout() {
    let started = Instant::now();
    let reply = send(build_router(state(Mode::Hang).0), get_req("/ready")).await;
    assert!(
        started.elapsed() < READY_TIMEOUT + Duration::from_millis(500),
        "took {:?}",
        started.elapsed()
    );
    assert_eq!(reply.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(reply.header("retry-after"), Some("5"));
    assert_eq!(
        reply.json(),
        json!({"status": "degraded", "checks": {"postgres": "failed"}})
    );
    let warns = reply.logs.with_msg("readiness check failed");
    assert_eq!(warns.len(), 1, "{:?}", reply.logs.lines());
    assert_eq!(warns[0]["level"], "warn");
    assert!(warns[0]["error"].as_str().is_some_and(|e| !e.is_empty()));
    assert_eq!(warns[0]["request_id"], reply.request_id());
}

// 5
#[tokio::test]
async fn unknown_path_is_404_not_found_envelope() {
    let reply = send(build_router(state(Mode::Ok).0), get_req("/nope")).await;
    reply.assert_error(StatusCode::NOT_FOUND, "not_found");
}

// 6
#[tokio::test]
async fn wrong_method_is_405_with_allow_header() {
    let request = Request::builder()
        .method(Method::POST)
        .uri("/health")
        .body(Body::empty())
        .unwrap();
    let reply = send(build_router(state(Mode::Ok).0), request).await;
    reply.assert_error(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed");
    assert!(
        reply
            .header("allow")
            .is_some_and(|allow| allow.contains("GET")),
        "{:?}",
        reply.headers
    );
}

// 7
#[tokio::test]
async fn panic_is_500_internal_without_the_panic_text() {
    let reply = send(
        with_extra(Router::new().route("/boom", get(boom))),
        get_req("/boom"),
    )
    .await;
    reply.assert_error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
    assert!(!reply.text.contains("kaboom-secret"));
    let errors: Vec<Value> = reply
        .logs
        .records()
        .into_iter()
        .filter(|r| r["level"] == "error")
        .collect();
    assert_eq!(errors.len(), 1, "{:?}", reply.logs.lines());
    assert!(
        errors[0]["error"]
            .as_str()
            .unwrap()
            .contains("kaboom-secret")
    );
    assert_eq!(errors[0]["request_id"], reply.request_id());
}

// 8
#[tokio::test]
async fn api_error_is_rendered_by_the_one_function() {
    let extra = Router::new()
        .route(
            "/conflict",
            get(|| async {
                Err::<(), _>(ApiError::new(ErrorCode::Conflict).with_message("Version 3 is stale."))
            }),
        )
        .route(
            "/invalid",
            get(|| async {
                Err::<(), _>(ApiError::invalid(vec![FieldError {
                    field: "/name".into(),
                    code: "out_of_range".into(),
                    message: "Must be at most 80 characters.".into(),
                }]))
            }),
        )
        .route(
            "/busy",
            get(|| async {
                Err::<(), _>(ApiError::new(ErrorCode::Unavailable).with_retry_after(7))
            }),
        )
        .route(
            "/who",
            get(|| async { Err::<(), _>(ApiError::new(ErrorCode::Unauthenticated)) }),
        )
        .route(
            "/internal",
            get(|| async {
                Err::<(), _>(
                    ApiError::new(ErrorCode::Internal)
                        .with_message("driver said secret-sql")
                        .with_cause("cause-secret"),
                )
            }),
        );
    let router = with_extra(extra);

    let reply = send(router.clone(), get_req("/conflict")).await;
    let body = reply.assert_error(StatusCode::CONFLICT, "conflict");
    assert_eq!(
        body["error"]["message"], "Version 3 is stale.",
        "a 4xx keeps the handler's sentence"
    );
    assert!(
        body["error"].get("errors").is_none(),
        "errors only appears when non-empty"
    );

    let reply = send(router.clone(), get_req("/invalid")).await;
    let body = reply.assert_error(StatusCode::BAD_REQUEST, "invalid_request");
    let errors = body["error"]["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0]["field"], "/name");
    assert_eq!(errors[0]["code"], "out_of_range");

    let reply = send(router.clone(), get_req("/busy")).await;
    reply.assert_error(StatusCode::SERVICE_UNAVAILABLE, "unavailable");
    assert_eq!(reply.header("retry-after"), Some("7"));

    let reply = send(router.clone(), get_req("/who")).await;
    reply.assert_error(StatusCode::UNAUTHORIZED, "unauthenticated");
    assert_eq!(reply.header("www-authenticate"), Some("Bearer"));

    let reply = send(router, get_req("/internal")).await;
    reply.assert_error(StatusCode::INTERNAL_SERVER_ERROR, "internal");
    assert!(
        !reply.text.contains("secret"),
        "a 5xx body carries only the registry message: {}",
        reply.text
    );
    let errors: Vec<Value> = reply
        .logs
        .records()
        .into_iter()
        .filter(|r| r["level"] == "error")
        .collect();
    assert_eq!(errors.len(), 1, "{:?}", reply.logs.lines());
    assert!(
        errors[0]["error"]
            .as_str()
            .unwrap()
            .contains("cause-secret")
    );
}

// 9
#[tokio::test]
async fn request_id_is_echoed_when_safe_and_generated_otherwise() {
    let router = build_router(state(Mode::Ok).0);
    let long_ok = "a".repeat(128);
    for id in ["abc-123_X.y", long_ok.as_str()] {
        let reply = send(router.clone(), get_with_id("/health", id)).await;
        assert_eq!(reply.request_id(), id);
    }
    let too_long = "a".repeat(129);
    for id in [too_long.as_str(), "", "has space", "semi;colon"] {
        let reply = send(router.clone(), get_with_id("/health", id)).await;
        assert!(
            is_uuid_v7(reply.request_id()),
            "{id:?} gave {:?}",
            reply.request_id()
        );
    }
    let reply = send(router.clone(), get_req("/health")).await;
    assert!(is_uuid_v7(reply.request_id()));

    let reply = send(router, get_with_id("/nope", "trace-me.1")).await;
    reply.assert_error(StatusCode::NOT_FOUND, "not_found");
    assert_eq!(reply.request_id(), "trace-me.1");
}

// 11
#[tokio::test]
async fn each_request_logs_one_info_line() {
    let router = build_router(state(Mode::Ok).0);

    let reply = send(router.clone(), get_with_id("/health", "log-1")).await;
    let done = reply.logs.with_msg("request completed");
    assert_eq!(done.len(), 1, "{:?}", reply.logs.lines());
    assert_eq!(done[0]["level"], "info");
    assert_eq!(done[0]["method"], "GET");
    assert_eq!(done[0]["route"], "/health");
    assert_eq!(done[0]["status"], 200);
    assert!(done[0]["duration_ms"].is_u64() || done[0]["duration_ms"].is_f64());
    assert_eq!(done[0]["request_id"], "log-1");

    let reply = send(router, get_with_id("/nope", "log-2")).await;
    let done = reply.logs.with_msg("request completed");
    assert_eq!(done.len(), 1, "{:?}", reply.logs.lines());
    assert_eq!(done[0]["level"], "info", "a 4xx is info");
    assert_eq!(done[0]["route"], "unmatched");
    assert_eq!(done[0]["status"], 404);
}

// 12
#[tokio::test]
async fn log_lines_are_flat_json_with_ts_level_msg_first() {
    let reply = send(build_router(state(Mode::Fail).0), get_req("/ready")).await;
    let lines = reply.logs.lines();
    assert!(lines.len() >= 2, "{lines:?}");
    for line in &lines {
        let ts = line.find("\"ts\":").expect("ts");
        let level = line.find("\"level\":").expect("level");
        let msg = line.find("\"msg\":").expect("msg");
        assert!(
            ts < level && level < msg,
            "ts, level, msg come first in that order: {line}"
        );
        let record: Value = serde_json::from_str(line).unwrap();
        assert!(record.get("fields").is_none(), "fields are flat: {line}");
        let ts = record["ts"].as_str().unwrap();
        assert_eq!(ts.len(), 24, "{ts}");
        assert!(ts.ends_with('Z') && ts.as_bytes()[19] == b'.', "{ts}");
        let level = record["level"].as_str().unwrap();
        assert_eq!(level, level.to_lowercase());
    }
}

#[test]
fn timestamps_are_utc_with_three_decimals() {
    let at = |ms: u64| logging::format_ts(UNIX_EPOCH + Duration::from_millis(ms));
    assert_eq!(at(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(at(1_762_849_800_000), "2025-11-11T08:30:00.000Z");
    assert_eq!(at(1_709_251_199_999), "2024-02-29T23:59:59.999Z");
    assert_eq!(at(951_868_800_000), "2000-03-01T00:00:00.000Z");
    assert_eq!(logging::format_ts(SystemTime::now()).len(), 24);
}
