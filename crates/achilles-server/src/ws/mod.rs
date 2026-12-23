//! WebSocket gateway HTTP endpoints (`POST /v1/ws-ticket`, `GET /v1/ws`), transport adapter,
//! and database/auth dependency implementations.

pub(crate) mod deps;
pub(crate) mod handlers;
pub(crate) mod linger;
#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod linger_tests;
mod transport;

use std::sync::Arc;

use achilles_realtime::gateway::Gateway;
use achilles_realtime::ticket::TicketStore;
use axum::Router;
use axum::extract::FromRef;
use axum::routing::{get, post};

use crate::auth::AuthState;

/// Shared state for `/v1/ws-ticket` and `/v1/ws`.
#[derive(Clone)]
pub struct WsState {
    pub(crate) auth: AuthState,
    pub(crate) gateway: Arc<Gateway>,
    pub(crate) tickets: Arc<TicketStore>,
    pub(crate) allowed_origins: Vec<String>,
}

impl WsState {
    /// Builds the WebSocket state from the shared auth state, realtime gateway, ticket store, and
    /// configured allowed origins (`ACHILLES_WS_ALLOWED_ORIGINS`).
    #[must_use]
    pub fn new(
        auth: AuthState,
        gateway: Arc<Gateway>,
        tickets: Arc<TicketStore>,
        allowed_origins: Vec<String>,
    ) -> Self {
        let allowed_origins = allowed_origins
            .into_iter()
            .map(|origin| origin.to_ascii_lowercase())
            .collect();
        Self {
            auth,
            gateway,
            tickets,
            allowed_origins,
        }
    }
}

impl FromRef<WsState> for AuthState {
    fn from_ref(state: &WsState) -> Self {
        state.auth.clone()
    }
}

/// The realtime routes, still carrying `WsState`; `router.rs` supplies the state and the layers.
pub(crate) fn router() -> Router<WsState> {
    Router::new()
        .route("/v1/ws-ticket", post(handlers::issue_ticket))
        .route("/v1/ws", get(handlers::ws_upgrade))
}
