//! Room photo and video endpoints under `/v1/calendar/rooms/{roomId}/media`.
//!
//! Attach reuses the blob flow: the caller uploaded the bytes through `/v1/blobs` and owns the
//! blob, and the service checks that the bytes are a photo or video. Downloads go through the
//! chat attachment path, so the room check is the only authorization.

use achilles_blobs::Caller as BlobCaller;
use achilles_calendar::{
    Caller, DownloadVariant, MediaPageRequest, RoomMedia, RoomMediaPage, RoomMediaService,
};
use achilles_contacts::teams::parse_path_uuid;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use axum::Json;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::rooms::guard_guest;
use crate::blobs::handlers::DownloadBlobResponse;
use crate::chat::{deserialize_value, parse_json_value, query_param};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// The OpenAPI paths and schemas of the room media routes.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(list_media, attach_media, reorder_media, remove_media, download_media,),
    components(schemas(
        RoomMediaResponse,
        RoomMediaPageResponse,
        AttachMediaRequest,
        ReorderMediaRequest,
    ))
)]
pub(super) struct RoomMediaDoc;

/// A media method with no route is answered by the rooms router's fallback, so the guest guard and
/// audit row match every other rooms route.
/// The raw `{roomId}` segment, read after the guest guard as the rooms routes do.
fn room_segment(uri: &Uri) -> &str {
    uri.path().split('/').nth(4).unwrap_or("")
}

/// The raw `{mediaId}` segment.
fn media_segment(uri: &Uri) -> &str {
    uri.path().split('/').nth(6).unwrap_or("")
}

/// A photo or video of a meeting room.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomMediaResponse {
    pub id: String,
    pub room_id: String,
    pub blob_id: String,
    #[schema(value_type = String, example = "image")]
    pub kind: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub position: i32,
    pub is_cover: bool,
    /// True when the browser uploaded a small copy; `variant=thumbnail` downloads it.
    pub has_thumbnail: bool,
    pub created_at: String,
    pub updated_at: String,
}

impl From<RoomMedia> for RoomMediaResponse {
    fn from(m: RoomMedia) -> Self {
        Self {
            id: m.id.to_string(),
            room_id: m.room_id.to_string(),
            blob_id: m.blob_id.to_string(),
            kind: m.kind.as_str().to_owned(),
            content_type: m.content_type,
            size_bytes: m.size_bytes,
            position: m.position,
            is_cover: m.is_cover,
            has_thumbnail: m.has_thumbnail,
            created_at: m.created_at,
            updated_at: m.updated_at,
        }
    }
}

/// A page of a room's media, in position order.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomMediaPageResponse {
    pub data: Vec<RoomMediaResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<RoomMediaPage> for RoomMediaPageResponse {
    fn from(page: RoomMediaPage) -> Self {
        Self {
            data: page.data.into_iter().map(RoomMediaResponse::from).collect(),
            next_cursor: page.next_cursor,
        }
    }
}

/// Request body to attach a ready upload to a room.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AttachMediaRequest {
    #[schema(value_type = String)]
    pub blob_id: Uuid,
    /// A small copy of the photo, made by the browser. Null or absent means none. Read as text so
    /// a bad id is a field error on `/thumbnailBlobId`.
    #[schema(value_type = Option<String>)]
    pub thumbnail_blob_id: Option<String>,
}

/// Request body to reorder a room's media: every current id, in the new order.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReorderMediaRequest {
    pub media_ids: Vec<String>,
}

fn media_field_error(field: &str, message: &str) -> ApiError {
    ApiError::invalid(vec![FieldError {
        field: field.to_owned(),
        code: "invalid".to_owned(),
        message: message.to_owned(),
    }])
}

/// Every bad reorder field in one response (docs/conventions.md): each unknown key names itself as
/// `/<pointer>`, and a missing or non-list `mediaIds` adds its own error beside them.
fn reorder_field_errors(value: &serde_json::Value) -> Vec<FieldError> {
    let mut errors = Vec::new();
    if let Some(obj) = value.as_object() {
        for key in obj.keys() {
            if key.as_str() == "mediaIds" {
                continue;
            }
            let pointer = key.replace('~', "~0").replace('/', "~1");
            errors.push(FieldError {
                field: format!("/{pointer}"),
                code: "invalid".to_owned(),
                message: "This field is not allowed.".to_owned(),
            });
        }
    }
    let media_ids_list = value
        .as_object()
        .and_then(|obj| obj.get("mediaIds"))
        .is_some_and(|v| {
            v.as_array()
                .is_some_and(|ids| ids.iter().all(|id| id.is_string()))
        });
    if !media_ids_list {
        errors.push(FieldError {
            field: "/mediaIds".to_owned(),
            code: "invalid".to_owned(),
            message: "Send mediaIds as a list of ids.".to_owned(),
        });
    }
    errors
}

