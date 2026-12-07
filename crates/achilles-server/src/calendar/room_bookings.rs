//! Room availability and rooms timeline handlers mounted inside `calendar::rooms`.

use achilles_calendar::{
    EventService, RoomAvailability, RoomAvailabilityRequest, RoomConflict, RoomTimelineEntry,
    RoomTimelineQuery,
};
use achilles_core::error::ApiError;
use axum::Json;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use super::rooms::guard_guest;
use crate::chat::{deserialize_value, parse_json_value, query_param};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(room_availability, room_timeline),
    components(schemas(
        RoomAvailabilityRequestBody,
        RoomAvailabilityResponse,
        RoomConflictResponse,
        RoomTimelineEntryResponse,
        RoomTimelinePageResponse,
    ))
)]
pub(super) struct RoomBookingsDoc;

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RoomAvailabilityRequestBody {
    pub room_id: String,
    pub start_local: String,
    pub time_zone: String,
    pub duration_minutes: i64,
    #[serde(default)]
    pub is_all_day: Option<bool>,
    #[serde(default)]
    pub exclude_event_id: Option<String>,
    #[serde(default)]
    pub rrule: Option<String>,
    /// Which part of a recurring series is being edited when excludeEventId is set: "this",
    /// "following", or "all".
    #[serde(default)]
    pub edit_scope: Option<String>,
    /// RFC 3339 instant equal to the occurrence's instance key (start instant for timed series,
    /// never zone-projected).
    #[serde(default)]
    pub instance_start: Option<String>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomConflictResponse {
    pub start_at: String,
    pub end_at: String,
    pub booked_by_id: String,
    pub booked_by_display_name: String,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomAvailabilityResponse {
    pub room_id: String,
    pub is_available: bool,
    pub conflicts: Vec<RoomConflictResponse>,
}

impl From<RoomAvailability> for RoomAvailabilityResponse {
    fn from(a: RoomAvailability) -> Self {
        Self {
            room_id: a.room_id.to_string(),
            is_available: a.is_available,
            conflicts: a
                .conflicts
                .into_iter()
                .map(|c: RoomConflict| RoomConflictResponse {
                    start_at: c.start_at,
                    end_at: c.end_at,
                    booked_by_id: c.booked_by_id.to_string(),
                    booked_by_display_name: c.booked_by_display_name,
                })
                .collect(),
        }
    }
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomTimelineEntryResponse {
    pub room_id: String,
    pub start_at: String,
    pub end_at: String,
    pub booked_by_id: String,
    pub booked_by_display_name: String,
    #[schema(required = true)]
    pub event_id: Option<String>,
    #[schema(required = true)]
    pub title: Option<String>,
}

impl From<RoomTimelineEntry> for RoomTimelineEntryResponse {
    fn from(e: RoomTimelineEntry) -> Self {
        Self {
            room_id: e.room_id.to_string(),
            start_at: e.start_at,
            end_at: e.end_at,
            booked_by_id: e.booked_by_id.to_string(),
            booked_by_display_name: e.booked_by_display_name,
            event_id: e.event_id.map(|id| id.to_string()),
            title: e.title,
        }
    }
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomTimelinePageResponse {
    pub data: Vec<RoomTimelineEntryResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

/// Checks whether a meeting room is free for one timed slot.
#[utoipa::path(
    post,
    path = "/v1/calendar/rooms/availability",
    request_body = RoomAvailabilityRequestBody,
    responses(
        (status = 200, description = "Room availability and any conflicting holds", body = RoomAvailabilityResponse),
        (status = 400, description = "Validation error", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot access meeting rooms", body = ErrorEnvelope),
        (status = 404, description = "Meeting room not found", body = ErrorEnvelope),
        (status = 409, description = "Meeting room is archived", body = ErrorEnvelope),
    )
)]
pub(crate) async fn room_availability(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = guard_guest(&state, &caller, None, "availability").await {
        return resp;
    }

    let bytes = match super::read_body(body).await {
        Ok(b) => b,
        Err(err) => return err.into_response(),
    };
    let val = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: RoomAvailabilityRequestBody = match deserialize_value(val) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    if req.is_all_day == Some(true) {
        return ApiError::invalid(vec![achilles_core::error::FieldError {
            field: "/isAllDay".to_owned(),
            code: "invalid".to_owned(),
            message: "All-day events cannot book a meeting room.".to_owned(),
        }])
        .into_response();
    }

    let service = EventService::new(state.pool().clone());
    match service
        .room_availability(
            &caller,
            RoomAvailabilityRequest {
                room_id: req.room_id,
                start_local: req.start_local,
                time_zone: req.time_zone,
                duration_minutes: req.duration_minutes,
                exclude_event_id: req.exclude_event_id,
                rrule: req.rrule,
                edit_scope: req.edit_scope,
                instance_start: req.instance_start,
            },
        )
        .await
    {
        Ok(avail) => (StatusCode::OK, Json(RoomAvailabilityResponse::from(avail))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists room bookings in a window, masking event details for non-attendees on personal/team
/// events.
#[utoipa::path(
    get,
    path = "/v1/calendar/rooms/timeline",
    params(
        ("fromAt" = String, Query, description = "Window start (RFC 3339 instant)"),
        ("toAt" = String, Query, description = "Window end (RFC 3339 instant, max 93 days)"),
        ("roomId" = Option<String>, Query, description = "Filter to one room id"),
        ("limit" = Option<u32>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of room bookings", body = RoomTimelinePageResponse),
        (status = 400, description = "Invalid query parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot access meeting rooms", body = ErrorEnvelope),
    )
)]
pub(crate) async fn room_timeline(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    if let Err(resp) = guard_guest(&state, &caller, None, "timeline").await {
        return resp;
    }

    let from_raw = query_param(&uri, "fromAt");
    let to_raw = query_param(&uri, "toAt");
    let room_id_raw = query_param(&uri, "roomId");
    let limit_raw = query_param(&uri, "limit");
    let cursor_raw = query_param(&uri, "cursor");

    let query = match RoomTimelineQuery::parse(
        from_raw.as_deref(),
        to_raw.as_deref(),
        room_id_raw.as_deref(),
        limit_raw.as_deref(),
        cursor_raw.as_deref(),
    ) {
        Ok(q) => q,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let service = EventService::new(state.pool().clone());
    match service.room_timeline(&caller, query).await {
        Ok(page) => (
            StatusCode::OK,
            Json(RoomTimelinePageResponse {
                data: page
                    .data
                    .into_iter()
                    .map(RoomTimelineEntryResponse::from)
                    .collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
