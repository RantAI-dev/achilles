//! HTTP router, middleware, health, readiness and `/v1/auth/*` for the achilles-server binary.

pub mod auth;
pub mod blobs;
pub mod logging;
mod middleware;
pub mod openapi;
mod ready;
mod router;
mod serve;
mod web_guard;

pub use auth::{AuthState, CAPABILITIES};
pub use middleware::render_error;
pub use ready::{AppState, ProbeError, ReadinessProbe};
pub use router::{build_app, build_app_with_blobs, build_router, build_router_with};
pub use serve::{ServerError, run};
