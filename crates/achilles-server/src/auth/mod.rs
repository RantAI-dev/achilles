//! The `/v1/auth/*` endpoints: sign-in, sessions, invite acceptance and password resets.
//!
//! HTTP wiring only — every rule lives in `achilles-auth`. Handlers map `AuthError` through
//! `ApiError::from` and never build their own auth error responses (plan: "Server wiring").

pub(crate) mod cookie;
mod extract;
pub(crate) mod handlers;

use std::sync::Arc;
use std::time::Duration;

use crate::body_limit::MAX_BODY_BYTES;
use achilles_auth::AuthService;
use achilles_core::config::WebConfig;
use achilles_realtime::gateway::Gateway;
use axum::Router;
use axum::routing::{get, post};

pub use extract::{Session, SessionCookie};

/// The module names this server backs, returned as `capabilities` by `/me`, sign-in and invite
/// acceptance. Module tickets append to it; W1-4 added `admin` and `contacts`, W2-7 the department
/// tree and user groups, in Contacts and as Admin tabs, W4-2w `workspace` (Spaces, settings, assets).
/// `drive.versions` is the version history of a Drive file.
pub const CAPABILITIES: &[&str] = &[
    "admin",
    "chat",
    "contacts",
    "notifications",
    "contacts.departments",
    "contacts.groups",
    "admin.departments",
    "admin.groups",
    "admin.chats",
    "calendar.settings",
    "calendar.events",
    "calendar.recurrence",
    "calendar.rsvp",
    "calendar.notifications",
    "workspace",
    "docs.comments",
    "slides.comments",
    "docs.versions",
    "drive.versions",
    "tasks",
    "approvals",
];

/// Everything the auth endpoints and their middleware need.
#[derive(Clone)]
pub struct AuthState {
    pub(crate) service: Arc<AuthService>,
    pub(crate) web: WebConfig,
    pub(crate) cookie_secure: bool,
    pub(crate) session_ttl: Duration,
    pub(crate) gateway: Option<Arc<Gateway>>,
    pub(crate) capabilities: Vec<String>,
    /// The blob size limit in bytes from the same S3 configuration the blob service enforces;
    /// `None` when object storage is not configured, so uploads answer `503`.
    pub(crate) upload_max_bytes: Option<u64>,
    /// The limit of an upload in parts; `None` with `upload_max_bytes`.
    pub(crate) multipart_upload_max_bytes: Option<u64>,
}

impl AuthState {
    /// Builds the state around one shared service. Keeping `WebConfig` here puts the Origin guard
    /// and the client-IP resolution on the same configuration the service's links point at.
    #[must_use]
    pub fn new(
        service: Arc<AuthService>,
        web: WebConfig,
        cookie_secure: bool,
        session_ttl: Duration,
    ) -> Self {
        Self {
            service,
            web,
            cookie_secure,
            session_ttl,
            gateway: None,
            capabilities: CAPABILITIES.iter().map(|name| (*name).to_owned()).collect(),
            upload_max_bytes: None,
            multipart_upload_max_bytes: None,
        }
    }

    /// Attaches the realtime gateway so logout and password reset disconnect active sockets.
    #[must_use]
    pub fn with_gateway(mut self, gateway: Arc<Gateway>) -> Self {
        self.gateway = Some(gateway);
        self
    }

    /// Sets the capability list returned by `/v1/auth/me`, login, and invite acceptance.
    #[must_use]
    pub fn with_capabilities(mut self, capabilities: Vec<String>) -> Self {
        self.capabilities = capabilities;
        self
    }

    /// Sets the enforced blob size limit returned beside `capabilities`; `None` when object
    /// storage is not configured.
    #[must_use]
    pub fn with_upload_max_bytes(mut self, upload_max_bytes: Option<u64>) -> Self {
        self.upload_max_bytes = upload_max_bytes;
        self
    }

    /// Sets the limit of an upload in parts, returned beside the single one.
    #[must_use]
    pub fn with_multipart_upload_max_bytes(mut self, max_bytes: Option<u64>) -> Self {
        self.multipart_upload_max_bytes = max_bytes;
        self
    }
}

/// The auth routes, still carrying `AuthState`; `router.rs` supplies the state and the layers.
pub(crate) fn router() -> Router<AuthState> {
    Router::new()
        .route("/v1/auth/login", post(handlers::login))
        .route("/v1/auth/logout", post(handlers::logout))
        .route("/v1/auth/me", get(handlers::me))
        .route("/v1/auth/invites/accept", post(handlers::accept_invite))
        .route(
            "/v1/auth/password-resets/confirm",
            post(handlers::confirm_password_reset),
        )
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY_BYTES))
}
