//! The content of one kept version (`/v1/crdt/{assetId}/versions/{versionId}/state`), for the preview
//! before a restore. It has the access rule of the other version routes.

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use tokio::sync::OwnedSemaphorePermit;
use tracing::Instrument;

use crate::auth::Session;
use crate::crdt::CrdtState;
use crate::crdt::handlers::try_merge_permit;
use crate::crdt::versions::{failure, require_editor, scope_and_guard};
use crate::middleware::ErrorEnvelope;
use crate::workspace::parse_version_ids;

/// The bytes of one answer and its slot, which is free again when the last byte is dropped.
struct HeldAnswer {
    bytes: Vec<u8>,
    _slot: OwnedSemaphorePermit,
}

impl AsRef<[u8]> for HeldAnswer {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

/// Reads one kept version of a document as one Yjs v1 update. Nothing changes. There is no generation
/// header, because a generation names the live state.
#[utoipa::path(
    get,
    path = "/v1/crdt/{assetId}/versions/{versionId}/state",
    params(
        ("assetId" = String, Path, description = "Asset ID (UUID)"),
        ("versionId" = String, Path, description = "Version ID (UUID)"),
    ),
    responses(
        (
            status = 200,
            description = "The content of the version as one Yjs v1 update",
            content_type = "application/octet-stream",
            headers(("Cache-Control" = String, description = "no-store"))
        ),
        (status = 400, description = "Invalid assetId or versionId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit the document", body = ErrorEnvelope),
        (
            status = 404,
            description = "The document is not visible, or it has no kept version with this id",
            body = ErrorEnvelope
        ),
        (
            status = 503,
            description = "Too many whole states in memory at once",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn document_version_state(
    State(state): State<CrdtState>,
    session: Session,
    Path((raw_asset_id, raw_version_id)): Path<(String, String)>,
    request_id: Option<Extension<RequestId>>,
) -> Response {
    let read = async {
        let (asset_id, version_id) = parse_version_ids(&raw_asset_id, &raw_version_id)?;
        require_editor(&state, &session, asset_id).await?;
        // A version is a whole state in memory: a merge slot for the load, an answer slot until the
        // client has taken it.
        let merge_slot = try_merge_permit(&state.merge_permits)?;
        let answer_slot = try_merge_permit(&state.answer_permits)?;
        let (scope, guard) = scope_and_guard(&state, &session, request_id, asset_id);
        let store = state.store.clone();
        // A task of its own, so a dropped request keeps its slots until the decompression ends.
        let task = tokio::spawn(
            async move {
                let _merge_slot = merge_slot;
                let bytes = store.read_version(&scope, version_id, &guard).await?;
                Ok(HeldAnswer {
                    bytes,
                    _slot: answer_slot,
                })
            }
            .in_current_span(),
        );
        task.await
            .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err))?
            .map_err(failure)
    };
    match read.await {
        Ok(answer) => (
            StatusCode::OK,
            [
                (
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/octet-stream"),
                ),
                (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            ],
            bytes::Bytes::from_owner(answer),
        )
            .into_response(),
        Err(err) => err.into_response(),
    }
}
