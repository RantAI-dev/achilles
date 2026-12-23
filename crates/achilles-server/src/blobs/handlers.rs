//! The `/v1/blobs/*` handlers and their request/response wire types.

use achilles_auth::{OrgRole, SessionContext};
use achilles_blobs::{Blob, BlobDownload, Caller, CreatedBlob, NewBlob};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use axum::Json;
use axum::extract::{Extension, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use tracing::Instrument;

use super::BlobState;
use crate::auth::Session;
use crate::blobs::extract::{BlobId, ReadyBlobService};
use crate::middleware::ErrorEnvelope;

/// Request body for `POST /v1/blobs`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateBlobRequest {
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub sha256: String,
}

/// Lifecycle status of a blob record on the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum BlobStatus {
    Pending,
    Ready,
}

impl From<achilles_blobs::BlobStatus> for BlobStatus {
    fn from(status: achilles_blobs::BlobStatus) -> Self {
        match status {
            achilles_blobs::BlobStatus::Ready => Self::Ready,
            // The service refuses an unready multipart blob before it gets here, so the wire
            // enum needs no value for the other two.
            achilles_blobs::BlobStatus::Pending
            | achilles_blobs::BlobStatus::Verifying
            | achilles_blobs::BlobStatus::Failed => Self::Pending,
        }
    }
}

/// Wire representation of a blob record.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BlobResource {
    pub id: String,
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub sha256: String,
    pub status: BlobStatus,
    pub created_at: String,
    pub uploaded_at: Option<String>,
    pub expires_at: String,
}

impl From<Blob> for BlobResource {
    fn from(blob: Blob) -> Self {
        Self {
            id: blob.id.to_string(),
            filename: blob.filename,
            content_type: blob.content_type,
            size_bytes: blob.size_bytes,
            sha256: blob.sha256,
            status: BlobStatus::from(blob.status),
            created_at: blob.created_at,
            uploaded_at: blob.uploaded_at,
            expires_at: blob.expires_at,
        }
    }
}

/// Header name/value pair the client must include on the presigned upload PUT.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadHeader {
    pub name: String,
    pub value: String,
}

/// Presigned PUT upload target returned by `POST /v1/blobs`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadTarget {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<UploadHeader>,
    pub expires_at: String,
}

/// Response body for `POST /v1/blobs`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateBlobResponse {
    pub blob: BlobResource,
    pub upload: UploadTarget,
}

impl From<CreatedBlob> for CreateBlobResponse {
    fn from(created: CreatedBlob) -> Self {
        Self {
            blob: BlobResource::from(created.blob),
            upload: UploadTarget {
                method: "PUT",
                url: created.upload.url,
                headers: created
                    .upload
                    .headers
                    .into_iter()
                    .map(|(name, value)| UploadHeader { name, value })
                    .collect(),
                expires_at: created.upload.expires_at,
            },
        }
    }
}

/// Response body for `GET /v1/blobs/{id}` and `POST /v1/blobs/{id}/complete`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BlobResponse {
    pub blob: BlobResource,
}

/// Presigned GET download target returned by `GET /v1/blobs/{id}/download`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadTarget {
    pub method: &'static str,
    pub url: String,
    pub expires_at: String,
}

/// Response body for `GET /v1/blobs/{id}/download`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadBlobResponse {
    pub blob: BlobResource,
    pub download: DownloadTarget,
}

impl From<BlobDownload> for DownloadBlobResponse {
    fn from(dl: BlobDownload) -> Self {
        Self {
            blob: BlobResource::from(dl.blob),
            download: DownloadTarget {
                method: "GET",
                url: dl.download.url,
                expires_at: dl.download.expires_at,
            },
        }
    }
}

/// Maps the authenticated session and request correlation id into a [`Caller`].
pub(crate) fn caller_from(ctx: &SessionContext, request_id: Option<RequestId>) -> Caller {
    Caller {
        org_id: ctx.org_id,
        user_id: ctx.user_id,
        is_guest: ctx.org_role == OrgRole::Guest,
        request_id,
    }
}

