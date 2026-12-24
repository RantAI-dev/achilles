//! Document routes (`/v1/crdt/{assetId}/*`): the scoped ticket, the whole-state read, the
//! document socket and the version history. The room engine lives in `achilles-collab`; this module
//! wires it to the store, the Docs handler and the workspace access check.

pub mod access;
pub mod boot;
pub mod handlers;
#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "tests"
)]
pub(crate) mod linger_tests;
pub(crate) mod restore;
pub(crate) mod revocation;
#[cfg(all(test, feature = "pg-tests"))]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod socket_doubles;
mod transport;
pub(crate) mod version_state;
pub(crate) mod versions;

use std::collections::HashSet;
use std::sync::Arc;

use achilles_collab::manager::RoomManager;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtStore;
use achilles_docs::comments::{ThreadChange, ThreadChangeNotifier};
use achilles_realtime::gateway::Gateway;
use achilles_realtime::ticket::TicketStore;
use achilles_workspace::WorkspaceService;
use axum::Router;
use axum::extract::FromRef;
use axum::routing::{get, patch, post};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::auth::AuthState;
use crate::office::exports::ExportServices;

/// How many state merges run at once. A merge applies every stored update in memory, so
/// the bound keeps a burst of fresh loads from stacking up whole documents.
const STATE_MERGE_PERMITS: usize = 4;
/// A slow client keeps a whole version in memory until it has taken it, so those answers are bounded.
const VERSION_ANSWER_PERMITS: usize = 16;

/// Shared state for the document routes.
#[derive(Clone)]
pub struct CrdtState {
    pub(crate) auth: AuthState,
    pub(crate) workspace: WorkspaceService,
    pub(crate) store: Arc<CrdtStore>,
    pub(crate) manager: Arc<RoomManager>,
    pub(crate) tickets: Arc<TicketStore>,
    pub(crate) gateway: Arc<Gateway>,
    pub(crate) allowed_origins: Vec<String>,
    /// The asset kinds with a registered handler: the ticket and state routes answer the
    /// same 404 for a kind without one as for a missing asset.
    pub(crate) handler_kinds: HashSet<AssetKind>,
    pub(crate) max_frame_bytes: usize,
    pub(crate) merge_permits: Arc<Semaphore>,
    /// Version answers under way, apart from the merges so that no slow reader holds up a document.
    pub(crate) answer_permits: Arc<Semaphore>,
    /// What the export routes need beside the document; `None` without object storage.
    pub(crate) office_exports: Option<Arc<ExportServices>>,
}

/// The open document rooms are told of a comment change after its commit (frame `0x07`).
impl ThreadChangeNotifier for CrdtState {
    fn notify(&self, org_id: Uuid, asset_id: Uuid, thread_id: Uuid, change: ThreadChange) {
        self.manager
            .hint_comments(org_id, asset_id, thread_id, change.as_str());
    }
}

impl CrdtState {
    #[must_use]
    #[allow(
        clippy::too_many_arguments,
        reason = "state gathers one dependency per existing service"
    )]
    pub fn new(
        auth: AuthState,
        workspace: WorkspaceService,
        store: Arc<CrdtStore>,
        manager: Arc<RoomManager>,
        tickets: Arc<TicketStore>,
        gateway: Arc<Gateway>,
        allowed_origins: Vec<String>,
        handler_kinds: HashSet<AssetKind>,
        max_frame_bytes: usize,
    ) -> Self {
        Self {
            auth,
            workspace,
            store,
            manager,
            tickets,
            gateway,
            allowed_origins,
            handler_kinds,
            max_frame_bytes,
            merge_permits: Arc::new(Semaphore::new(STATE_MERGE_PERMITS)),
            answer_permits: Arc::new(Semaphore::new(VERSION_ANSWER_PERMITS)),
            office_exports: None,
        }
    }

    /// Gives the export routes their services.
    #[must_use]
    pub fn with_office_exports(mut self, exports: Option<ExportServices>) -> Self {
        self.office_exports = exports.map(Arc::new);
        self
    }

    /// The merge semaphore, so a test can hold every slot: with none free the state
    /// route must answer 503 before it loads anything.
    #[cfg(any(test, feature = "pg-tests"))]
    pub fn merge_permits(&self) -> Arc<Semaphore> {
        Arc::clone(&self.merge_permits)
    }
}

impl FromRef<CrdtState> for AuthState {
    fn from_ref(state: &CrdtState) -> Self {
        state.auth.clone()
    }
}

/// The document routes, still carrying `CrdtState`; `router.rs` supplies the state and the
/// layers. The socket route is served but not described in OpenAPI, like `/v1/ws`.
pub fn router() -> Router<CrdtState> {
    Router::new()
        .route(
            "/v1/crdt/{assetId}/ws-ticket",
            post(handlers::issue_document_ticket),
        )
        .route("/v1/crdt/{assetId}/state", get(handlers::document_state))
        .route("/v1/crdt/{assetId}/ws", get(handlers::document_socket))
        .route(
            "/v1/crdt/{assetId}/versions",
            get(versions::list_document_versions).post(versions::name_live_document_version),
        )
        .route(
            "/v1/crdt/{assetId}/versions/{versionId}",
            patch(versions::name_document_version),
        )
        .route(
            "/v1/crdt/{assetId}/versions/{versionId}/state",
            get(version_state::document_version_state),
        )
        .route(
            "/v1/crdt/{assetId}/versions/{versionId}/restore",
            post(restore::restore_document_version),
        )
}
