//! Drive files under `/v1/workspace/*`: Workspace upload-init with a quota
//! reservation, attach of a ready blob as a file asset, and browser thumbnails. Without
//! object storage every route answers 503 `unavailable` after the caller is authenticated,
//! exactly like the `/v1/blobs` routes.

use achilles_auth::OrgRole;
use achilles_blobs::image_dims;
use achilles_blobs::sniff;
use achilles_blobs::{BlobService, Caller as BlobCaller, NewBlob};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_workspace::WorkspaceError;
use achilles_workspace::files::upload_target::UploadTargetRef;
use achilles_workspace::storage::retry_after_prune;
use axum::Json;
use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use tracing::Instrument;
use uuid::Uuid;

use super::{
    AssetResponse, CurrentVersionResponse, field_error, parse_uuid, query_value, read_json,
    workspace_caller,
};
use crate::blobs::handlers::CreateBlobResponse;
use crate::body_limit::THUMBNAIL_MAX_BYTES;
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(create_workspace_upload, create_workspace_file, set_asset_thumbnail),
    components(schemas(
        WorkspaceUploadRequest,
        AttachFileRequest,
        ThumbnailBody,
        CurrentVersionResponse,
        CreateBlobResponse,
        crate::blobs::handlers::BlobResource,
        crate::blobs::handlers::UploadTarget,
        crate::blobs::handlers::UploadHeader,
        AssetResponse,
    ))
)]
pub(super) struct FilesDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/workspace/uploads",
            axum::routing::post(create_workspace_upload),
        )
        .route(
            "/v1/workspace/files",
            axum::routing::post(create_workspace_file),
        )
        .route(
            "/v1/workspace/assets/{assetId}/thumbnail",
            axum::routing::put(set_asset_thumbnail),
        )
}

/// The 503 the blob routes give without S3, with its retry hint.
pub(super) fn unavailable() -> ApiError {
    ApiError::new(ErrorCode::Unavailable)
        .with_retry_after(60)
        .with_cause("S3 object storage is not configured")
}

/// The blob-service caller behind an org caller: the same session, in blob terms.
pub(super) fn blob_caller(caller: &OrgCaller) -> BlobCaller {
    BlobCaller {
        org_id: caller.0.org_id,
        user_id: caller.0.user_id,
        is_guest: caller.0.role == OrgRole::Guest,
        request_id: caller.0.request_id.clone(),
    }
}

/// Request body for `POST /v1/workspace/uploads`: the `POST /v1/blobs` fields plus a Space
/// or a Doc/Slide target. `spaceId` and `assetId` together are refused.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WorkspaceUploadRequest {
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub sha256: String,
    #[serde(default)]
    pub space_id: Option<String>,
    #[serde(default)]
    pub asset_id: Option<String>,
}

/// Request body for `POST /v1/workspace/files`: attach one ready blob as a Drive file.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AttachFileRequest {
    pub blob_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub space_id: Option<String>,
}

