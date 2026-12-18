//! The org storage figures under `/v1/workspace/storage`, behind the web quota bar.

use achilles_core::error::ApiError;
use achilles_workspace::storage::WorkspaceStorage;
use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;

use super::workspace_caller;
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(get_workspace_storage),
    components(schemas(WorkspaceStorageResponse))
)]
pub(super) struct StorageDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new().route(
        "/v1/workspace/storage",
        axum::routing::get(get_workspace_storage),
    )
}

/// The largest integer a JSON number holds exactly (2^53 - 1). A read with no configured quota
/// answers `u64::MAX`, which the browser would round, so the response clamps to this value.
const MAX_EXACT_JSON_INTEGER: u64 = 9_007_199_254_740_991;

/// The caller's org storage figures: used, active and trash bytes beside the limit.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceStorageResponse {
    pub used_bytes: u64,
    pub active_bytes: u64,
    pub trash_bytes: u64,
    /// The org quota in bytes. `9007199254740991` (2^53 - 1) means no limit is configured.
    pub limit_bytes: u64,
}

impl From<WorkspaceStorage> for WorkspaceStorageResponse {
    fn from(storage: WorkspaceStorage) -> Self {
        Self {
            used_bytes: storage.used_bytes,
            active_bytes: storage.active_bytes,
            trash_bytes: storage.trash_bytes,
            limit_bytes: storage.limit_bytes.min(MAX_EXACT_JSON_INTEGER),
        }
    }
}

/// Reads the caller's org storage figures. Guests are refused.
#[utoipa::path(
    get,
    path = "/v1/workspace/storage",
    responses(
        (status = 200, description = "Org storage figures", body = WorkspaceStorageResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests do not read org storage figures", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_workspace_storage(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
) -> Response {
    let caller = workspace_caller(&caller);
    match state.workspace_service().get_storage(&caller).await {
        Ok(storage) => (
            StatusCode::OK,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(WorkspaceStorageResponse::from(storage)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    fn storage(limit_bytes: u64) -> WorkspaceStorage {
        WorkspaceStorage {
            used_bytes: 1,
            active_bytes: 1,
            trash_bytes: 0,
            limit_bytes,
        }
    }

    #[test]
    fn a_configured_limit_passes_through_unchanged() {
        let response = WorkspaceStorageResponse::from(storage(1_000_000));
        assert_eq!(response.limit_bytes, 1_000_000);
    }

    #[test]
    fn no_configured_limit_stays_an_exact_json_number() {
        let response = WorkspaceStorageResponse::from(storage(u64::MAX));
        assert_eq!(response.limit_bytes, 9_007_199_254_740_991);
        let json = serde_json::to_value(&response).unwrap();
        assert_eq!(
            json.get("limitBytes"),
            Some(&serde_json::json!(9_007_199_254_740_991_u64))
        );
    }
}
