//! The history of a Drive file under `/v1/workspace/assets/{assetId}/versions`: the list, the
//! restore of one version, its pin and its download. Only the download needs object storage.

use achilles_core::error::ApiError;
use achilles_workspace::files::versions::{PIN_LIMIT, PinnedVersion, RestoredVersion, VersionPage};
use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::downloads::{FileDownloadResponse, issue_download, parse_disposition, parse_variant};
use super::file_versions::{FileVersionResponse, FileVersionResultResponse};
use super::files::unavailable;
use super::{AssetResponse, parse_uuid, query_value, read_json_exact, workspace_caller};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_file_versions,
        restore_file_version,
        pin_file_version,
        download_file_version
    ),
    components(schemas(
        FileVersionListResponse,
        RestoreVersionRequest,
        PinVersionRequest,
        FileVersionPinResponse,
        FileVersionResultResponse,
        FileDownloadResponse,
    ))
)]
pub(super) struct VersionHistoryDoc;

/// Parses both ids of a version path. Both are judged, so one answer names every bad one.
pub(crate) fn parse_version_ids(
    raw_asset_id: &str,
    raw_version_id: &str,
) -> Result<(Uuid, Uuid), ApiError> {
    let asset_id = parse_uuid("/assetId", raw_asset_id);
    let version_id = parse_uuid("/versionId", raw_version_id);
    match (asset_id, version_id) {
        (Ok(asset_id), Ok(version_id)) => Ok((asset_id, version_id)),
        (asset_id, version_id) => {
            let errors = [asset_id.err(), version_id.err()].into_iter().flatten();
            Err(ApiError::invalid(
                errors.flat_map(|err| err.field_errors().to_vec()).collect(),
            ))
        }
    }
}

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/workspace/assets/{assetId}/versions",
            axum::routing::get(list_file_versions),
        )
        .route(
            "/v1/workspace/assets/{assetId}/versions/{versionId}",
            axum::routing::patch(pin_file_version),
        )
        .route(
            "/v1/workspace/assets/{assetId}/versions/{versionId}/restore",
            axum::routing::post(restore_file_version),
        )
        .route(
            "/v1/workspace/assets/{assetId}/versions/{versionId}/download",
            axum::routing::get(download_file_version),
        )
}

/// One page of versions, newest first.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileVersionListResponse {
    pub data: Vec<FileVersionResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
    /// The pinned versions of the whole file.
    pub pinned_count: i64,
    pub pin_limit: i64,
}

impl From<VersionPage> for FileVersionListResponse {
    fn from(page: VersionPage) -> Self {
        Self {
            data: page.versions.into_iter().map(Into::into).collect(),
            next_cursor: page.next_cursor,
            pinned_count: page.pinned_count,
            pin_limit: PIN_LIMIT,
        }
    }
}

/// Request body for the restore of one version.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RestoreVersionRequest {
    /// The current version the caller saw; the restore is refused when the file has moved on.
    pub expected_current_version_id: String,
}

/// Request body for the pin of one version.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PinVersionRequest {
    /// `true` keeps the version forever.
    pub is_pinned: bool,
}

/// The version as the request left it.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileVersionPinResponse {
    pub version: FileVersionResponse,
    /// The pinned versions of the whole file.
    pub pinned_count: i64,
    pub pin_limit: i64,
}

impl From<PinnedVersion> for FileVersionPinResponse {
    fn from(pinned: PinnedVersion) -> Self {
        Self {
            version: pinned.version.into(),
            pinned_count: pinned.pinned_count,
            pin_limit: PIN_LIMIT,
        }
    }
}

