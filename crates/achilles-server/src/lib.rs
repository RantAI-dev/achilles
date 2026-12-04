//! HTTP router, middleware, health, readiness and `/v1/auth/*` for the achilles-server binary.

pub mod auth;
pub mod blobs;
pub mod bootstrap;
pub mod chat;
pub mod logging;
mod middleware;
pub mod notifications;
pub mod openapi;
pub mod org;
mod ready;
mod router;
pub mod seed_dev;
mod serve;
mod web_guard;
pub mod ws;

pub use auth::{AuthState, CAPABILITIES};
pub use chat::ChatState;
pub use middleware::render_error;
pub use notifications::NotificationsState;
pub use org::OrgState;
pub use ready::{AppState, ProbeError, ReadinessProbe};
pub use router::{
    build_app, build_app_with_blobs, build_app_with_chat, build_app_with_notifications,
    build_app_with_org, build_app_with_realtime, build_router, build_router_with,
};
pub use serve::{ServerError, run};
pub use ws::WsState;
