//! `POST /v1/workspace/uploads/multipart`: starts an upload in parts to My Drive or a Space,
//! allowed exactly where a single upload there is. The routes on the upload itself are
//! `/v1/blobs/multipart/*`.

use achilles_blobs::NewMultipartUpload;
use achilles_core::error::ApiError;
use achilles_workspace::files::upload_target::UploadTargetRef;
use achilles_workspace::storage::retry_after_prune;
use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use super::files::{blob_caller, unavailable};
use super::{parse_uuid, read_json, workspace_caller};
use crate::blobs::multipart::{MultipartUploadResponse, upload_answer};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(start_multipart_upload),
    components(schemas(StartMultipartUploadRequest))
)]
pub(super) struct MultipartUploadsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new().route(
        "/v1/workspace/uploads/multipart",
        axum::routing::post(start_multipart_upload),
    )
}

/// Request body for `POST /v1/workspace/uploads/multipart`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StartMultipartUploadRequest {
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    #[serde(default)]
    pub space_id: Option<String>,
}

/// Starts an upload in parts: judges the target first, then reserves the whole size.
#[utoipa::path(
    post,
    path = "/v1/workspace/uploads/multipart",
    request_body = StartMultipartUploadRequest,
    responses(
        (status = 201, description = "Upload started", body = MultipartUploadResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 400, description = "Invalid body or field validation failed", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not upload there", body = ErrorEnvelope),
        (status = 404, description = "Space not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "The org quota is full", body = ErrorEnvelope),
        (status = 413, description = "Declared size exceeds the limit for uploads in parts", body = ErrorEnvelope),
        (status = 429, description = "The caller has 20 uploads open", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
        (status = 502, description = "Object store error; nothing is kept", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn start_multipart_upload(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(blobs) = state.blobs() else {
        return unavailable().into_response();
    };
    let request: StartMultipartUploadRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let target = match request.space_id.as_deref() {
        None => UploadTargetRef::Drive,
        Some(raw) => match parse_uuid("/spaceId", raw) {
            Ok(id) => UploadTargetRef::Space(id),
            Err(err) => return err.into_response(),
        },
    };
    let ws_caller = workspace_caller(&caller);
    let service = state.workspace_service();
    if let Err(err) = service.check_upload_target(&ws_caller, &target).await {
        return ApiError::from(err).into_response();
    }
    let upload = NewMultipartUpload {
        filename: request.filename,
        content_type: request.content_type,
        size_bytes: request.size_bytes,
    };
    let org_id = caller.org_id;
    let bc = blob_caller(&OrgCaller(caller));
    let started = retry_after_prune(state.pool(), org_id, "workspace.upload.create", || {
        blobs.start_multipart(&bc, upload.clone())
    })
    .await;
    match started {
        Ok(upload) => upload_answer(StatusCode::CREATED, upload),
        Err(err) => ApiError::from(err).into_response(),
    }
}
