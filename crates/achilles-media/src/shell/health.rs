//! Whether the process lives, and whether it can take clients.

use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;

use super::Shell;

#[derive(Serialize)]
struct Health {
    status: &'static str,
}

#[derive(Serialize)]
struct Ready {
    status: &'static str,
    checks: Checks,
}

#[derive(Serialize)]
struct Checks {
    engine: &'static str,
}

/// The process answers. It asks nothing else, so a busy engine does not get it restarted.
pub(super) async fn health() -> Response {
    Json(Health { status: "ok" }).into_response()
}

/// The engine answers a command, and the server is not going away.
pub(super) async fn ready(State(shell): State<Arc<Shell>>) -> Response {
    // The answer comes within the time the engine handle gives a command.
    let ok = !shell.is_stopping() && shell.engine.stats().await.is_ok();
    let (code, status, engine) = if ok {
        (StatusCode::OK, "ok", "ok")
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "degraded", "failed")
    };
    let checks = Checks { engine };
    let mut response = (code, Json(Ready { status, checks })).into_response();
    if !ok {
        let after = HeaderValue::from_static("5");
        response.headers_mut().insert(header::RETRY_AFTER, after);
    }
    response
}
