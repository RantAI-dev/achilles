//! `POST /v1/crdt/{assetId}/versions/{versionId}/restore`: an editor makes a kept version the live
//! state. One task of its own runs the merge, the commit and the close of the document's rooms, so a
//! dropped request cannot leave a room that shows the replaced state.

use std::sync::Arc;
use std::time::Duration;

use achilles_collab::manager::RoomManager;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_crdt::{
    CrdtError, CrdtStore, RestoreOutcome, Restored, UnsettledRestore, VersionError, VersionGuard,
    VersionScope,
};
use axum::Json;
use axum::body::Body;
use axum::extract::{Extension, Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;
use tracing::Instrument;
use uuid::Uuid;

use achilles_workspace::WorkspaceError;

use crate::auth::Session;
use crate::crdt::CrdtState;
use crate::crdt::handlers::{RETRY_AFTER_SECONDS, try_merge_permit};
use crate::crdt::versions::{
    DocumentVersion, failure, field_error, require_editor, scope_and_guard,
};
use crate::middleware::ErrorEnvelope;
use crate::workspace::parse_version_ids;
use crate::workspace::read_json_exact;

/// The longest wait between two questions about a commit whose reply was lost. The first is 1 s.
const SETTLE_WAIT_CAP: Duration = Duration::from_secs(30);
/// How long the asking goes on.
const SETTLE_FOR: Duration = Duration::from_secs(600);

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RestoreVersionRequest {
    /// The generation the caller last saw, a whole number of at least 1.
    #[serde(default)]
    #[schema(value_type = i64, required = true, minimum = 1)]
    expected_generation: serde_json::Value,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestoredDocumentVersion {
    version: DocumentVersion,
    generation: i64,
    #[schema(required = true)]
    previous_version_id: Option<String>,
}

impl From<Restored> for RestoredDocumentVersion {
    fn from(done: Restored) -> Self {
        Self {
            version: done.version.into(),
            generation: done.generation,
            previous_version_id: done.previous_version_id.map(|id| id.to_string()),
        }
    }
}

/// Takes any JSON value, so one of another type is an error that names the field too.
fn valid_generation(raw: &serde_json::Value) -> Result<i64, ApiError> {
    raw.as_i64()
        .filter(|generation| *generation >= 1)
        .ok_or_else(|| {
            field_error(
                "/expectedGeneration",
                "Expected generation must be a whole number of at least 1.",
            )
        })
}

/// A judged request: what the restore runs with.
pub(super) struct Restore {
    pub(super) store: Arc<CrdtStore>,
    pub(super) manager: Arc<RoomManager>,
    pub(super) permits: Arc<Semaphore>,
    pub(super) scope: VersionScope,
    pub(super) version_id: Uuid,
    pub(super) expected_generation: i64,
}

impl Restore {
    pub(super) async fn run(
        self,
        guard: impl VersionGuard + 'static,
    ) -> Result<Restored, ApiError> {
        let permit = try_merge_permit(&self.permits)?;
        let task = tokio::spawn(self.commit_and_close(permit, guard).in_current_span());
        task.await
            .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err))?
    }

    async fn commit_and_close(
        self,
        permit: OwnedSemaphorePermit,
        guard: impl VersionGuard,
    ) -> Result<Restored, ApiError> {
        let outcome = self
            .store
            .restore_version(
                &self.scope,
                self.version_id,
                self.expected_generation,
                &guard,
            )
            .await;
        // Before the repeated questions, which last as long as the database is away.
        drop(permit);
        match outcome {
            RestoreOutcome::Refused(err) => Err(failure(err)),
            RestoreOutcome::Settled(Ok(done)) => {
                self.manager
                    .close_asset_below(self.scope.asset_id, done.generation)
                    .await;
                Ok(done)
            }
            RestoreOutcome::Settled(Err(err)) => Err(not_landed(err)),
            RestoreOutcome::Unsettled(open) => {
                tokio::spawn(settle(self.store, self.manager, open).in_current_span());
                Err(ApiError::new(ErrorCode::Unavailable).with_retry_after(RETRY_AFTER_SECONDS))
            }
        }
    }
}

/// A commit that is known to have failed. A lost connection is worth another try.
fn not_landed(err: VersionError) -> ApiError {
    match err {
        VersionError::Storage(CrdtError::Db(cause)) if achilles_db::is_retryable_error(&cause) => {
            ApiError::new(ErrorCode::Unavailable)
                .with_retry_after(RETRY_AFTER_SECONDS)
                .with_cause(cause)
        }
        other => failure(other),
    }
}

/// Asks whether a restore whose reply was lost landed, until the database answers, and closes the
/// rooms of the replaced state when it did.
async fn settle(store: Arc<CrdtStore>, manager: Arc<RoomManager>, open: UnsettledRestore) {
    let started = Instant::now();
    let mut wait = Duration::from_secs(1);
    while started.elapsed() < SETTLE_FOR {
        tokio::time::sleep(wait).await;
        match store.settle_restore(&open).await {
            Ok(landed) => {
                if landed {
                    manager
                        .close_asset_below(open.asset_id, open.generation)
                        .await;
                }
                return;
            }
            Err(err) => {
                tracing::warn!(asset_id = %open.asset_id, error = %err, "asking about a restore failed");
            }
        }
        wait = (wait * 2).min(SETTLE_WAIT_CAP);
    }
    tracing::error!(asset_id = %open.asset_id, "a restore is still unsettled, so no room was closed");
}

/// Makes one kept version the live state of the document.
#[utoipa::path(
    post,
    path = "/v1/crdt/{assetId}/versions/{versionId}/restore",
    params(
        ("assetId" = String, Path, description = "Asset ID (UUID)"),
        ("versionId" = String, Path, description = "Version ID (UUID)"),
    ),
    request_body = RestoreVersionRequest,
    responses(
        (status = 200, description = "The version that is live now", body = RestoredDocumentVersion),
        (status = 400, description = "Invalid assetId, versionId, expectedGeneration or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit the document, or the request origin is not allowed", body = ErrorEnvelope),
        (
            status = 404,
            description = "The document is not visible, or it has no kept version with this id",
            body = ErrorEnvelope
        ),
        (
            status = 409,
            description = "The document is at another generation, or its kind is closed here",
            body = ErrorEnvelope
        ),
        (
            status = 503,
            description = "Too many merges at once, the document stayed busy, or the result of the commit is not known yet",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn restore_document_version(
    State(state): State<CrdtState>,
    session: Session,
    Path((raw_asset_id, raw_version_id)): Path<(String, String)>,
    request_id: Option<Extension<RequestId>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let restored = async {
        let (asset_id, version_id) = parse_version_ids(&raw_asset_id, &raw_version_id)?;
        let kind = require_editor(&state, &session, asset_id).await?;
        if state.workspace.hooks().is_closed(kind) {
            return Err(ApiError::from(WorkspaceError::KindClosed));
        }
        let request: RestoreVersionRequest = read_json_exact(&headers, body).await?;
        let expected_generation = valid_generation(&request.expected_generation)?;
        let (scope, guard) = scope_and_guard(&state, &session, request_id, asset_id);
        let restore = Restore {
            store: Arc::clone(&state.store),
            manager: Arc::clone(&state.manager),
            permits: Arc::clone(&state.merge_permits),
            scope,
            version_id,
            expected_generation,
        };
        restore.run(guard).await
    };
    match restored.await {
        Ok(done) => Json(RestoredDocumentVersion::from(done)).into_response(),
        Err(err) => err.into_response(),
    }
}

#[cfg(all(test, feature = "pg-tests"))]
#[path = "restore_pg_tests.rs"]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod pg_tests;
