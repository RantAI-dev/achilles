//! Meeting room endpoints under `/v1/calendar/rooms`.

use achilles_calendar::{
    Caller, ContactsError, CreateRoom, MeetingRoom, PageRequest, RoomService, UpdateRoom,
};
use achilles_contacts::teams::parse_path_uuid;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::chat::{deserialize_value, parse_json_value, query_param};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_rooms,
        create_room,
        get_room,
        patch_room,
        archive_room,
        unarchive_room,
    ),
    components(schemas(RoomResponse, RoomPageResponse, CreateRoomRequest, PatchRoomRequest,))
)]
pub(super) struct RoomsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/calendar/rooms",
            axum::routing::get(list_rooms)
                .post(create_room)
                .fallback(rooms_method_not_allowed),
        )
        .route(
            "/v1/calendar/rooms/availability",
            axum::routing::post(super::room_bookings::room_availability)
                .fallback(rooms_method_not_allowed),
        )
        .route(
            "/v1/calendar/rooms/availability/",
            axum::routing::any(rooms_not_found),
        )
        .route(
            "/v1/calendar/rooms/availability/{*rest}",
            axum::routing::any(rooms_not_found),
        )
        .route(
            "/v1/calendar/rooms/timeline",
            axum::routing::get(super::room_bookings::room_timeline)
                .fallback(rooms_method_not_allowed),
        )
        .route(
            "/v1/calendar/rooms/timeline/",
            axum::routing::any(rooms_not_found),
        )
        .route(
            "/v1/calendar/rooms/timeline/{*rest}",
            axum::routing::any(rooms_not_found),
        )
        .route(
            "/v1/calendar/rooms/{roomId}",
            axum::routing::get(get_room)
                .patch(patch_room)
                .fallback(rooms_method_not_allowed),
        )
        .route(
            "/v1/calendar/rooms/{roomId}/media",
            axum::routing::get(super::room_media::list_media)
                .post(super::room_media::attach_media)
                .fallback(rooms_method_not_allowed),
        )
        .route(
            "/v1/calendar/rooms/{roomId}/media/reorder",
            axum::routing::post(super::room_media::reorder_media)
                .fallback(rooms_method_not_allowed),
        )
        .route(
            "/v1/calendar/rooms/{roomId}/media/{mediaId}",
            axum::routing::delete(super::room_media::remove_media)
                .fallback(rooms_method_not_allowed),
        )
        .route(
            "/v1/calendar/rooms/{roomId}/media/{mediaId}/download",
            axum::routing::get(super::room_media::download_media)
                .fallback(rooms_method_not_allowed),
        )
        .route(
            "/v1/calendar/rooms/{roomId}/archive",
            axum::routing::post(archive_room).fallback(rooms_method_not_allowed),
        )
        .route(
            "/v1/calendar/rooms/{roomId}/unarchive",
            axum::routing::post(unarchive_room).fallback(rooms_method_not_allowed),
        )
        // Everything else under the prefix. The router keeps trailing slashes, and a catch-all
        // never matches an empty rest, so `rooms/` and `rooms/{roomId}/` get their own entries.
        .route("/v1/calendar/rooms/", axum::routing::any(rooms_not_found))
        .route(
            "/v1/calendar/rooms/{roomId}/",
            axum::routing::any(rooms_not_found),
        )
        .route(
            "/v1/calendar/rooms/{roomId}/{*rest}",
            axum::routing::any(rooms_not_found),
        )
}

/// A rooms method with no route: guests are blocked and audited, everyone else gets 405.
async fn rooms_method_not_allowed(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    unrouted(&state, &caller, &uri, ErrorCode::MethodNotAllowed).await
}

/// A path under the rooms prefix with no route: guests are blocked and audited, everyone else
/// gets 404.
async fn rooms_not_found(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    unrouted(&state, &caller, &uri, ErrorCode::NotFound).await
}

async fn unrouted(state: &OrgState, caller: &Caller, uri: &Uri, code: ErrorCode) -> Response {
    let raw_id = super::raw_segment(uri, "/v1/calendar/rooms/");
    if let Err(resp) = guard_guest(state, caller, Uuid::parse_str(raw_id).ok(), "unrouted").await {
        return resp;
    }
    ApiError::new(code).into_response()
}

/// A meeting room.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomResponse {
    pub id: String,
    pub name: String,
    pub floor: String,
    pub capacity: i32,
    pub equipment: Vec<String>,
    #[schema(value_type = String, example = "blue")]
    pub color: String,
    pub is_approval_required: bool,
    pub notes: String,
    #[schema(required = true)]
    pub archived_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    /// The image with the lowest position, or null when the room has no image.
    #[schema(required = true)]
    pub cover_media_id: Option<String>,
    pub media_count: i32,
}

impl From<MeetingRoom> for RoomResponse {
    fn from(r: MeetingRoom) -> Self {
        Self {
            id: r.id.to_string(),
            name: r.name,
            floor: r.floor,
            capacity: r.capacity,
            equipment: r.equipment,
            color: r.color,
            is_approval_required: r.is_approval_required,
            notes: r.notes,
            archived_at: r.archived_at,
            created_at: r.created_at,
            updated_at: r.updated_at,
            cover_media_id: r.cover_media_id.map(|id| id.to_string()),
            media_count: r.media_count,
        }
    }
}

