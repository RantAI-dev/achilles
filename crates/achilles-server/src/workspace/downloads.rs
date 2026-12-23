//! Drive file downloads under `/v1/workspace/*`: a presigned JSON answer for a viewer of
//! a file asset, and the same answer opened through a share link. The answer is never a
//! redirect and never the file's bytes; the URL is minted by the blob service with the
//! requested disposition clamped by the sniffed type. Without object storage both routes
//! answer 503 `unavailable`, exactly like the Drive upload routes.

use achilles_blobs::{BlobDownload, BlobService, ContentDisposition, DownloadOptions};
use achilles_core::error::ApiError;
use achilles_workspace::WorkspaceError;
use achilles_workspace::files::download::{DownloadVariant, ResolvedDownload, ShareLinkRef};
use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use super::files::{blob_caller, unavailable};
use super::{field_error, parse_uuid, query_value, read_json, workspace_caller};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(download_asset_file, download_share_link_file),
    components(schemas(FileDownloadResponse, ShareLinkDownloadRequest))
)]
pub(super) struct DownloadsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/workspace/assets/{assetId}/download",
            axum::routing::get(download_asset_file),
        )
        .route(
            "/v1/workspace/share-links/download",
            axum::routing::post(download_share_link_file),
        )
}

/// The presigned download answer: the URL, its expiry, and the blob's own metadata.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileDownloadResponse {
    pub url: String,
    pub expires_at: String,
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
}

impl From<BlobDownload> for FileDownloadResponse {
    fn from(downloaded: BlobDownload) -> Self {
        Self {
            url: downloaded.download.url,
            expires_at: downloaded.download.expires_at,
            filename: downloaded.blob.filename,
            content_type: downloaded.blob.content_type,
            size_bytes: downloaded.blob.size_bytes,
        }
    }
}

/// Request body for `POST /v1/workspace/share-links/download`: exactly one of `token` or
/// `linkId`, plus the optional variant and disposition.
#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ShareLinkDownloadRequest {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub link_id: Option<String>,
    #[serde(default)]
    pub variant: Option<String>,
    #[serde(default)]
    pub disposition: Option<String>,
}

/// The `variant` of a download: `file` by default, or `thumbnail`.
pub(super) fn parse_variant(raw: Option<&str>) -> Result<DownloadVariant, WorkspaceError> {
    match raw {
        None | Some("file") => Ok(DownloadVariant::File),
        Some("thumbnail") => Ok(DownloadVariant::Thumbnail),
        Some(_) => Err(field_error(
            "/variant",
            "Variant must be file or thumbnail.",
        )),
    }
}

/// The `disposition` of a download: `attachment` by default, or `inline` (clamped by the
/// blob service to the inline-safe types).
pub(super) fn parse_disposition(raw: Option<&str>) -> Result<ContentDisposition, WorkspaceError> {
    match raw {
        None | Some("attachment") => Ok(ContentDisposition::Attachment),
        Some("inline") => Ok(ContentDisposition::Inline),
        Some(_) => Err(field_error(
            "/disposition",
            "Disposition must be attachment or inline.",
        )),
    }
}

/// Mints the presigned URL for one resolved download and answers the JSON body with the
/// `no-store` cache header. The resolution above already committed any share-link use row;
/// signing happens here, with no transaction open, inside the blob service's own audit
/// transaction.
pub(super) async fn issue_download(
    blobs: &BlobService,
    caller: &OrgCaller,
    resolved: ResolvedDownload,
    disposition: ContentDisposition,
) -> Response {
    let bc = blob_caller(caller);
    let issued = blobs
        .download_with_options(
            &bc,
            caller.0.org_id,
            resolved.blob_id,
            DownloadOptions {
                disposition,
                use_detected_type: true,
                share_link_id: resolved.share_link_id,
                asset_id: Some(resolved.asset_id),
                filename: resolved.filename,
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

/// Downloads a Drive file for a viewer of the asset: a presigned JSON answer, never a
/// redirect and never the bytes.
#[utoipa::path(
    get,
    path = "/v1/workspace/assets/{assetId}/download",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("variant" = Option<String>, Query, description = "file (default) or thumbnail"),
        ("disposition" = Option<String>, Query, description = "attachment (default) or inline"),
    ),
    responses(
        (status = 200, description = "Presigned download URL", body = FileDownloadResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 400, description = "Invalid asset id, variant or disposition", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Asset not found, not viewable, or it has no thumbnail", body = ErrorEnvelope),
        (status = 409, description = "The asset is not a live Drive file, is in Trash, or has no content yet", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn download_asset_file(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    uri: Uri,
) -> Response {
    let Some(blobs) = state.blobs() else {
        return unavailable().into_response();
    };
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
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
    let ws_caller = workspace_caller(&org_caller.0);
    let resolved = match state
        .workspace_service()
        .resolve_viewer_download(&ws_caller, asset_id, variant)
        .await
    {
        Ok(resolved) => resolved,
        Err(err) => return ApiError::from(err).into_response(),
    };
    issue_download(&blobs, &org_caller, resolved, disposition).await
}

/// Downloads a Drive file through a share link: the token opens the link (recording its
/// use), the link id needs an earlier open. The token is never in the answer or the URL.
#[utoipa::path(
    post,
    path = "/v1/workspace/share-links/download",
    request_body = ShareLinkDownloadRequest,
    responses(
        (status = 200, description = "Presigned download URL", body = FileDownloadResponse,
            headers(("Cache-Control" = String, description = "no-store"))),
        (status = 400, description = "Both or neither of token and linkId, an invalid linkId, variant or disposition", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Link not found, revoked or expired (share_link_revoked and share_link_expired name the last two), or the asset has no thumbnail", body = ErrorEnvelope),
        (status = 409, description = "The asset is not a Drive file with content", body = ErrorEnvelope),
        (status = 503, description = "Blob storage is not configured", body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))),
    )
)]
pub(crate) async fn download_share_link_file(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(blobs) = state.blobs() else {
        return unavailable().into_response();
    };
    let request: ShareLinkDownloadRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let link = match (request.token, request.link_id) {
        (Some(_), Some(_)) => {
            return ApiError::from(field_error(
                "/linkId",
                "Give exactly one of token or linkId, not both.",
            ))
            .into_response();
        }
        (Some(token), None) if token.is_empty() => {
            return ApiError::from(field_error("/token", "Give the share link token."))
                .into_response();
        }
        (Some(token), None) => ShareLinkRef::Token(token),
        (None, Some(raw)) => match parse_uuid("/linkId", &raw) {
            Ok(link_id) => ShareLinkRef::LinkId(link_id),
            Err(err) => return err.into_response(),
        },
        (None, None) => {
            return ApiError::from(field_error(
                "/token",
                "Give exactly one of token or linkId.",
            ))
            .into_response();
        }
    };
    let variant = match parse_variant(request.variant.as_deref()) {
        Ok(variant) => variant,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let disposition = match parse_disposition(request.disposition.as_deref()) {
        Ok(disposition) => disposition,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let org_caller = OrgCaller(caller);
    let ws_caller = workspace_caller(&org_caller.0);
    let resolved = match state
        .workspace_service()
        .resolve_link_download(&ws_caller, &link, variant)
        .await
    {
        Ok(resolved) => resolved,
        Err(err) => return ApiError::from(err).into_response(),
    };
    issue_download(&blobs, &org_caller, resolved, disposition).await
}