/// Lists the versions of a file.
#[utoipa::path(
    get,
    path = "/v1/workspace/assets/{assetId}/versions",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("limit" = Option<i64>, Query, description = "1 or more, 50 by default, at most 100"),
        ("cursor" = Option<String>, Query, description = "nextCursor of the page before"),
    ),
    responses(
        (status = 200, description = "One page of versions, newest first", body = FileVersionListResponse),
        (status = 400, description = "Invalid asset id, limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit this file", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Not a file, or the file is in Trash", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_file_versions(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    uri: Uri,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let page = state
        .workspace_service()
        .list_file_versions(
            &workspace_caller(&caller),
            asset_id,
            query_value(&uri, "limit").as_deref(),
            query_value(&uri, "cursor").as_deref(),
        )
        .await;
    match page {
        Ok(page) => Json(FileVersionListResponse::from(page)).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Makes an older version's content the current one, as a new version. It adds no bytes.
#[utoipa::path(
    post,
    path = "/v1/workspace/assets/{assetId}/versions/{versionId}/restore",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("versionId" = String, Path, description = "The version to restore"),
    ),
    request_body = RestoreVersionRequest,
    responses(
        (status = 201, description = "A new current version", body = FileVersionResultResponse),
        (status = 400, description = "Invalid id or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit this file", body = ErrorEnvelope),
        (status = 404, description = "Asset or version not found", body = ErrorEnvelope),
        (status = 409, description = "Not a file, the file is in Trash, the version is the current one, or the file has changed", body = ErrorEnvelope),
    )
)]
pub(crate) async fn restore_file_version(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_version_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let (asset_id, version_id) = match parse_version_ids(&raw_asset_id, &raw_version_id) {
        Ok(ids) => ids,
        Err(err) => return err.into_response(),
    };
    let request: RestoreVersionRequest = match read_json_exact(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let expected = match parse_uuid(
        "/expectedCurrentVersionId",
        &request.expected_current_version_id,
    ) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let restored = state
        .workspace_service()
        .restore_file_version(&workspace_caller(&caller), asset_id, version_id, expected)
        .await;
    match restored {
        Ok(RestoredVersion { asset, version }) => {
            let answer = FileVersionResultResponse {
                asset: AssetResponse::from(asset),
                version: FileVersionResponse::from(version),
            };
            (StatusCode::CREATED, Json(answer)).into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Keeps one version forever, or lets the retention rule have it again. The same value again
/// changes nothing.
#[utoipa::path(
    patch,
    path = "/v1/workspace/assets/{assetId}/versions/{versionId}",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("versionId" = String, Path, description = "Version id"),
    ),
    request_body = PinVersionRequest,
    responses(
        (status = 200, description = "The version and the file's pin count", body = FileVersionPinResponse),
        (status = 400, description = "Invalid id or body", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit this file", body = ErrorEnvelope),
        (status = 404, description = "Asset or version not found", body = ErrorEnvelope),
        (status = 409, description = "Not a file, the file is in Trash, or no more versions can be pinned", body = ErrorEnvelope),
    )
)]
pub(crate) async fn pin_file_version(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_version_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let (asset_id, version_id) = match parse_version_ids(&raw_asset_id, &raw_version_id) {
        Ok(ids) => ids,
        Err(err) => return err.into_response(),
    };
    let request: PinVersionRequest = match read_json_exact(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let pinned = state
        .workspace_service()
        .set_file_version_pin(
            &workspace_caller(&caller),
            asset_id,
            version_id,
            request.is_pinned,
        )
        .await;
    match pinned {
        Ok(pinned) => Json(FileVersionPinResponse::from(pinned)).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Downloads one version of a file: a presigned JSON answer, like the file's own download.
#[utoipa::path(
    get,
    path = "/v1/workspace/assets/{assetId}/versions/{versionId}/download",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("versionId" = String, Path, description = "Version id"),
        ("variant" = Option<String>, Query, description = "file (default) or thumbnail"),
        ("disposition" = Option<String>, Query, description = "attachment (default) or inline"),
    ),
    responses(
        (status = 200, description = "Presigned download URL", body = FileDownloadResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 400, description = "Invalid id, variant or disposition", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit this file", body = ErrorEnvelope),
        (status = 404, description = "Asset or version not found, or the version has no thumbnail", body = ErrorEnvelope),
        (status = 409, description = "Not a file, or the file is in Trash", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn download_file_version(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_version_id)): Path<(String, String)>,
    uri: Uri,
) -> Response {
    let Some(blobs) = state.blobs() else {
        return unavailable().into_response();
    };
    let (asset_id, version_id) = match parse_version_ids(&raw_asset_id, &raw_version_id) {
        Ok(ids) => ids,
        Err(err) => return err.into_response(),
    };
    let variant = match parse_variant(query_value(&uri, "variant").as_deref()) {
        Ok(variant) => variant,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let disposition = match parse_disposition(query_value(&uri, "disposition").as_deref()) {
        Ok(disposition) => disposition,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let org_caller = OrgCaller(caller);
    let resolved = state
        .workspace_service()
        .resolve_version_download(
            &workspace_caller(&org_caller.0),
            asset_id,
            version_id,
            variant,
        )
        .await;
    match resolved {
        Ok(resolved) => issue_download(&blobs, &org_caller, resolved, disposition).await,
        Err(err) => ApiError::from(err).into_response(),
    }
}
