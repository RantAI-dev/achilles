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

/// Everything the blob endpoints and `Session` extractor need.
#[derive(Clone)]
pub struct BlobState {
    pub(crate) auth: AuthState,
    pub(crate) service: Option<Arc<BlobService>>,
}

impl BlobState {
    /// Builds the state for `/v1/blobs/*`. When `service` is `None`, S3 is unconfigured and blob
    /// endpoints answer 503 `unavailable` after authenticating the caller.
    #[must_use]
    pub fn new(auth: AuthState, service: Option<Arc<BlobService>>) -> Self {
        Self { auth, service }
    }
}

impl FromRef<BlobState> for AuthState {
    fn from_ref(state: &BlobState) -> Self {
        state.auth.clone()
    }
}

/// The largest `/v1/blobs*` request body, matching `/v1/auth/*`.
pub(crate) const MAX_BODY_BYTES: usize = 16 * 1024;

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