/// A page of meeting rooms.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomPageResponse {
    pub data: Vec<RoomResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

/// Request body to create a meeting room.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateRoomRequest {
    pub name: String,
    #[serde(default)]
    pub floor: Option<String>,
    pub capacity: i64,
    #[serde(default)]
    pub equipment: Option<Vec<String>>,
    #[serde(default)]
    #[schema(value_type = Option<String>, example = "blue")]
    pub color: Option<String>,
    #[serde(default)]
    pub is_approval_required: Option<bool>,
    #[serde(default)]
    pub notes: Option<String>,
}

/// Partial update to a meeting room.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchRoomRequest {
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub floor: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<i64>, required = false)]
    pub capacity: Option<Option<i64>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<Vec<String>>, required = false)]
    pub equipment: Option<Option<Vec<String>>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub color: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<bool>, required = false)]
    pub is_approval_required: Option<Option<bool>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub notes: Option<Option<String>>,
}

/// Every rooms route blocks guests right after session check and before parsing query, path id
/// or body, recording one `calendar.room_booking_blocked` audit row in its own transaction.
pub(super) async fn guard_guest(
    state: &OrgState,
    caller: &Caller,
    object_id: Option<Uuid>,
    operation: &str,
) -> Result<(), Response> {
    if !caller.is_guest() {
        return Ok(());
    }
    let service = RoomService::new(state.pool().clone());
    if let Err(err) = service
        .record_guest_blocked(caller, object_id, operation)
        .await
    {
        return Err(ApiError::from(err).into_response());
    }
    Err(ApiError::new(ErrorCode::PermissionDenied).into_response())
}

fn parse_include_archived(raw: Option<&str>) -> Result<bool, FieldError> {
    match raw {
        None | Some("false") => Ok(false),
        Some("true") => Ok(true),
        Some(_) => Err(FieldError {
            field: "includeArchived".to_owned(),
            code: "invalid".to_owned(),
            message: "Use \"true\" or \"false\".".to_owned(),
        }),
    }
}