fn blob_service(state: &OrgState) -> Result<std::sync::Arc<achilles_blobs::BlobService>, ApiError> {
    state.blobs().ok_or_else(|| {
        ApiError::new(ErrorCode::Unavailable)
            .with_retry_after(60)
            .with_cause("S3 object storage is not configured")
    })
}

fn blob_caller(caller: &Caller) -> BlobCaller {
    BlobCaller {
        org_id: caller.org_id,
        user_id: caller.user_id,
        is_guest: caller.is_guest(),
        request_id: caller.request_id.clone(),
    }
}

/// Lists a room's photos and videos in position order.
#[utoipa::path(
    get,
    path = "/v1/calendar/rooms/{roomId}/media",
    params(
        ("roomId" = String, Path, description = "Meeting room id"),
        ("limit" = Option<u32>, Query, description = "Page size (1..=50, default 20)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of room media", body = RoomMediaPageResponse),
        (status = 400, description = "Invalid path id or query", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot access meeting rooms", body = ErrorEnvelope),
        (status = 404, description = "Meeting room not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_media(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let raw_room = room_segment(&uri);
    if let Err(resp) = guard_guest(
        &state,
        &caller,
        Uuid::parse_str(raw_room).ok(),
        "media_list",
    )
    .await
    {
        return resp;
    }
    let room_id = match parse_path_uuid("roomId", raw_room) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let page = match MediaPageRequest::parse(
        query_param(&uri, "limit").as_deref(),
        query_param(&uri, "cursor").as_deref(),
    ) {
        Ok(page) => page,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let service = RoomMediaService::new(state.pool().clone());
    match service.list(&caller, room_id, page).await {
        Ok(page) => (StatusCode::OK, Json(RoomMediaPageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Attaches a ready upload the caller owns to a room, as its next photo or video.
#[utoipa::path(
    post,
    path = "/v1/calendar/rooms/{roomId}/media",
    params(("roomId" = String, Path, description = "Meeting room id")),
    request_body = AttachMediaRequest,
    responses(
        (status = 201, description = "Attached photo or video", body = RoomMediaResponse),
        (status = 400, description = "Invalid body or path id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can change room media", body = ErrorEnvelope),
        (status = 404, description = "Meeting room or upload not found", body = ErrorEnvelope),
        (status = 409, description = "Room is archived, already has this upload, or is full", body = ErrorEnvelope),
        (status = 413, description = "The image or video is over its size limit", body = ErrorEnvelope),
        (status = 415, description = "The upload is not a photo or video", body = ErrorEnvelope),
        (status = 503, description = "Object storage is not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn attach_media(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let raw_room = room_segment(&uri);
    if let Err(resp) = guard_guest(
        &state,
        &caller,
        Uuid::parse_str(raw_room).ok(),
        "media_attach",
    )
    .await
    {
        return resp;
    }
    if let Err(err) = caller.require_org_admin() {
        return ApiError::from(err).into_response();
    }
    let room_id = match parse_path_uuid("roomId", raw_room) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let bytes = match super::read_body(body).await {
        Ok(bytes) => bytes,
        Err(err) => return err.into_response(),
    };
    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let request: AttachMediaRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };
    let blobs = match blob_service(&state) {
        Ok(blobs) => blobs,
        Err(err) => return err.into_response(),
    };

    // A malformed body is a 400 before any lookup, as on the demo door.
    let thumbnail_blob_id = match request.thumbnail_blob_id.as_deref().map(Uuid::parse_str) {
        None => None,
        Some(Ok(id)) => Some(id),
        Some(Err(_)) => {
            return media_field_error("/thumbnailBlobId", "Must be a valid UUID.").into_response();
        }
    };
    // Only the uploader may publish a blob: anyone else, and a blob that does not exist, is 404.
    if let Err(err) = blobs
        .get_owned(&blob_caller(&caller), request.blob_id)
        .await
    {
        return ApiError::from(err).into_response();
    }
    if let Some(thumbnail_blob_id) = thumbnail_blob_id
        && let Err(err) = blobs
            .get_owned(&blob_caller(&caller), thumbnail_blob_id)
            .await
    {
        return ApiError::from(err).into_response();
    }

    let service = RoomMediaService::new(state.pool().clone());
    match service
        .add_with_thumbnail(&caller, room_id, request.blob_id, thumbnail_blob_id)
        .await
    {
        Ok(media) => (StatusCode::CREATED, Json(RoomMediaResponse::from(media))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Puts a room's photos and videos in a new order.
#[utoipa::path(
    post,
    path = "/v1/calendar/rooms/{roomId}/media/reorder",
    params(("roomId" = String, Path, description = "Meeting room id")),
    request_body = ReorderMediaRequest,
    responses(
        (status = 200, description = "The room's media in the new order", body = RoomMediaPageResponse),
        (status = 400, description = "mediaIds is not every current item, exactly once", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can change room media", body = ErrorEnvelope),
        (status = 404, description = "Meeting room not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn reorder_media(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let raw_room = room_segment(&uri);
    if let Err(resp) = guard_guest(
        &state,
        &caller,
        Uuid::parse_str(raw_room).ok(),
        "media_reorder",
    )
    .await
    {
        return resp;
    }
    if let Err(err) = caller.require_org_admin() {
        return ApiError::from(err).into_response();
    }
    let room_id = match parse_path_uuid("roomId", raw_room) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let bytes = match super::read_body(body).await {
        Ok(bytes) => bytes,
        Err(err) => return err.into_response(),
    };
    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    // One 400 names every bad field, not only the first (docs/conventions.md).
    let errors = reorder_field_errors(&value);
    if !errors.is_empty() {
        return ApiError::invalid(errors).into_response();
    }
    let request: ReorderMediaRequest = match serde_json::from_value(value) {
        Ok(r) => r,
        Err(_) => {
            return media_field_error("/mediaIds", "Send mediaIds as a list of ids.")
                .into_response();
        }
    };
    let mut media_ids = Vec::with_capacity(request.media_ids.len());
    for raw in &request.media_ids {
        match Uuid::parse_str(raw) {
            Ok(id) => media_ids.push(id),
            Err(_) => {
                return media_field_error("/mediaIds", "Each id must be a UUID.").into_response();
            }
        }
    }

    let service = RoomMediaService::new(state.pool().clone());
    match service.reorder(&caller, room_id, &media_ids).await {
        Ok(page) => (StatusCode::OK, Json(RoomMediaPageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes one photo or video. The remaining items close the gap in positions.
///
/// The file is deleted 24 hours later unless something else uses it.
#[utoipa::path(
    delete,
    path = "/v1/calendar/rooms/{roomId}/media/{mediaId}",
    params(
        ("roomId" = String, Path, description = "Meeting room id"),
        ("mediaId" = String, Path, description = "Room media id"),
    ),
    responses(
        (status = 204, description = "Removed"),
        (status = 400, description = "Invalid path id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can change room media", body = ErrorEnvelope),
        (status = 404, description = "Meeting room or media not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn remove_media(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let raw_room = room_segment(&uri);
    let raw_media = media_segment(&uri);
    if let Err(resp) = guard_guest(
        &state,
        &caller,
        Uuid::parse_str(raw_room).ok(),
        "media_remove",
    )
    .await
    {
        return resp;
    }
    if let Err(err) = caller.require_org_admin() {
        return ApiError::from(err).into_response();
    }
    let room_id = match parse_path_uuid("roomId", raw_room) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let media_id = match parse_path_uuid("mediaId", raw_media) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let service = RoomMediaService::new(state.pool().clone());
    match service.remove(&caller, room_id, media_id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Issues a short-lived download URL for one photo or video, or for its thumbnail with
/// `variant=thumbnail`. Each download, thumbnail or not, writes one `blob.download_issued` audit
/// row, like chat attachments. The response is `no-store`.
#[utoipa::path(
    get,
    path = "/v1/calendar/rooms/{roomId}/media/{mediaId}/download",
    params(
        ("roomId" = String, Path, description = "Meeting room id"),
        ("mediaId" = String, Path, description = "Room media id"),
        ("variant" = Option<String>, Query, description = "original (default) or thumbnail"),
    ),
    responses(
        (status = 200, description = "Download URL for the photo or video", body = DownloadBlobResponse,
            headers(("Cache-Control" = String, description = "Always no-store"))),
        (status = 400, description = "Invalid path id or variant", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot access meeting rooms", body = ErrorEnvelope),
        (status = 404, description = "Meeting room or media not found", body = ErrorEnvelope),
        (status = 503, description = "Object storage is not configured", body = ErrorEnvelope),
    )
)]
pub(crate) async fn download_media(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let raw_room = room_segment(&uri);
    let raw_media = media_segment(&uri);
    if let Err(resp) = guard_guest(
        &state,
        &caller,
        Uuid::parse_str(raw_room).ok(),
        "media_download",
    )
    .await
    {
        return resp;
    }
    let room_id = match parse_path_uuid("roomId", raw_room) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let media_id = match parse_path_uuid("mediaId", raw_media) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let variant = match query_param(&uri, "variant").as_deref() {
        None | Some("original") => DownloadVariant::Original,
        Some("thumbnail") => DownloadVariant::Thumbnail,
        Some(_) => {
            return media_field_error("variant", "Use original or thumbnail.").into_response();
        }
    };
    let blobs = match blob_service(&state) {
        Ok(blobs) => blobs,
        Err(err) => return err.into_response(),
    };

    let service = RoomMediaService::new(state.pool().clone());
    let blob_id = match service
        .blob_for_download(&caller, room_id, media_id, variant)
        .await
    {
        Ok(blob_id) => blob_id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    match blobs
        .download_attachment(&blob_caller(&caller), caller.org_id, blob_id)
        .await
    {
        Ok(downloaded) => (
            StatusCode::OK,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(DownloadBlobResponse::from(downloaded)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
