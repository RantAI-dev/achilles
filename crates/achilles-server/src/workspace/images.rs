//! Images in a Doc or Slide under `/v1/workspace/assets/{assetId}/images`: registering a blob on
//! the asset, and a presigned inline download for a viewer of it. Without object storage both
//! routes answer 503 `unavailable`, like the other Workspace file routes.

use achilles_blobs::ContentDisposition;
use achilles_core::error::ApiError;
use achilles_workspace::files::images::{ImageSize, RegisteredImage, not_an_image};
use achilles_workspace::storage::retry_after_prune;
use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::downloads::{FileDownloadResponse, issue_download};
use super::files::unavailable;
use super::{parse_uuid, read_json_exact, workspace_caller};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(register_asset_image, download_asset_image),
    components(schemas(RegisterImageRequest, AssetImageResponse, FileDownloadResponse))
)]
pub(super) struct ImagesDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/workspace/assets/{assetId}/images",
            axum::routing::post(register_asset_image),
        )
        .route(
            "/v1/workspace/assets/{assetId}/images/{blobId}/download",
            axum::routing::get(download_asset_image),
        )
}

/// Request body for `POST /v1/workspace/assets/{assetId}/images`. `sourceAssetId` names the
/// document an image is pasted from, needed when another person uploaded it.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RegisterImageRequest {
    pub blob_id: String,
    #[serde(default)]
    pub source_asset_id: Option<String>,
}

/// One image registered on an asset. `contentType` is the type read from the bytes.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetImageResponse {
    pub blob_id: String,
    pub width: i32,
    pub height: i32,
    pub content_type: String,
    pub size_bytes: i64,
}

fn answer(blob_id: Uuid, image: RegisteredImage) -> Response {
    let status = if image.created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    (
        status,
        Json(AssetImageResponse {
            blob_id: blob_id.to_string(),
            width: image.size.width,
            height: image.size.height,
            content_type: image.content_type,
            size_bytes: image.size_bytes,
        }),
    )
        .into_response()
}

/// The blob and the paste source of a request, naming every one that is not a UUID.
fn parse_ids(request: &RegisterImageRequest) -> Result<(Uuid, Option<Uuid>), ApiError> {
    let blob_id = parse_uuid("/blobId", &request.blob_id);
    let source = request
        .source_asset_id
        .as_deref()
        .map(|raw| parse_uuid("/sourceAssetId", raw))
        .transpose();
    match (blob_id, source) {
        (Ok(blob_id), Ok(source)) => Ok((blob_id, source)),
        (blob_id, source) => {
            let errors = [blob_id.err(), source.err()];
            let fields = errors.iter().flatten().flat_map(ApiError::field_errors);
            Err(ApiError::invalid(fields.cloned().collect()))
        }
    }
}

/// Registers a ready blob as an image of a Doc or Slide, so its viewers can download it.
#[utoipa::path(
    post,
    path = "/v1/workspace/assets/{assetId}/images",
    params(("assetId" = String, Path, description = "Asset id")),
    request_body = RegisterImageRequest,
    responses(
        (status = 201, description = "Image registered on the asset", body = AssetImageResponse),
        (status = 200, description = "The asset already had this image", body = AssetImageResponse),
        (status = 400, description = "Invalid body, or the blob is not a JPEG, PNG, WebP or GIF of at most 16384 by 16384 pixels", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit this asset", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable, or a blob the caller may not use", body = ErrorEnvelope),
        (status = 409, description = "The asset is not a live Doc or Slide, the upload is not complete, or the org quota is full", body = ErrorEnvelope),
        (status = 413, description = "The blob exceeds the blob limit", body = ErrorEnvelope),
        (status = 502, description = "Blob storage failed", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
        (status = 504, description = "Blob storage timed out", body = ErrorEnvelope),
    )
)]
pub(crate) async fn register_asset_image(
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
    let request: RegisterImageRequest = match read_json_exact(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let (blob_id, source) = match parse_ids(&request) {
        Ok(ids) => ids,
        Err(err) => return err.into_response(),
    };
    let ws_caller = workspace_caller(&caller);
    let service = state.workspace_service();
    let max_size = blobs.max_size_bytes();
    let prepared = service
        .prepare_image(&ws_caller, asset_id, blob_id, source, max_size)
        .await;
    let size = match prepared {
        Ok(Some(size)) => size,
        // The object is read here, with no transaction open.
        Ok(None) => match blobs.probe_raster(ws_caller.org_id, blob_id).await {
            Ok(Some(image)) => match (i32::try_from(image.width), i32::try_from(image.height)) {
                (Ok(width), Ok(height)) => ImageSize { width, height },
                _ => return ApiError::from(not_an_image()).into_response(),
            },
            Ok(None) => return ApiError::from(not_an_image()).into_response(),
            Err(err) => return ApiError::from(err).into_response(),
        },
        Err(err) => return ApiError::from(err).into_response(),
    };
    let registered = retry_after_prune(
        state.pool(),
        ws_caller.org_id,
        "workspace.image.register",
        || service.register_image(&ws_caller, asset_id, blob_id, source, size, max_size),
    )
    .await;
    match registered {
        Ok(image) => answer(blob_id, image),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Downloads one image of a Doc or Slide for a viewer of the asset: a presigned inline URL.
#[utoipa::path(
    get,
    path = "/v1/workspace/assets/{assetId}/images/{blobId}/download",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("blobId" = String, Path, description = "Blob id of a registered image"),
    ),
    responses(
        (status = 200, description = "Presigned download URL", body = FileDownloadResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 400, description = "Invalid asset or blob id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller's membership is no longer active", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable, or no such image on it", body = ErrorEnvelope),
        (status = 409, description = "The asset is not a Doc or Slide, or is in Trash", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn download_asset_image(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_blob_id)): Path<(String, String)>,
) -> Response {
    let Some(blobs) = state.blobs() else {
        return unavailable().into_response();
    };
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let blob_id = match parse_uuid("/blobId", &raw_blob_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let org_caller = OrgCaller(caller);
    let ws_caller = workspace_caller(&org_caller.0);
    let resolved = match state
        .workspace_service()
        .resolve_image_download(&ws_caller, asset_id, blob_id)
        .await
    {
        Ok(resolved) => resolved,
        Err(err) => return ApiError::from(err).into_response(),
    };
    issue_download(&blobs, &org_caller, resolved, ContentDisposition::Inline).await
}
