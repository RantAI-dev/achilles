use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_core::request_id::RequestId;
use axum::Json;
use axum::extract::{Extension, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;

/// Internal cause returned by a failing readiness probe; logged and never sent to clients.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{0}")]
pub struct ProbeError(String);

impl ProbeError {
    #[must_use]
    pub fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

/// Dependency probe used by `GET /ready`.
pub trait ReadinessProbe: Send + Sync + 'static {
    fn check_postgres(&self) -> Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>>;
}

impl ReadinessProbe for achilles_db::Db {
    fn check_postgres(&self) -> Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>> {
        Box::pin(async move {
            self.ping()
                .await
                .map_err(|err| ProbeError::new(err.to_string()))
        })
    }
}

/// Shared state mounted on the core server routes. Built with `AppState::new`, so later waves can
/// add fields without breaking callers.
#[derive(Clone)]
pub struct AppState {
    pub(crate) probe: Arc<dyn ReadinessProbe>,
    pub(crate) ready_timeout: Duration,
}

impl AppState {
    #[must_use]
    pub fn new(probe: Arc<dyn ReadinessProbe>, ready_timeout: Duration) -> Self {
        Self {
            probe,
            ready_timeout,
        }
    }
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HealthBody {
    status: &'static str,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadyChecks {
    postgres: &'static str,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadyBody {
    status: &'static str,
    checks: ReadyChecks,
}

/// Liveness endpoint: confirms the HTTP server is responding without hitting dependencies.
#[utoipa::path(
    get,
    path = "/health",
    responses(
        (status = 200, description = "Server is healthy", body = HealthBody)
    )
)]
pub(crate) async fn health() -> Response {
    (StatusCode::OK, Json(HealthBody { status: "ok" })).into_response()
}

/// Readiness endpoint: verifies PostgreSQL responds within `ready_timeout`.
#[utoipa::path(
    get,
    path = "/ready",
    responses(
        (status = 200, description = "Server and dependencies are ready", body = ReadyBody),
        (
            status = 503,
            description = "Dependency readiness check failed",
            body = ReadyBody,
            headers(
                ("Retry-After" = String, description = "Seconds to wait before retrying")
            )
        )
    )
)]
pub(crate) async fn ready(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
) -> Response {
    let outcome = tokio::time::timeout(state.ready_timeout, state.probe.check_postgres()).await;
    let cause = match outcome {
        Ok(Ok(())) => {
            return (
                StatusCode::OK,
                Json(ReadyBody {
                    status: "ok",
                    checks: ReadyChecks { postgres: "ok" },
                }),
            )
                .into_response();
        }
        Ok(Err(err)) => err.to_string(),
        Err(_) => format!(
            "readiness probe timed out after {} ms",
            state.ready_timeout.as_millis()
        ),
    };

    tracing::warn!(
        request_id = %request_id.as_str(),
        error = %cause,
        "readiness check failed"
    );

    (
        StatusCode::SERVICE_UNAVAILABLE,
        [(header::RETRY_AFTER, HeaderValue::from_static("5"))],
        Json(ReadyBody {
            status: "degraded",
            checks: ReadyChecks { postgres: "failed" },
        }),
    )
        .into_response()
}
