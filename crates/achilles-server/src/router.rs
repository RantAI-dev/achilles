use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::Router;
use axum::routing::get;
use tower_http::catch_panic::CatchPanicLayer;

use crate::middleware;
use crate::ready::{self, AppState};

/// Builds the HTTP router with `/health` and `/ready` only.
pub fn build_router(state: AppState) -> Router {
    build_router_with(state, Router::new())
}

/// Builds the HTTP router, mounts `extra` routes, attaches 404/405 fallbacks, and wraps all routes in standard layers.
pub fn build_router_with(state: AppState, extra: Router) -> Router {
    Router::new()
        .route("/health", get(ready::health))
        .route("/ready", get(ready::ready))
        .with_state(state)
        .merge(extra)
        .fallback(fallback_not_found)
        .method_not_allowed_fallback(fallback_method_not_allowed)
        // Applied inner-to-outer: panics become ApiError inside request_layer.
        .layer(CatchPanicLayer::custom(middleware::handle_panic))
        .layer(axum::middleware::from_fn(middleware::request_layer))
}

async fn fallback_not_found() -> ApiError {
    ApiError::new(ErrorCode::NotFound)
}

async fn fallback_method_not_allowed() -> ApiError {
    ApiError::new(ErrorCode::MethodNotAllowed)
}
