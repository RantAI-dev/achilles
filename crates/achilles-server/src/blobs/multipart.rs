//! The `/v1/blobs/multipart/{id}...` handlers and the wire types of an upload in parts.

use achilles_blobs::{CompletedPart, MultipartState, MultipartUpload, PartUrls};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use axum::Json;
use axum::body::Body;
use axum::extract::Extension;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use crate::auth::Session;
use crate::blobs::extract::{BlobId, ReadyBlobService};
use crate::blobs::handlers::caller_from;
use crate::body_limit::{MAX_BODY_BYTES, MULTIPART_COMPLETE_MAX_BYTES};
use crate::middleware::ErrorEnvelope;
use crate::workspace::read_json_exact_within;

/// Request body for `POST /v1/blobs/multipart/{id}/parts`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PartUrlsRequest {
    /// 1 to 100 different part numbers of this upload.
    pub part_numbers: Vec<u32>,
}

/// One part named to finish an upload, with the ETag storage answered its `PUT` with.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[schema(as = CompletedPart)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CompletedPartRequest {
    pub part_number: u32,
    pub etag: String,
}

/// Request body for `POST /v1/blobs/multipart/{id}/complete`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CompleteMultipartRequest {
    /// Every part of the upload, in order.
    pub parts: Vec<CompletedPartRequest>,
}

/// Where an upload in parts stands.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum MultipartUploadState {
    Open,
    Completing,
    Verifying,
    Ready,
    Failed,
    Aborted,
}

impl From<MultipartState> for MultipartUploadState {
    fn from(state: MultipartState) -> Self {
        match state {
            MultipartState::Open => Self::Open,
            MultipartState::Completing => Self::Completing,
            MultipartState::Verifying => Self::Verifying,
            MultipartState::Ready => Self::Ready,
            MultipartState::Failed => Self::Failed,
            MultipartState::Aborted => Self::Aborted,
        }
    }
}

/// One part storage holds.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadedPart {
    pub part_number: u32,
    pub size_bytes: u64,
    pub etag: String,
}

/// An upload in parts as the person who started it sees it.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[schema(as = MultipartUpload)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MultipartUploadResource {
    pub blob_id: String,
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub state: MultipartUploadState,
    pub part_size_bytes: i64,
    pub part_count: u32,
    /// What storage has, only while `open`; empty otherwise.
    pub uploaded_parts: Vec<UploadedPart>,
    pub created_at: String,
    pub expires_at: String,
}

impl From<MultipartUpload> for MultipartUploadResource {
    fn from(upload: MultipartUpload) -> Self {
        Self {
            blob_id: upload.blob_id.to_string(),
            filename: upload.filename,
            content_type: upload.content_type,
            size_bytes: upload.size_bytes,
            state: upload.state.into(),
            part_size_bytes: upload.part_size_bytes,
            part_count: upload.part_count,
            uploaded_parts: upload
                .uploaded_parts
                .into_iter()
                .map(|part| UploadedPart {
                    part_number: part.part_number,
                    size_bytes: part.size_bytes,
                    etag: part.etag,
                })
                .collect(),
            created_at: upload.created_at,
            expires_at: upload.expires_at,
        }
    }
}

/// The answer that carries one upload.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MultipartUploadResponse {
    pub upload: MultipartUploadResource,
}

/// Where to `PUT` one part, and the exact number of bytes it takes.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PartUrl {
    pub part_number: u32,
    pub url: String,
    pub size_bytes: u64,
}

/// Response body for `POST /v1/blobs/multipart/{id}/parts`, in the asked order.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PartUrlsResponse {
    pub parts: Vec<PartUrl>,
    /// When every URL stops working.
    pub expires_at: String,
}

impl From<PartUrls> for PartUrlsResponse {
    fn from(urls: PartUrls) -> Self {
        Self {
            parts: urls
                .parts
                .into_iter()
                .map(|part| PartUrl {
                    part_number: part.part_number,
                    url: part.url,
                    size_bytes: part.size_bytes,
                })
                .collect(),
            expires_at: urls.expires_at,
        }
    }
}

fn no_store<T: Serialize>(status: StatusCode, body: T) -> Response {
    (
        status,
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(body),
    )
        .into_response()
}

/// An upload with its status code, never cached.
pub(crate) fn upload_answer(status: StatusCode, upload: MultipartUpload) -> Response {
    let body = MultipartUploadResponse {
        upload: upload.into(),
    };
    no_store(status, body)
}

/// `/v1/blobs/multipart` names no upload, and must not be read as a blob id.
pub(crate) async fn no_such_upload() -> ApiError {
    ApiError::new(ErrorCode::NotFound)
}