/// Starts a Workspace upload: judges the target first, then creates the pending blob with a
/// quota reservation, answering exactly like `POST /v1/blobs`.
#[utoipa::path(
    post,
    path = "/v1/workspace/uploads",
    request_body = WorkspaceUploadRequest,
    responses(
        (status = 201, description = "Pending blob created with a presigned upload URL", body = CreateBlobResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 400, description = "Invalid body or field validation failed", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not upload there", body = ErrorEnvelope),
        (status = 404, description = "Space or asset not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Asset kind cannot receive uploads, or the org quota is full", body = ErrorEnvelope),
        (status = 413, description = "Declared size exceeds the blob limit", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn create_workspace_upload(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(blobs) = state.blobs() else {
        return unavailable().into_response();
    };
    let request: WorkspaceUploadRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    if request.space_id.is_some() && request.asset_id.is_some() {
        return ApiError::from(field_error(
            "/assetId",
            "spaceId and assetId cannot be used together.",
        ))
        .into_response();
    }
    let space_id = match request.space_id.as_deref() {
        None => None,
        Some(raw) => match parse_uuid("/spaceId", raw) {
            Ok(id) => Some(id),
            Err(err) => return err.into_response(),
        },
    };
    let asset_id = match request.asset_id.as_deref() {
        None => None,
        Some(raw) => match parse_uuid("/assetId", raw) {
            Ok(id) => Some(id),
            Err(err) => return err.into_response(),
        },
    };
    let target = match (space_id, asset_id) {
        (Some(space_id), None) => UploadTargetRef::Space(space_id),
        (None, Some(asset_id)) => UploadTargetRef::Asset(asset_id),
        _ => UploadTargetRef::Drive,
    };
    let ws_caller = workspace_caller(&caller);
    let org_caller = OrgCaller(caller);
    let service = state.workspace_service();
    if let Err(err) = service.check_upload_target(&ws_caller, &target).await {
        return ApiError::from(err).into_response();
    }
    let upload = NewBlob {
        filename: request.filename,
        content_type: request.content_type,
        size_bytes: request.size_bytes,
        sha256: request.sha256,
    };
    let bc = blob_caller(&org_caller);
    start_upload(&state, &blobs, &bc, upload, "workspace.upload.create").await
}

/// Creates the pending blob with its quota reservation and answers like `POST /v1/blobs`. The
/// caller has judged the target.
pub(super) async fn start_upload(
    state: &OrgState,
    blobs: &BlobService,
    caller: &BlobCaller,
    upload: NewBlob,
    operation: &'static str,
) -> Response {
    let created = retry_after_prune(state.pool(), caller.org_id, operation, || {
        blobs.create_with_quota(caller, upload.clone())
    })
    .await;
    match created {
        Ok(created) => (
            StatusCode::CREATED,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(CreateBlobResponse::from(created)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Attaches one ready blob as version 1 of a new Drive file asset.
#[utoipa::path(
    post,
    path = "/v1/workspace/files",
    request_body = AttachFileRequest,
    responses(
        (status = 201, description = "File asset created", body = AssetResponse),
        (status = 400, description = "Invalid blobId, title or spaceId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not create in that Space", body = ErrorEnvelope),
        (status = 404, description = "Blob or Space not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Blob is pending or already attached, or the org quota is full", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn create_workspace_file(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(_blobs) = state.blobs() else {
        return unavailable().into_response();
    };
    let request: AttachFileRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let blob_id = match parse_uuid("/blobId", &request.blob_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let space_id = match request.space_id.as_deref() {
        None => None,
        Some(raw) => match parse_uuid("/spaceId", raw) {
            Ok(id) => Some(id),
            Err(err) => return err.into_response(),
        },
    };
    let ws_caller = workspace_caller(&caller);
    let service = state.workspace_service();
    let title = request.title;
    let attached = retry_after_prune(
        state.pool(),
        ws_caller.org_id,
        "workspace.file.attach",
        || service.attach_file(&ws_caller, blob_id, title.clone(), space_id),
    )
    .await;
    match attached {
        Ok(asset) => (StatusCode::CREATED, Json(AssetResponse::from(asset))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Judges thumbnail bytes against the declared type: the sniffed type must be WebP or JPEG
/// and equal the declaration, and the header dimensions must fit the thumbnail cap. Every
/// refusal is one field error on `/body`.
fn validate_thumbnail(bytes: &[u8], declared: &str) -> Result<(), WorkspaceError> {
    let detected = sniff::detect_file(bytes);
    let matches =
        matches!(detected, Some("image/webp" | "image/jpeg")) && detected == Some(declared);
    if !matches || !image_dims::within_cap(bytes, image_dims::THUMBNAIL_MAX_PX) {
        return Err(WorkspaceError::field(
            "/body",
            "invalid",
            "Thumbnail must be a WebP or JPEG image no larger than 400 by 400 pixels.",
        ));
    }
    Ok(())
}

/// The raw thumbnail image bytes of `PUT /v1/workspace/assets/{assetId}/thumbnail`, sent
/// as `image/webp` or `image/jpeg`. Declared for the OpenAPI document only; the handler
/// reads the bytes itself under its own size cap.
#[derive(utoipa::ToSchema)]
#[schema(value_type = String, format = Binary)]
#[allow(dead_code, reason = "declared for the OpenAPI document only")]
pub(crate) struct ThumbnailBody(Vec<u8>);

/// Sets a browser thumbnail on a Drive file: permission and version are judged before the body is read,
/// the body is capped while it is read, and the checked bytes are stored as a ready blob
/// reserved against the org quota before the commit transaction lands them on the version.
#[utoipa::path(
    put,
    path = "/v1/workspace/assets/{assetId}/thumbnail",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("versionId" = Option<String>, Query, description = "The version the thumbnail was drawn from. It must be the current one; without it the file must be at version 1."),
    ),
    request_body(content(
        (ThumbnailBody = "image/webp"),
        (ThumbnailBody = "image/jpeg"),
    )),
    responses(
        (status = 200, description = "Thumbnail set", body = AssetResponse),
        (status = 400, description = "Invalid asset id, versionId, content type or thumbnail bytes", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not edit this asset", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "Asset is not a live image file, the thumbnail is not of its current version, or the org quota is full", body = ErrorEnvelope),
        (status = 413, description = "Thumbnail body exceeds 262144 bytes", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured, or too many thumbnail uploads are running", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn set_asset_thumbnail(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    uri: Uri,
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
    let drawn_from = query_value(&uri, "versionId")
        .map(|raw| parse_uuid("/versionId", &raw))
        .transpose();
    let drawn_from = match drawn_from {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let ws_caller = workspace_caller(&caller);
    let org_caller = OrgCaller(caller);
    let service = state.workspace_service();
    // Permission, the live image-file checks and the version come before the body is read.
    let prep = match service
        .prepare_thumbnail_at(&ws_caller, asset_id, drawn_from)
        .await
    {
        Ok(prep) => prep,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let declared = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
        })
        .unwrap_or_default();
    // The cap is enforced by the read itself, not by a length check after it.
    let bytes: Bytes = match axum::body::to_bytes(body, THUMBNAIL_MAX_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return ApiError::new(ErrorCode::PayloadTooLarge).into_response();
        }
    };
    if let Err(err) = validate_thumbnail(&bytes, &declared) {
        return ApiError::from(err).into_response();
    }
    let filename = if declared == "image/webp" {
        "thumbnail.webp"
    } else {
        "thumbnail.jpg"
    };
    let thumbnail_id = Uuid::now_v7();
    let bc = blob_caller(&org_caller);
    let pool = state.pool().clone();
    let org_id = ws_caller.org_id;
    let version_id = prep.version_id;
    // The store and the commit run in one spawned task, under the request span: a client
    // that disconnects drops this handler, and without the spawn the object written to S3
    // between the store and the commit would stay for ever with no row and no reservation.
    // Awaiting the handle keeps the answer tied to the work; dropping the handler instead
    // detaches the task, which still commits or compensates.
    // Graceful shutdown waits for every task counted here.
    let Some(running) = state.thumbnail_tasks().start(org_id) else {
        return ApiError::new(ErrorCode::Unavailable)
            .with_retry_after(5)
            .with_cause("too many thumbnail uploads are running")
            .into_response();
    };
    let span = tracing::Span::current();
    let task = tokio::spawn(
        async move {
            let _running = running;
            let stored = retry_after_prune(&pool, org_id, "workspace.thumbnail.upload", || {
                blobs.create_ready_with_quota(&bc, thumbnail_id, filename, &declared, bytes.clone())
            })
            .await;
            match stored {
                Err(err) => Err(ApiError::from(err)),
                Ok(_) => service
                    .commit_thumbnail(&ws_caller, asset_id, version_id, thumbnail_id)
                    .await
                    .map_err(ApiError::from),
            }
        }
        .instrument(span),
    );
    match task.await {
        Ok(Ok(asset)) => (StatusCode::OK, Json(AssetResponse::from(asset))).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(err) => {
            tracing::error!(error = %err, "thumbnail upload task failed");
            ApiError::new(ErrorCode::Internal)
                .with_cause("the thumbnail upload task failed")
                .into_response()
        }
    }
}
