//! The `/v1/blobs/*` endpoints: presigned upload creation, verification/completion, metadata read,
//! and presigned download issuance.
//!
//! HTTP wiring only — every rule lives in `achilles-blobs`.

mod extract;
pub(crate) mod handlers;

use std::sync::Arc;

use achilles_blobs::BlobService;
use axum::Router;
use axum::extract::FromRef;
use axum::routing::{get, post};

use crate::auth::AuthState;
use crate::body_limit::MAX_BODY_BYTES;

/// Everything the blob endpoints and `Session` extractor need.
#[derive(Clone)]
pub struct BlobState {
    pub(crate) auth: AuthState,
    pub(crate) service: Option<Arc<BlobService>>,
    /// Counts the detached completion tasks, so shutdown can wait for them.
    complete_tasks: crate::PendingTasks,
}

impl BlobState {
    /// Builds the state for `/v1/blobs/*`. When `service` is `None`, S3 is unconfigured and blob
    /// endpoints answer 503 `unavailable` after authenticating the caller.
    #[must_use]
    pub fn new(auth: AuthState, service: Option<Arc<BlobService>>) -> Self {
        Self {
            auth,
            service,
            complete_tasks: crate::PendingTasks::with_limit(
                crate::pending_tasks::COMPLETE_MAX_RUNNING,
            ),
        }
    }

    /// Attaches the detached-task count graceful shutdown waits for. Boot passes the same
    /// one it waits on itself; every other construction keeps its own.
    #[must_use]
    pub fn with_complete_tasks(mut self, complete_tasks: crate::PendingTasks) -> Self {
        self.complete_tasks = complete_tasks;
        self
    }

    pub(crate) fn complete_tasks(&self) -> &crate::PendingTasks {
        &self.complete_tasks
    }
}

impl FromRef<BlobState> for AuthState {
    fn from_ref(state: &BlobState) -> Self {
        state.auth.clone()
    }
}

/// The blob routes, still carrying `BlobState`; `router.rs` supplies the state and the layers.
pub(crate) fn router() -> Router<BlobState> {
    Router::new()
        .route("/v1/blobs", post(handlers::create_blob))
        .route(
            "/v1/blobs/{id}",
            get(handlers::get_blob).delete(handlers::cancel_blob),
        )
        .route("/v1/blobs/{id}/complete", post(handlers::complete_blob))
        .route("/v1/blobs/{id}/download", get(handlers::download_blob))
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY_BYTES))
}
