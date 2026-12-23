//! The upload of a new version of a Drive file under `/v1/workspace/assets/{assetId}/versions`.
//! Without object storage both routes answer 503 `unavailable`, like the other upload routes.

use achilles_blobs::{NewBlob, check_new_blob};
use achilles_core::error::ApiError;
use achilles_workspace::files::versions::{AddedVersion, FileVersion, VersionAuthor};
use achilles_workspace::storage::retry_after_prune;
use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use super::files::{blob_caller, start_upload, unavailable};
use super::{AssetResponse, parse_uuid, read_json_exact, workspace_caller};
use crate::blobs::handlers::CreateBlobResponse;
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(create_file_version_upload, create_file_version),
    components(schemas(
        VersionUploadRequest,
        CreateVersionRequest,
        FileVersionResponse,
        FileVersionAuthorResponse,
        FileVersionResultResponse,
        CreateBlobResponse,
        AssetResponse,
    ))
)]
pub(super) struct FileVersionsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/workspace/assets/{assetId}/versions/uploads",
            axum::routing::post(create_file_version_upload),
        )
        .route(
            "/v1/workspace/assets/{assetId}/versions",
            axum::routing::post(create_file_version),
        )
}

/// Request body of the upload start of a new version: the `POST /v1/blobs` fields. The file is
/// the one in the path.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct VersionUploadRequest {
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub sha256: String,
}

/// Request body for `POST /v1/workspace/assets/{assetId}/versions`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateVersionRequest {
    pub blob_id: String,
}

/// Who made a version.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileVersionAuthorResponse {
    pub id: String,
    pub display_name: String,
}

impl From<VersionAuthor> for FileVersionAuthorResponse {
    fn from(author: VersionAuthor) -> Self {
        Self {
            id: author.id.to_string(),
            display_name: author.display_name,
        }
    }
}

/// One version of a Drive file.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileVersionResponse {
    pub id: String,
    pub version_number: i32,
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub has_thumbnail: bool,
    pub is_pinned: bool,
    pub is_current: bool,
    /// The number it was restored from.
    #[schema(required = true)]
    pub restored_from_version: Option<i32>,
    /// `null` when the account is gone.
    #[schema(required = true)]
    pub created_by: Option<FileVersionAuthorResponse>,
    pub created_at: String,
    /// `null` for the current version.
    #[schema(required = true)]
    pub superseded_at: Option<String>,
    /// When the age rule may delete it; `null` for the current one, a pinned one and one that
    /// was never superseded.
    #[schema(required = true)]
    pub kept_until: Option<String>,
}

impl From<FileVersion> for FileVersionResponse {
    fn from(version: FileVersion) -> Self {
        Self {
            id: version.id.to_string(),
            version_number: version.version_number,
            filename: version.filename,
            content_type: version.content_type,
            size_bytes: version.size_bytes,
            has_thumbnail: version.has_thumbnail,
            is_pinned: version.is_pinned,
            is_current: version.is_current,
            restored_from_version: version.restored_from_version,
            created_by: version.created_by.map(FileVersionAuthorResponse::from),
            created_at: version.created_at,
            superseded_at: version.superseded_at,
            kept_until: version.kept_until,
        }
    }
}

/// The file as it is now, and the version the request made.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileVersionResultResponse {
    pub asset: AssetResponse,
    pub version: FileVersionResponse,
}

/// Starts the upload of a new version: judges the file first, then creates the pending blob with
/// a quota reservation, answering exactly like `POST /v1/blobs`.
#[utoipa::path(
    post,
    path = "/v1/workspace/assets/{assetId}/versions/uploads",
    params(("assetId" = String, Path, description = "Asset id")),
    request_body = VersionUploadRequest,
    responses(
        (status = 201, description = "Pending blob created with a presigned upload URL", body = CreateBlobResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 400, description = "Invalid asset id, body or field", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit this file", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Not a file, the file is in Trash, or the org quota is full", body = ErrorEnvelope),
        (status = 413, description = "Declared size exceeds the blob limit", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn create_file_version_upload(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(blobs) = state.blobs() else {
        return unavailable().into_response();
    };
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: VersionUploadRequest = match read_json_exact(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let upload = NewBlob {
        filename: request.filename,
        content_type: request.content_type,
        size_bytes: request.size_bytes,
        sha256: request.sha256,
    };
    // A bad field is answered before the file is looked up, for everybody.
    if let Err(err) = check_new_blob(&upload) {
        return ApiError::from(err).into_response();
    }
    let ws_caller = workspace_caller(&caller);
    let service = state.workspace_service();
    if let Err(err) = service.check_version_upload(&ws_caller, asset_id).await {
        return ApiError::from(err).into_response();
    }
    let bc = blob_caller(&OrgCaller(caller));
    start_upload(
        &state,
        &blobs,
        &bc,
        upload,
        "workspace.version_upload.create",
    )
    .await
}

/// Makes a completed upload the next version of the file. The same POST again answers 200 with
/// the version it made.
#[utoipa::path(
    post,
    path = "/v1/workspace/assets/{assetId}/versions",
    params(("assetId" = String, Path, description = "Asset id")),
    request_body = CreateVersionRequest,
    responses(
        (status = 201, description = "A new current version", body = FileVersionResultResponse),
        (status = 200, description = "The version this upload had already made", body = FileVersionResultResponse),
        (status = 400, description = "Invalid asset id, body or blobId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit this file", body = ErrorEnvelope),
        (status = 404, description = "Asset or upload not found", body = ErrorEnvelope),
        (status = 409, description = "Not a file, the file is in Trash, the upload is not complete or already used, or the org quota is full", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn create_file_version(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if state.blobs().is_none() {
        return unavailable().into_response();
    }
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: CreateVersionRequest = match read_json_exact(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let blob_id = match parse_uuid("/blobId", &request.blob_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let ws_caller = workspace_caller(&caller);
    let service = state.workspace_service();
    let added = retry_after_prune(
        state.pool(),
        ws_caller.org_id,
        "workspace.file_version.add",
        || service.add_file_version(&ws_caller, asset_id, blob_id),
    )
    .await;
    match added {
        Ok(AddedVersion {
            asset,
            version,
            created,
        }) => {
            let status = if created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            let answer = FileVersionResultResponse {
                asset: AssetResponse::from(asset),
                version: FileVersionResponse::from(version),
            };
            (status, Json(answer)).into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}