/// Creates a pending blob record and issues a presigned PUT URL to the staging key.
#[utoipa::path(
    post,
    path = "/v1/blobs",
    request_body = CreateBlobRequest,
    responses(
        (
            status = 201,
            description = "Pending blob created with a presigned upload URL",
            body = CreateBlobResponse,
            headers(("Cache-Control" = String, description = "no-store"))
        ),
        (status = 400, description = "Invalid body or field validation failed", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin is not allowed", body = ErrorEnvelope),
        (status = 413, description = "Blob size or request body exceeds the limit", body = ErrorEnvelope),
        (
            status = 503,
            description = "Blob storage is not configured",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn create_blob(
    session: Session,
    ReadyBlobService(service): ReadyBlobService,
    request_id: Option<Extension<RequestId>>,
    Json(body): Json<CreateBlobRequest>,
) -> Response {
    let caller = caller_from(&session.ctx, request_id.map(|Extension(id)| id));
    let input = NewBlob {
        filename: body.filename,
        content_type: body.content_type,
        size_bytes: body.size_bytes,
        sha256: body.sha256,
    };
    match service.create(&caller, input).await {
        Ok(created) => (
            StatusCode::CREATED,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(CreateBlobResponse::from(created)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Reads metadata for a blob belonging to the caller's organization.
#[utoipa::path(
    get,
    path = "/v1/blobs/{id}",
    params(("id" = String, Path, description = "Blob ID (UUID)")),
    responses(
        (status = 200, description = "Blob metadata", body = BlobResponse),
        (status = 400, description = "Path id is not a valid UUID", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller lacks viewer permission", body = ErrorEnvelope),
        (status = 404, description = "Blob not found", body = ErrorEnvelope),
        (
            status = 503,
            description = "Blob storage is not configured",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn get_blob(
    session: Session,
    ReadyBlobService(service): ReadyBlobService,
    BlobId(id): BlobId,
    request_id: Option<Extension<RequestId>>,
) -> Response {
    let caller = caller_from(&session.ctx, request_id.map(|Extension(id)| id));
    match service.get(&caller, id).await {
        Ok(blob) => (
            StatusCode::OK,
            Json(BlobResponse {
                blob: BlobResource::from(blob),
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Cancels a blob upload. A pending blob loses its row, grants, and staged object. A ready
/// blob nothing references keeps its row: its reservation is released and `blob.reclaim` is
/// scheduled to delete it one hour later, so a repeat cancel is the same success.
#[utoipa::path(
    delete,
    path = "/v1/blobs/{id}",
    params(("id" = String, Path, description = "Blob ID (UUID)")),
    responses(
        (status = 204, description = "Blob upload cancelled"),
        (status = 400, description = "Path id is not a valid UUID", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller lacks owner permission or origin is disallowed", body = ErrorEnvelope),
        (status = 404, description = "Blob not found", body = ErrorEnvelope),
        (status = 409, description = "Ready blob is still in use", body = ErrorEnvelope),
        (
            status = 503,
            description = "Blob storage is not configured",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn cancel_blob(
    session: Session,
    ReadyBlobService(service): ReadyBlobService,
    BlobId(id): BlobId,
    request_id: Option<Extension<RequestId>>,
) -> Response {
    let caller = caller_from(&session.ctx, request_id.map(|Extension(id)| id));
    match service.cancel(&caller, id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Verifies a staged upload in S3, copies it to an immutable key, and marks the blob ready.
#[utoipa::path(
    post,
    path = "/v1/blobs/{id}/complete",
    params(("id" = String, Path, description = "Blob ID (UUID)")),
    responses(
        (status = 200, description = "Blob verified and ready", body = BlobResponse),
        (status = 400, description = "Path id is not a valid UUID", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller lacks owner permission or origin is disallowed", body = ErrorEnvelope),
        (status = 404, description = "Blob not found", body = ErrorEnvelope),
        (status = 409, description = "Upload missing, expired, or failed verification", body = ErrorEnvelope),
        (status = 502, description = "Object store error", body = ErrorEnvelope),
        (
            status = 503,
            description = "Blob storage is not configured, or too many completions are running",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
        (status = 504, description = "Object store verification timed out", body = ErrorEnvelope),
    )
)]
pub(crate) async fn complete_blob(
    State(state): State<BlobState>,
    session: Session,
    ReadyBlobService(service): ReadyBlobService,
    BlobId(id): BlobId,
    request_id: Option<Extension<RequestId>>,
) -> Response {
    let caller = caller_from(&session.ctx, request_id.map(|Extension(id)| id));
    // The copy in storage and the commit after it run in one spawned task, under the
    // request span: a client that disconnects drops this handler, and without the spawn
    // the copied object would stay with no row pointing at it and no reservation extended.
    // Awaiting the result keeps the answer tied to the work; dropping the handler instead
    // leaves the task running, which still commits or compensates. Graceful shutdown waits for
    // every task counted here, within the existing shutdown timeout. The slot is taken
    // against both the server-wide total and this person's own cap, before the service
    // judges ownership; past either bound the answer is the same 503 as unconfigured.
    let Some(running) = state
        .complete_tasks()
        .start((caller.org_id, caller.user_id))
    else {
        return ApiError::new(ErrorCode::Unavailable)
            .with_retry_after(5)
            .with_cause("too many blob completions are running")
            .into_response();
    };
    let span = tracing::Span::current();
    // The result returns over a oneshot: when the client is still connected the handler
    // renders it and the middleware logs a 5xx once, as for every route. When the client
    // is gone the send fails and the task logs the failure itself, with the same fields
    // and level, so a detached failure is never silent and never logged twice.
    let (result_tx, result_rx) = tokio::sync::oneshot::channel();
    tokio::spawn(
        async move {
            let _running = running;
            match service.complete(&caller, id).await {
                Ok(blob) => {
                    let _ = result_tx.send(Ok(blob));
                }
                Err(err) => {
                    let api_error = ApiError::from(err);
                    if result_tx.send(Err(api_error.clone())).is_err() && api_error.status() >= 500
                    {
                        let cause = api_error
                            .cause()
                            .unwrap_or_else(|| api_error.public_message());
                        tracing::error!(
                            request_id = %caller.request_id.as_ref().map_or("", |id| id.as_str()),
                            code = api_error.code().as_str(),
                            error = %cause,
                            "request failed"
                        );
                    }
                }
            }
        }
        .instrument(span),
    );
    match result_rx.await {
        Ok(Ok(blob)) => (
            StatusCode::OK,
            Json(BlobResponse {
                blob: BlobResource::from(blob),
            }),
        )
            .into_response(),
        Ok(Err(api_error)) => api_error.into_response(),
        Err(_closed) => {
            // The middleware logs this 500 once on the response; logging here too would double it.
            ApiError::new(ErrorCode::Internal)
                .with_cause("the blob completion task failed")
                .into_response()
        }
    }
}

/// Issues a presigned GET URL for downloading a ready blob.
#[utoipa::path(
    get,
    path = "/v1/blobs/{id}/download",
    params(("id" = String, Path, description = "Blob ID (UUID)")),
    responses(
        (
            status = 200,
            description = "Presigned download URL",
            body = DownloadBlobResponse,
            headers(("Cache-Control" = String, description = "no-store"))
        ),
        (status = 400, description = "Path id is not a valid UUID", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller lacks viewer permission", body = ErrorEnvelope),
        (status = 404, description = "Blob not found", body = ErrorEnvelope),
        (status = 409, description = "Blob is not ready", body = ErrorEnvelope),
        (
            status = 503,
            description = "Blob storage is not configured",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn download_blob(
    session: Session,
    ReadyBlobService(service): ReadyBlobService,
    BlobId(id): BlobId,
    request_id: Option<Extension<RequestId>>,
) -> Response {
    let caller = caller_from(&session.ctx, request_id.map(|Extension(id)| id));
    match service.download(&caller, id).await {
        Ok(downloaded) => (
            StatusCode::OK,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(DownloadBlobResponse::from(downloaded)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use uuid::Uuid;

    use super::*;

    #[test]
    fn caller_from_maps_guest_role_and_preserves_ids() {
        let session_id = Uuid::now_v7();
        let user_id = Uuid::now_v7();
        let org_id = Uuid::now_v7();
        let req_id = RequestId::from_header(Some("req-guest-map"));

        let guest = caller_from(
            &SessionContext {
                session_id,
                user_id,
                org_id,
                org_role: OrgRole::Guest,
            },
            Some(req_id.clone()),
        );
        assert_eq!(guest.org_id, org_id);
        assert_eq!(guest.user_id, user_id);
        assert!(guest.is_guest);
        assert_eq!(guest.request_id.as_ref(), Some(&req_id));

        for role in [OrgRole::Owner, OrgRole::Admin, OrgRole::Member] {
            let member = caller_from(
                &SessionContext {
                    session_id,
                    user_id,
                    org_id,
                    org_role: role,
                },
                None,
            );
            assert!(!member.is_guest, "{role:?} must not map to guest");
            assert_eq!(member.org_id, org_id);
            assert_eq!(member.user_id, user_id);
            assert_eq!(member.request_id, None);
        }
    }
}
