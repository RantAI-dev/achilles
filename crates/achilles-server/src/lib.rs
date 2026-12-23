//! HTTP router, middleware, health, readiness and `/v1/auth/*` for the achilles-server binary.

pub mod access_frames;
pub mod auth;
pub mod blobs;
pub(crate) mod body_limit;
pub mod bootstrap;
pub mod calendar;
pub mod calls;
pub mod chat;
pub mod crdt;
pub mod docs;
pub(crate) mod json_fields;
pub mod logging;
pub mod meetings;
mod middleware;
pub mod notifications;
pub mod office;
pub mod openapi;
pub mod org;
mod pending_tasks;
mod ready;
pub mod recordings;
mod router;
pub mod seed_dev;
mod serve;
pub mod storage_boot;
mod storage_quota;
pub mod test_jobs;
mod web_guard;
pub mod workspace;
pub mod ws;

pub use auth::{AuthState, CAPABILITIES};
pub use calls::CallsState;
pub use chat::ChatState;
pub use meetings::{LiveKitWebhookState, MeetingsState};
pub use middleware::render_error;
pub use notifications::NotificationsState;
pub use org::OrgState;
pub use pending_tasks::{CompleteTasks, PendingTasks, ThumbnailTasks};
pub use ready::{AppState, ProbeError, ReadinessProbe};
pub use router::{
    build_app, build_app_for_env, build_app_with_blobs, build_app_with_chat,
    build_app_with_meetings, build_app_with_meetings_and_crdt, build_app_with_notifications,
    build_app_with_org, build_app_with_realtime, build_router, build_router_with,
};
pub use serve::{ServerError, run};
pub use test_jobs::TestJobsState;
pub use ws::WsState;
