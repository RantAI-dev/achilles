//! HTTP router, middleware, health and readiness for the achilles-server binary.

pub mod logging;
mod middleware;
pub mod openapi;
mod ready;
mod router;
mod serve;

pub use middleware::render_error;
pub use ready::{AppState, ProbeError, ReadinessProbe};
pub use router::{build_router, build_router_with};
pub use serve::{ServerError, run};