/// Lists meeting rooms in the caller's organization.
#[utoipa::path(
    get,
    path = "/v1/calendar/rooms",
    params(
        ("includeArchived" = Option<bool>, Query, description = "Include archived rooms (true or false)"),
        ("limit" = Option<u32>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of meeting rooms", body = RoomPageResponse),
        (status = 400, description = "Invalid query parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot access meeting rooms", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_rooms(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    if let Err(resp) = guard_guest(&state, &caller, None, "list").await {
        return resp;
    }

    let include_raw = query_param(&uri, "includeArchived");
    let limit_raw = query_param(&uri, "limit");
    let cursor_raw = query_param(&uri, "cursor");

    let mut errors = Vec::new();
    let include_archived = match parse_include_archived(include_raw.as_deref()) {
        Ok(v) => v,
        Err(fe) => {
            errors.push(fe);
            false
        }
    };
    let page_req = match PageRequest::parse(limit_raw.as_deref(), cursor_raw.as_deref()) {
        Ok(req) => Some(req),
        Err(ContactsError::Invalid(mut errs)) => {
            errors.append(&mut errs);
            None
        }
        Err(err) => return ApiError::from(err).into_response(),
    };
    if !errors.is_empty() {
        return ApiError::invalid(errors).into_response();
    }
    let Some(page_req) = page_req else {
        return ApiError::new(ErrorCode::Internal).into_response();
    };

    let service = RoomService::new(state.pool().clone());
    match service.list(&caller, include_archived, page_req).await {
        Ok(page) => (
            StatusCode::OK,
            Json(RoomPageResponse {
                data: page.data.into_iter().map(RoomResponse::from).collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Reads one meeting room (archived or active).
#[utoipa::path(
    get,
    path = "/v1/calendar/rooms/{roomId}",
    params(("roomId" = String, Path, description = "Meeting room id")),
    responses(
        (status = 200, description = "Meeting room", body = RoomResponse),
        (status = 400, description = "Invalid path id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot access meeting rooms", body = ErrorEnvelope),
        (status = 404, description = "Meeting room not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_room(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let raw_id = super::raw_segment(&uri, "/v1/calendar/rooms/");
    let parsed_for_audit = Uuid::parse_str(raw_id).ok();
    if let Err(resp) = guard_guest(&state, &caller, parsed_for_audit, "read").await {
        return resp;
    }

    let room_id = match parse_path_uuid("roomId", raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = RoomService::new(state.pool().clone());
    match service.get(&caller, room_id).await {
        Ok(room) => (StatusCode::OK, Json(RoomResponse::from(room))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Creates a meeting room in the caller's organization.
#[utoipa::path(
    post,
    path = "/v1/calendar/rooms",
    request_body = CreateRoomRequest,
    responses(
        (status = 201, description = "Created meeting room", body = RoomResponse),
        (status = 400, description = "Invalid field", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can create rooms", body = ErrorEnvelope),
        (status = 409, description = "An active room with that name already exists", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_room(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = guard_guest(&state, &caller, None, "create").await {
        return resp;
    }
    if let Err(err) = caller.require_org_admin() {
        return ApiError::from(err).into_response();
    }
    let bytes = match super::read_body(body).await {
        Ok(bytes) => bytes,
        Err(err) => return err.into_response(),
    };

    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let request: CreateRoomRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    let service = RoomService::new(state.pool().clone());
    match service
        .create(
            &caller,
            CreateRoom {
                name: request.name,
                floor: request.floor,
                capacity: request.capacity,
                equipment: request.equipment,
                color: request.color,
                is_approval_required: request.is_approval_required,
                notes: request.notes,
            },
        )
        .await
    {
        Ok(room) => (StatusCode::CREATED, Json(RoomResponse::from(room))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Partially updates an active meeting room.
#[utoipa::path(
    patch,
    path = "/v1/calendar/rooms/{roomId}",
    params(("roomId" = String, Path, description = "Meeting room id")),
    request_body = PatchRoomRequest,
    responses(
        (status = 200, description = "Updated meeting room", body = RoomResponse),
        (status = 400, description = "Invalid field or path id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can update rooms", body = ErrorEnvelope),
        (status = 404, description = "Meeting room not found", body = ErrorEnvelope),
        (status = 409, description = "Room is archived or active name is taken", body = ErrorEnvelope),
    )
)]
pub(crate) async fn patch_room(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let raw_id = super::raw_segment(&uri, "/v1/calendar/rooms/");
    let parsed_for_audit = Uuid::parse_str(raw_id).ok();
    if let Err(resp) = guard_guest(&state, &caller, parsed_for_audit, "update").await {
        return resp;
    }
    if let Err(err) = caller.require_org_admin() {
        return ApiError::from(err).into_response();
    }

    let room_id = match parse_path_uuid("roomId", raw_id) {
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
    let request: PatchRoomRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    let service = RoomService::new(state.pool().clone());
    match service
        .update(
            &caller,
            room_id,
            UpdateRoom {
                name: request.name,
                floor: request.floor,
                capacity: request.capacity,
                equipment: request.equipment,
                color: request.color,
                is_approval_required: request.is_approval_required,
                notes: request.notes,
            },
        )
        .await
    {
        Ok(room) => (StatusCode::OK, Json(RoomResponse::from(room))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Archives a meeting room (idempotent).
#[utoipa::path(
    post,
    path = "/v1/calendar/rooms/{roomId}/archive",
    params(("roomId" = String, Path, description = "Meeting room id")),
    responses(
        (status = 200, description = "Archived meeting room", body = RoomResponse),
        (status = 400, description = "Invalid path id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can archive rooms", body = ErrorEnvelope),
        (status = 404, description = "Meeting room not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn archive_room(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let raw_id = super::raw_segment(&uri, "/v1/calendar/rooms/");
    let parsed_for_audit = Uuid::parse_str(raw_id).ok();
    if let Err(resp) = guard_guest(&state, &caller, parsed_for_audit, "archive").await {
        return resp;
    }
    if let Err(err) = caller.require_org_admin() {
        return ApiError::from(err).into_response();
    }

    let room_id = match parse_path_uuid("roomId", raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = RoomService::new(state.pool().clone());
    match service.archive(&caller, room_id).await {
        Ok(room) => (StatusCode::OK, Json(RoomResponse::from(room))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Unarchives a meeting room (idempotent).
#[utoipa::path(
    post,
    path = "/v1/calendar/rooms/{roomId}/unarchive",
    params(("roomId" = String, Path, description = "Meeting room id")),
    responses(
        (status = 200, description = "Active meeting room", body = RoomResponse),
        (status = 400, description = "Invalid path id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can unarchive rooms", body = ErrorEnvelope),
        (status = 404, description = "Meeting room not found", body = ErrorEnvelope),
        (status = 409, description = "An active room with that name already exists", body = ErrorEnvelope),
    )
)]
pub(crate) async fn unarchive_room(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let raw_id = super::raw_segment(&uri, "/v1/calendar/rooms/");
    let parsed_for_audit = Uuid::parse_str(raw_id).ok();
    if let Err(resp) = guard_guest(&state, &caller, parsed_for_audit, "unarchive").await {
        return resp;
    }
    if let Err(err) = caller.require_org_admin() {
        return ApiError::from(err).into_response();
    }

    let room_id = match parse_path_uuid("roomId", raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = RoomService::new(state.pool().clone());
    match service.unarchive(&caller, room_id).await {
        Ok(room) => (StatusCode::OK, Json(RoomResponse::from(room))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

#[cfg(test)]
mod tests {
    // axum panics on a route conflict when the router is built, and the catch-all routes sit
    // beside `{roomId}` and its static sub-routes.
    #[test]
    fn router_builds_without_conflicts() {
        let _router = super::router();
    }
}
