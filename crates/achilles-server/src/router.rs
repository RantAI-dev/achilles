use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::Router;
use axum::routing::get;
use tower_http::catch_panic::CatchPanicLayer;

use crate::auth;
use crate::middleware;
use crate::org::{self, OrgState};
use crate::ready::{self, AppState};
use crate::web_guard;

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

/// Builds the application router without the org endpoints: `/health`, `/ready` and
/// `/v1/auth/*`, wrapped — outermost first — in the request layer, CORS, the Origin guard and the
/// panic catcher (plan: "Layer order in build_app").
pub fn build_app(state: AppState, auth: auth::AuthState) -> Router {
    layered(state, auth, Router::new())
}

/// The full application: [`build_app`] plus the W1-4 org endpoints, under the same layers.
pub fn build_app_with_org(state: AppState, org: OrgState) -> Router {
    let auth = org.auth.clone();
    layered(state, auth, org::router().with_state(org))
}

fn layered(state: AppState, auth: auth::AuthState, extra: Router) -> Router {
    let routes = Router::new()
        .route("/health", get(ready::health))
        .route("/ready", get(ready::ready))
        .with_state(state)
        .merge(auth::router().with_state(auth.clone()))
        .merge(extra)
        .fallback(fallback_not_found)
        .method_not_allowed_fallback(fallback_method_not_allowed);
    // Applied inner-to-outer, so the outermost layer is added last: panics become ApiError inside
    // the guard and the CORS layer, and every request completes inside request_layer's span.
    let guarded = routes
        .layer(CatchPanicLayer::custom(middleware::handle_panic))
        .layer(axum::middleware::from_fn_with_state(
            auth.clone(),
            web_guard::origin_guard,
        ));
    let guarded = match web_guard::cors_layer(&auth.web) {
        Some(cors) => guarded.layer(cors),
        None => guarded,
    };
    guarded.layer(axum::middleware::from_fn(middleware::request_layer))
}

async fn fallback_not_found() -> ApiError {
    ApiError::new(ErrorCode::NotFound)
}

async fn fallback_method_not_allowed() -> ApiError {
    ApiError::new(ErrorCode::MethodNotAllowed)
}
