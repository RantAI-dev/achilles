//! HTTP handlers for work item images (`/v1/work-items/{itemId}/images*`) and pre-create blob
//! probing for `NewWorkItem.imageBlobIds`.
use super::super::{OrgCaller, OrgState};
use crate::middleware::ErrorEnvelope;
use crate::workspace::FileDownloadResponse;
use achilles_auth::OrgRole;
use achilles_blobs::{BlobError, Caller as BlobCaller, ContentDisposition, DownloadOptions};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_tasks::{
    Caller, Result, denied, invalid,
    items::images::{
        self, ImageSize, RegisterWorkItemImage, WorkItemImage, not_an_image, prepare_create_blob,
    },
    parse_id,
};
use achilles_workspace::storage::{IsStorageLimit, retry_after_prune};
use axum::{
    Json,
    body::Body,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use uuid::Uuid;

pub(super) struct StorageLimitErr(pub(super) ApiError);

impl IsStorageLimit for StorageLimitErr {
    fn is_storage_limit(&self) -> bool {
        self.0.code() == ErrorCode::WorkspaceStorageLimitReached
    }
}

pub(super) fn unavailable() -> ApiError {
    ApiError::new(ErrorCode::Unavailable)
        .with_retry_after(60)
        .with_cause("S3 object storage is not configured")
}

fn blob_caller(caller: &Caller) -> BlobCaller {
    BlobCaller {
        org_id: caller.org_id,
        user_id: caller.user_id,
        is_guest: caller.role == OrgRole::Guest,
        request_id: caller.request_id.clone(),
    }
}

/// Pre-judges and probes `imageBlobIds` for `POST /v1/work-items` with no transaction open.
/// Any blob refusal maps to `400 invalid_request` on `/imageBlobIds`.
pub(super) async fn probe_create_images(
    state: &OrgState,
    caller: &Caller,
    raw_ids: &[String],
) -> Result<(Vec<(Uuid, ImageSize)>, u64)> {
    if raw_ids.is_empty() {
        return Ok((Vec::new(), u64::MAX));
    }
    if raw_ids.len() > 20 {
        return Err(invalid("/imageBlobIds"));
    }
    let mut deduped = Vec::with_capacity(raw_ids.len());
    for raw in raw_ids {
        let id = parse_id(raw, "/imageBlobIds")?;
        if !deduped.contains(&id) {
            deduped.push(id);
        }
    }
    if caller.is_guest() {
        return Err(denied());
    }
    let Some(blobs) = state.blobs() else {
        return Err(unavailable());
    };
    let max_size = blobs.max_size_bytes();
    let mut probed = Vec::with_capacity(deduped.len());
    for blob_id in deduped {
        prepare_create_blob(state.pool(), caller, blob_id, max_size).await?;
        let raster = match blobs.probe_raster(caller.org_id, blob_id).await {
            Ok(Some(raster)) => raster,
            Ok(None) => return Err(invalid("/imageBlobIds")),
            Err(
                BlobError::NotFound
                | BlobError::Denied
                | BlobError::Conflict
                | BlobError::Invalid(_)
                | BlobError::TooLarge,
            ) => return Err(invalid("/imageBlobIds")),
            Err(err) => return Err(ApiError::from(err)),
        };
        let (Ok(width), Ok(height)) = (i32::try_from(raster.width), i32::try_from(raster.height))
        else {
            return Err(invalid("/imageBlobIds"));
        };
        probed.push((blob_id, ImageSize { width, height }));
    }
    Ok((probed, max_size))
}

/// Registers a ready raster blob uploaded by the caller as an image of a work item.
#[utoipa::path(
    post,
    path = "/v1/work-items/{itemId}/images",
    params(("itemId" = String, Path, description = "Work item id")),
    request_body = RegisterWorkItemImage,
    responses(
        (status = 201, description = "Image registered on the work item", body = WorkItemImage),
        (status = 200, description = "The work item already had this image", body = WorkItemImage),
        (status = 400, description = "Invalid body, or the blob is not a JPEG, PNG, WebP or GIF of at most 16384 by 16384 pixels", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot edit this work item", body = ErrorEnvelope),
        (status = 404, description = "Work item not found or not readable, or blob not uploaded by caller", body = ErrorEnvelope),
        (status = 409, description = "Item archived, image cap reached, upload not ready, or org quota full", body = ErrorEnvelope),
        (status = 413, description = "Blob exceeds maximum size", body = ErrorEnvelope),
        (status = 502, description = "Blob storage failed", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
        (status = 504, description = "Blob storage timed out", body = ErrorEnvelope),
    )
)]
pub(super) async fn register_work_item_image(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_item_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(blobs) = state.blobs() else {
        return unavailable().into_response();
    };
    let item_id = match parse_id(&raw_item_id, "itemId") {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: RegisterWorkItemImage =
        match crate::workspace::read_json_exact(&headers, body).await {
            Ok(req) => req,
            Err(err) => return err.into_response(),
        };
    let blob_id = match parse_id(&request.blob_id, "/blobId") {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };

    let max_size = blobs.max_size_bytes();
    let prepared = images::prepare_image(state.pool(), &caller, item_id, blob_id, max_size).await;
    let size = match prepared {
        Ok(Some(size)) => size,
        // Read the object header with no database transaction open.
        Ok(None) => match blobs.probe_raster(caller.org_id, blob_id).await {
            Ok(Some(img)) => match (i32::try_from(img.width), i32::try_from(img.height)) {
                (Ok(width), Ok(height)) => ImageSize { width, height },
                _ => return not_an_image("/blobId").into_response(),
            },
            Ok(None) => return not_an_image("/blobId").into_response(),
            Err(err) => return ApiError::from(err).into_response(),
        },
        Err(err) => return err.into_response(),
    };

    let hooks = state.workspace_hooks();
    let quota_limit = hooks.storage_quota_bytes().unwrap_or(u64::MAX);
    let contributors = hooks.quota_contributors();

    let registered = retry_after_prune(
        state.pool(),
        caller.org_id,
        "work.image.register",
        || async {
            images::register_image(
                state.pool(),
                &caller,
                item_id,
                blob_id,
                size,
                max_size,
                quota_limit,
                contributors,
            )
            .await
            .map_err(StorageLimitErr)
        },
    )
    .await;

    match registered {
        Ok(res) => {
            let status = if res.created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (status, Json(res.image)).into_response()
        }
        Err(StorageLimitErr(err)) => err.into_response(),
    }
}

/// Issues a presigned inline download URL for an image registered on a readable work item.
#[utoipa::path(
    get,
    path = "/v1/work-items/{itemId}/images/{blobId}/download",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("blobId" = String, Path, description = "Registered image blob id"),
    ),
    responses(
        (status = 200, description = "Presigned download URL", body = FileDownloadResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 400, description = "Invalid item or blob id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller membership is no longer active", body = ErrorEnvelope),
        (status = 404, description = "Work item not found or not readable, or image not registered on it", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(super) async fn download_work_item_image(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_item_id, raw_blob_id)): Path<(String, String)>,
) -> Response {
    let Some(blobs) = state.blobs() else {
        return unavailable().into_response();
    };
    let item_id = match parse_id(&raw_item_id, "itemId") {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let blob_id = match parse_id(&raw_blob_id, "blobId") {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };

    if let Err(err) = images::resolve_image_download(state.pool(), &caller, item_id, blob_id).await
    {
        return err.into_response();
    }

    let bc = blob_caller(&caller);
    let issued = blobs
        .download_with_options(
            &bc,
            caller.org_id,
            blob_id,
            DownloadOptions {
                disposition: ContentDisposition::Inline,
                use_detected_type: true,
                share_link_id: None,
                asset_id: None,
                filename: None,
            },
        )
        .await;

    match issued {
        Ok(downloaded) => (
            StatusCode::OK,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(FileDownloadResponse::from(downloaded)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
