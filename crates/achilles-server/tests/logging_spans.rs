#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W1-2 plan behaviours 35 and 36: logs written while a request is handled
//! carry its `request_id`, and `LOG_LEVEL=warn` keeps an info span's fields on warn events.
//! Written by the lead before the fix; do not edit to make them pass.

use std::future::Future;
use std::io::Write;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_server::{AppState, ProbeError, ReadinessProbe, build_router_with, logging};
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use axum::routing::get;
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

#[derive(Clone)]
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

impl Sink {
    fn lines(&self) -> Vec<Value> {
        String::from_utf8(self.0.lock().unwrap().clone())
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }
}

async fn handler_logs() -> &'static str {
    tracing::info!(step = "info", "handler info");
    tracing::warn!(step = "warn", "handler warn");
    "ok"
}

async fn get_with_level(level: LevelFilter, request_id: &str) -> Vec<Value> {
    let sink = Sink(Arc::new(Mutex::new(Vec::new())));
    let writer = sink.clone();
    let subscriber = logging::subscriber(level, move || writer.clone());
    let state = AppState::new(Arc::new(OkProbe), Duration::from_millis(200));
    let router = build_router_with(state, Router::new().route("/logs", get(handler_logs)));
    let request = Request::builder()
        .uri("/logs")
        .header("x-request-id", request_id)
        .body(Body::empty())
        .unwrap();
    let response = router
        .oneshot(request)
        .with_subscriber(subscriber)
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    sink.lines()
}

#[tokio::test]
async fn handler_logs_inherit_the_request_id_at_info() {
    let lines = get_with_level(LevelFilter::INFO, "span-info-0001").await;
    let info = lines
        .iter()
        .find(|line| line["msg"] == "handler info")
        .expect("the handler's info line is logged");
    assert_eq!(info["request_id"], "span-info-0001", "{info}");
    let warn = lines
        .iter()
        .find(|line| line["msg"] == "handler warn")
        .expect("the handler's warn line is logged");
    assert_eq!(warn["request_id"], "span-info-0001", "{warn}");
}

#[tokio::test]
async fn warn_level_keeps_the_request_id_on_warn_events_and_drops_info() {
    let lines = get_with_level(LevelFilter::WARN, "span-warn-0001").await;
    assert!(
        lines.iter().all(|line| line["level"] != "info"),
        "info events are dropped at warn: {lines:?}"
    );
    let warn = lines
        .iter()
        .find(|line| line["msg"] == "handler warn")
        .expect("the handler's warn line is logged");
    assert_eq!(warn["request_id"], "span-warn-0001", "{warn}");
}

#[test]
fn warn_level_keeps_info_span_fields() {
    let sink = Sink(Arc::new(Mutex::new(Vec::new())));
    let writer = sink.clone();
    let subscriber = logging::subscriber(LevelFilter::WARN, move || writer.clone());
    tracing::subscriber::with_default(subscriber, || {
        let span = tracing::info_span!("job", job_id = "j-1");
        let _entered = span.enter();
        tracing::info!("dropped");
        tracing::warn!("kept");
    });
    let lines = sink.lines();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(lines[0]["msg"], "kept");
    assert_eq!(lines[0]["job_id"], "j-1", "{}", lines[0]);
}