/// URLs to `PUT` parts of an open upload to.
#[utoipa::path(
    post,
    path = "/v1/blobs/multipart/{id}/parts",
    operation_id = "multipart_part_urls",
    params(("id" = String, Path, description = "Blob ID (UUID)")),
    request_body = PartUrlsRequest,
    responses(
        (status = 200, description = "One URL per asked part", body = PartUrlsResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 400, description = "Invalid id, body or part numbers", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin is not allowed", body = ErrorEnvelope),
        (status = 404, description = "Not the caller's upload", body = ErrorEnvelope),
        (status = 409, description = "The upload is not open or has expired", body = ErrorEnvelope),
        (status = 413, description = "Request body exceeds 16384 bytes", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn part_urls(
    session: Session,
    ReadyBlobService(service): ReadyBlobService,
    BlobId(id): BlobId,
    request_id: Option<Extension<RequestId>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let request: PartUrlsRequest =
        match read_json_exact_within(&headers, body, MAX_BODY_BYTES).await {
            Ok(request) => request,
            Err(err) => return err.into_response(),
        };
    let caller = caller_from(&session.ctx, request_id.map(|Extension(id)| id));
    match service
        .multipart_part_urls(&caller, id, &request.part_numbers)
        .await
    {
        Ok(urls) => no_store(StatusCode::OK, PartUrlsResponse::from(urls)),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Accepts the parts of an open upload; the file is checked in the background.
#[utoipa::path(
    post,
    path = "/v1/blobs/multipart/{id}/complete",
    operation_id = "complete_multipart_upload",
    params(("id" = String, Path, description = "Blob ID (UUID)")),
    request_body = CompleteMultipartRequest,
    responses(
        (status = 200, description = "The file is already ready", body = MultipartUploadResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 202, description = "The file is being joined or checked", body = MultipartUploadResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 400, description = "Invalid id, body, part numbers or ETag", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin is not allowed", body = ErrorEnvelope),
        (status = 404, description = "Not the caller's upload", body = ErrorEnvelope),
        (status = 409, description = "A part is missing or differs in storage, or the upload has expired, failed or been aborted", body = ErrorEnvelope),
        (status = 413, description = "Request body exceeds 131072 bytes", body = ErrorEnvelope),
        (status = 502, description = "Object store error", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
        (status = 504, description = "Object store timed out", body = ErrorEnvelope),
    )
)]
pub(crate) async fn complete(
    session: Session,
    ReadyBlobService(service): ReadyBlobService,
    BlobId(id): BlobId,
    request_id: Option<Extension<RequestId>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let request: CompleteMultipartRequest =
        match read_json_exact_within(&headers, body, MULTIPART_COMPLETE_MAX_BYTES).await {
            Ok(request) => request,
            Err(err) => return err.into_response(),
        };
    let parts: Vec<CompletedPart> = request
        .parts
        .into_iter()
        .map(|part| CompletedPart {
            part_number: part.part_number,
            etag: part.etag,
        })
        .collect();
    let caller = caller_from(&session.ctx, request_id.map(|Extension(id)| id));
    match service.complete_multipart(&caller, id, &parts).await {
        Ok(upload) => {
            let status = if upload.state == MultipartState::Ready {
                StatusCode::OK
            } else {
                StatusCode::ACCEPTED
            };
            upload_answer(status, upload)
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// One upload, with the parts storage has while it is open.
#[utoipa::path(
    get,
    path = "/v1/blobs/multipart/{id}",
    operation_id = "get_multipart_upload",
    params(("id" = String, Path, description = "Blob ID (UUID)")),
    responses(
        (status = 200, description = "The upload", body = MultipartUploadResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 400, description = "Path id is not a valid UUID", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Not the caller's upload", body = ErrorEnvelope),
        (status = 502, description = "Object store error", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
        (status = 504, description = "Object store timed out", body = ErrorEnvelope),
    )
)]
pub(crate) async fn status(
    session: Session,
    ReadyBlobService(service): ReadyBlobService,
    BlobId(id): BlobId,
    request_id: Option<Extension<RequestId>>,
) -> Response {
    let caller = caller_from(&session.ctx, request_id.map(|Extension(id)| id));
    match service.multipart_status(&caller, id).await {
        Ok(upload) => upload_answer(StatusCode::OK, upload),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Ends an open upload; its reservation is released at once.
#[utoipa::path(
    delete,
    path = "/v1/blobs/multipart/{id}",
    operation_id = "abort_multipart_upload",
    params(("id" = String, Path, description = "Blob ID (UUID)")),
    responses(
        (status = 204, description = "Aborted, now or before"),
        (status = 400, description = "Path id is not a valid UUID", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin is not allowed", body = ErrorEnvelope),
        (status = 404, description = "Not the caller's upload", body = ErrorEnvelope),
        (status = 409, description = "The upload is being checked or has ended", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn abort(
    session: Session,
    ReadyBlobService(service): ReadyBlobService,
    BlobId(id): BlobId,
    request_id: Option<Extension<RequestId>>,
) -> Response {
    let caller = caller_from(&session.ctx, request_id.map(|Extension(id)| id));
    match service.abort_multipart(&caller, id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
