//! Single calendar event endpoints under `/v1/calendar/events`.

use achilles_calendar::events::validate::validate_create_event;
use achilles_calendar::{
    CalendarEvent, Caller, ContactsError, CreateEvent, EditTarget, ListEventsQuery, RoomService,
    UpdateEvent,
};
use achilles_contacts::teams::parse_path_uuid;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::idempotency::{
    extract_idempotency_header, validate_optional_idempotency_header,
};
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::chat::{deserialize_value, parse_json_value, query_param};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// Events routes accept up to 32 KiB.
pub(super) const MAX_EVENTS_BODY_BYTES: usize = 32 * 1024;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_events,
        create_event,
        get_event,
        patch_event,
        delete_event,
        remove_from_calendar
    ),
    components(schemas(
        EventResponse,
        EventAttendeeResponse,
        EventPageResponse,
        CreateEventRequest,
        PatchEventRequest,
    ))
)]
pub(super) struct EventsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/calendar/events",
            axum::routing::get(list_events)
                .post(create_event)
                .fallback(events_method_not_allowed),
        )
        .route(
            "/v1/calendar/events/{eventId}",
            axum::routing::get(get_event)
                .patch(patch_event)
                .delete(delete_event)
                .fallback(events_method_not_allowed),
        )
        .route(
            "/v1/calendar/events/{eventId}/remove-from-calendar",
            axum::routing::post(remove_from_calendar).fallback(events_method_not_allowed),
        )
        .route("/v1/calendar/events/", axum::routing::any(events_not_found))
        .route(
            "/v1/calendar/events/{eventId}/",
            axum::routing::any(events_not_found),
        )
        .route(
            "/v1/calendar/events/{eventId}/{*rest}",
            axum::routing::any(events_not_found),
        )
}

async fn events_method_not_allowed(OrgCaller(_caller): OrgCaller) -> Response {
    ApiError::new(ErrorCode::MethodNotAllowed).into_response()
}

async fn events_not_found(OrgCaller(_caller): OrgCaller) -> Response {
    ApiError::new(ErrorCode::NotFound).into_response()
}

/// An attendee on a calendar event.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EventAttendeeResponse {
    pub user_id: String,
    pub display_name: String,
    pub rsvp: String,
    /// The time this attendee proposed instead, as RFC 3339 instants; both null or both set.
    #[schema(required = true)]
    pub proposed_start_at: Option<String>,
    #[schema(required = true)]
    pub proposed_end_at: Option<String>,
}

/// A single calendar event.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EventResponse {
    pub id: String,
    pub organizer_id: String,
    pub organizer_display_name: String,
    pub layer: String,
    #[schema(required = true)]
    pub team_id: Option<String>,
    pub kind: String,
    pub show_as: String,
    pub visibility: String,
    pub title: String,
    pub description: String,
    pub location: String,
    pub color: String,
    #[schema(required = true)]
    pub room_id: Option<String>,
    #[schema(required = true)]
    pub conference: Option<Value>,
    #[schema(required = true)]
    pub agenda_doc_id: Option<String>,
    pub is_all_day: bool,
    #[schema(required = true)]
    pub start_local: Option<String>,
    #[schema(required = true)]
    pub time_zone: Option<String>,
    #[schema(required = true)]
    pub duration_minutes: Option<i32>,
    pub start_at: String,
    pub end_at: String,
    #[schema(required = true)]
    pub start_on: Option<String>,
    #[schema(required = true)]
    pub end_on: Option<String>,
    pub attendees: Vec<EventAttendeeResponse>,
    #[schema(required = true)]
    pub cancelled_at: Option<String>,
    /// Who cancelled the event; both null on a live event.
    #[schema(required = true)]
    pub cancelled_by_id: Option<String>,
    #[schema(required = true)]
    pub cancelled_by_display_name: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[schema(required = true)]
    pub rrule: Option<String>,
    #[schema(required = true)]
    pub series_id: Option<String>,
    #[schema(required = true)]
    pub recurrence_instance_start: Option<String>,
    /// Minutes before each occurrence that its reminder fires; null for no reminder. Occurrences and
    /// exception rows carry their series master's value.
    #[schema(required = true)]
    pub reminder_minutes: Option<i32>,
}

impl From<CalendarEvent> for EventResponse {
    fn from(e: CalendarEvent) -> Self {
        Self {
            id: e.id.to_string(),
            organizer_id: e.organizer_id.to_string(),
            organizer_display_name: e.organizer_display_name,
            layer: e.layer,
            team_id: e.team_id.map(|id| id.to_string()),
            kind: e.kind,
            show_as: e.show_as,
            visibility: e.visibility,
            title: e.title,
            description: e.description,
            location: e.location,
            color: e.color,
            room_id: e.room_id.map(|id| id.to_string()),
            conference: e.conference,
            agenda_doc_id: e.agenda_doc_id.map(|id| id.to_string()),
            is_all_day: e.is_all_day,
            start_local: e.start_local,
            time_zone: e.time_zone,
            duration_minutes: e.duration_minutes,
            start_at: e.start_at,
            end_at: e.end_at,
            start_on: e.start_on,
            end_on: e.end_on,
            attendees: e
                .attendees
                .into_iter()
                .map(|a| EventAttendeeResponse {
                    user_id: a.user_id.to_string(),
                    display_name: a.display_name,
                    rsvp: a.rsvp,
                    proposed_start_at: a.proposed_start_at,
                    proposed_end_at: a.proposed_end_at,
                })
                .collect(),
            cancelled_at: e.cancelled_at,
            cancelled_by_id: e.cancelled_by_id.map(|id| id.to_string()),
            cancelled_by_display_name: e.cancelled_by_display_name,
            created_at: e.created_at,
            updated_at: e.updated_at,
            rrule: e.rrule,
            series_id: e.series_id.map(|id| id.to_string()),
            recurrence_instance_start: e.recurrence_instance_start,
            reminder_minutes: e.reminder_minutes,
        }
    }
}

/// A page of calendar events.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EventPageResponse {
    pub data: Vec<EventResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

/// Request body to create a calendar event.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateEventRequest {
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = String)]
    pub title: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub layer: Option<Option<String>>,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub kind: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub show_as: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub visibility: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub location: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub color: Option<Option<String>>,
    #[serde(default)]
    pub room_id: Option<String>,
    #[serde(default)]
    pub agenda_doc_id: Option<String>,
    #[serde(default)]
    pub conference: Option<Value>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<Vec<String>>, required = false)]
    pub attendee_ids: Option<Option<Vec<String>>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<bool>, required = false)]
    pub is_all_day: Option<Option<bool>>,
    #[serde(default)]
    pub start_local: Option<String>,
    #[serde(default)]
    pub time_zone: Option<String>,
    #[serde(default)]
    pub duration_minutes: Option<i64>,
    #[serde(default)]
    pub start_on: Option<String>,
    #[serde(default)]
    pub end_on: Option<String>,
    #[serde(default)]
    pub rrule: Option<String>,
    /// Minutes before each occurrence that its reminder fires (0 to 40320); null or absent for none.
    #[serde(default)]
    pub reminder_minutes: Option<i64>,
}

/// Partial update to a calendar event.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchEventRequest {
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub title: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub layer: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub team_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub kind: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub show_as: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub visibility: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub location: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub color: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub room_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub agenda_doc_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<Value>, required = false)]
    pub conference: Option<Option<Value>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<Vec<String>>, required = false)]
    pub attendee_ids: Option<Option<Vec<String>>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<bool>, required = false)]
    pub is_all_day: Option<Option<bool>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub start_local: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub time_zone: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<i64>, required = false)]
    pub duration_minutes: Option<Option<i64>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub start_on: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub end_on: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub rrule: Option<Option<String>>,
    /// Minutes before each occurrence that its reminder fires (0 to 40320), or null for none. A whole
    /// series setting: rejected with `editScope: "this"` and on an exception id.
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<i64>, required = false)]
    pub reminder_minutes: Option<Option<i64>>,
    /// Which part of a recurring series to edit: "this", "following", or "all".
    #[serde(default)]
    pub edit_scope: Option<String>,
    /// RFC 3339 instant equal to the occurrence's instance key (the occurrence start instant for
    /// timed series, or its startOn date at 00:00:00.000Z for all-day series, never a
    /// zone-projected time).
    #[serde(default)]
    pub instance_start: Option<String>,
}

/// Inspects raw JSON for guest restrictions. Create runs it before deserialization, so a
/// booking attempt is refused before any field is read. Update runs it only when the path
/// id or body cannot be read at all (the pinned 403-before-400 ordering). A readable patch
/// goes to the service, where the booking part is judged before validation, so a new room
/// answers 403 with one audit row even when another field is invalid, while an invalid
/// field without a booking request stays 400; the rest is judged once against stored values.
async fn guard_guest_event_json(
    state: &OrgState,
    caller: &Caller,
    val: &Value,
    operation: &str,
) -> Result<(), Response> {
    if !caller.is_guest() {
        return Ok(());
    }
    let Some(obj) = val.as_object() else {
        return Ok(());
    };

    let room_val = obj.get("roomId").filter(|v| !v.is_null());
    let is_rooms_layer = obj.get("layer").and_then(Value::as_str) == Some("rooms");
    if room_val.is_some() || is_rooms_layer {
        let audit_room_id = room_val
            .and_then(Value::as_str)
            .and_then(|s| Uuid::parse_str(s).ok())
            .filter(|id| !id.is_nil());
        let rooms = RoomService::new(state.pool().clone());
        if let Err(err) = rooms
            .record_guest_blocked(caller, audit_room_id, operation)
            .await
        {
            return Err(ApiError::from(err).into_response());
        }
        return Err(ApiError::new(ErrorCode::PermissionDenied).into_response());
    }

    let is_team_layer = obj.get("layer").and_then(Value::as_str) == Some("team");
    let has_team_id = obj.get("teamId").is_some_and(|v| !v.is_null());
    if is_team_layer || has_team_id {
        return Err(ApiError::new(ErrorCode::PermissionDenied).into_response());
    }

    if let Some(arr) = obj.get("attendeeIds").and_then(Value::as_array) {
        let self_id = caller.user_id.to_string();
        if arr.iter().any(|item| item.as_str() != Some(&self_id)) {
            return Err(ApiError::new(ErrorCode::PermissionDenied).into_response());
        }
    }

    Ok(())
}

/// Lists calendar events overlapping `[fromAt, toAt)`; cancelled events only with
/// `includeCancelled=true`, and then only for their organizer and attendees.
#[utoipa::path(
    get,
    path = "/v1/calendar/events",
    params(
        ("fromAt" = String, Query, description = "Window start (RFC 3339 instant)"),
        ("toAt" = String, Query, description = "Window end (RFC 3339 instant, max 93 days)"),
        ("limit" = Option<u32>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
        ("includeCancelled" = Option<bool>, Query, description = "Include cancelled events the caller organizes or attends (true or false, default false)"),
    ),
    responses(
        (status = 200, description = "Page of calendar events", body = EventPageResponse),
        (status = 400, description = "Invalid query parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_events(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let from_raw = query_param(&uri, "fromAt");
    let to_raw = query_param(&uri, "toAt");
    let limit_raw = query_param(&uri, "limit");
    let cursor_raw = query_param(&uri, "cursor");
    let include_cancelled_raw = query_param(&uri, "includeCancelled");

    let query = match ListEventsQuery::parse_with_include_cancelled(
        from_raw.as_deref(),
        to_raw.as_deref(),
        limit_raw.as_deref(),
        cursor_raw.as_deref(),
        include_cancelled_raw.as_deref(),
    ) {
        Ok(q) => q,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let service = state.event_service();
    match service.list(&caller, query).await {
        Ok(page) => (
            StatusCode::OK,
            Json(EventPageResponse {
                data: page.data.into_iter().map(EventResponse::from).collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Creates a single calendar event.
#[utoipa::path(
    post,
    path = "/v1/calendar/events",
    params(
        ("Idempotency-Key" = Option<String>, Header, description = "Optional; 1-128 chars of [A-Za-z0-9._-], not starting with sys.. Repeating a key with the same request returns the first event"),
    ),
    request_body = CreateEventRequest,
    responses(
        (status = 201, description = "Created calendar event", body = EventResponse),
        (status = 400, description = "Validation error", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Permission denied", body = ErrorEnvelope),
        (status = 409, description = "Archived room, room booking conflict, or Idempotency-Key reused with a different request", body = ErrorEnvelope),
        (status = 404, description = "Created event/team was deleted before idempotent replay", body = ErrorEnvelope),
        (status = 503, description = "Commit outcome unknown or storage temporarily unavailable; safe to retry with the same Idempotency-Key", body = ErrorEnvelope),
        (status = 413, description = "Body exceeds 32 KiB", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_event(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let bytes = match super::read_body_with_limit(body, MAX_EVENTS_BODY_BYTES).await {
        Ok(b) => b,
        Err(err) => return err.into_response(),
    };
    let val = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    if let Err(resp) = guard_guest_event_json(&state, &caller, &val, "event_create").await {
        return resp;
    }

    let req: CreateEventRequest = match deserialize_value(val) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    let idempotency_header = extract_idempotency_header(&headers);
    let (input, null_errors) = normalize_create_request(req);
    let mut combined = null_errors;
    if let Err(ContactsError::Invalid(domain_errs)) = validate_create_event(caller.user_id, &input)
    {
        for err in domain_errs {
            if !combined.iter().any(|e| e.field == err.field) {
                combined.push(err);
            }
        }
    }
    let _ = validate_optional_idempotency_header(idempotency_header, &mut combined);
    if !combined.is_empty() {
        return ApiError::invalid(combined).into_response();
    }

    let service = state.event_service();
    match service
        .create_with_key(&caller, input, idempotency_header)
        .await
    {
        Ok(ev) => (StatusCode::CREATED, Json(EventResponse::from(ev))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Reads one calendar event (including cancelled) if visible to the caller.
#[utoipa::path(
    get,
    path = "/v1/calendar/events/{eventId}",
    params(("eventId" = String, Path, description = "Calendar event id")),
    responses(
        (status = 200, description = "Calendar event", body = EventResponse),
        (status = 400, description = "Invalid event id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Calendar event not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_event(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let raw_id = super::raw_segment(&uri, "/v1/calendar/events/");
    let event_id = match parse_path_uuid("eventId", raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let service = state.event_service();
    match service.get(&caller, event_id).await {
        Ok(ev) => (StatusCode::OK, Json(EventResponse::from(ev))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Partially updates a calendar event (organizer only).
#[utoipa::path(
    patch,
    path = "/v1/calendar/events/{eventId}",
    params(("eventId" = String, Path, description = "Calendar event id")),
    request_body = PatchEventRequest,
    responses(
        (status = 200, description = "Updated calendar event", body = EventResponse),
        (status = 400, description = "Validation error", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Permission denied", body = ErrorEnvelope),
        (status = 404, description = "Calendar event not found", body = ErrorEnvelope),
        (status = 409, description = "Cancelled event, archived room, or booking conflict", body = ErrorEnvelope),
        (status = 413, description = "Body exceeds 32 KiB", body = ErrorEnvelope),
    )
)]
pub(crate) async fn patch_event(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let bytes = match super::read_body_with_limit(body, MAX_EVENTS_BODY_BYTES).await {
        Ok(b) => b,
        Err(err) => return err.into_response(),
    };
    let val = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let raw_id = super::raw_segment(&uri, "/v1/calendar/events/");
    let path_result = parse_path_uuid("eventId", raw_id);
    let req_result = deserialize_value::<PatchEventRequest>(val.clone());
    let (event_id, req) = match (path_result, req_result) {
        (Ok(event_id), Ok(req)) => (event_id, req),
        (Err(err), _) => {
            if let Err(resp) = guard_guest_event_json(&state, &caller, &val, "event_update").await {
                return resp;
            }
            return ApiError::from(err).into_response();
        }
        (_, Err(err)) => {
            if let Err(resp) = guard_guest_event_json(&state, &caller, &val, "event_update").await {
                return resp;
            }
            return err.into_response();
        }
    };

    let service = state.event_service();
    match service.update(&caller, event_id, req.into()).await {
        Ok(ev) => (StatusCode::OK, Json(EventResponse::from(ev))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Cancels a calendar event (organizer only, idempotent).
#[utoipa::path(
    delete,
    path = "/v1/calendar/events/{eventId}",
    params(
        ("eventId" = String, Path, description = "Calendar event id"),
        ("editScope" = Option<String>, Query, description = "Which part of a recurring series to cancel: \"this\", \"following\", or \"all\""),
        ("instanceStart" = Option<String>, Query, description = "RFC 3339 instant equal to the occurrence's instance key (start instant for timed series, or startOn at 00:00:00.000Z for all-day series, never zone-projected)"),
    ),
    responses(
        (status = 204, description = "Calendar event cancelled"),
        (status = 400, description = "Invalid event id or recurrence scope", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only the organizer can cancel", body = ErrorEnvelope),
        (status = 404, description = "Calendar event not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn delete_event(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let raw_id = super::raw_segment(&uri, "/v1/calendar/events/");
    let event_id = match parse_path_uuid("eventId", raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let target = EditTarget {
        edit_scope: query_param(&uri, "editScope"),
        instance_start: query_param(&uri, "instanceStart"),
    };

    let service = state.event_service();
    match service.cancel_scoped(&caller, event_id, target).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes a cancelled event from the caller's own calendar (idempotent).
#[utoipa::path(
    post,
    path = "/v1/calendar/events/{eventId}/remove-from-calendar",
    params(("eventId" = String, Path, description = "Calendar event id")),
    responses(
        (status = 204, description = "Calendar event removed from the caller's calendar"),
        (status = 400, description = "Invalid event id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Calendar event not found", body = ErrorEnvelope),
        (status = 409, description = "Calendar event is not cancelled", body = ErrorEnvelope),
    )
)]
pub(crate) async fn remove_from_calendar(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let raw_id = super::raw_segment(&uri, "/v1/calendar/events/");
    let event_id = match parse_path_uuid("eventId", raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let service = state.event_service();
    match service.remove_from_calendar(&caller, event_id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn normalize_create_request(req: CreateEventRequest) -> (CreateEvent, Vec<FieldError>) {
    let mut errors = Vec::new();
    let title = match req.title {
        Some(Some(t)) => t,
        Some(None) => {
            errors.push(field_err("/title", "invalid", "Title cannot be null."));
            String::new()
        }
        None => {
            errors.push(field_err("/title", "required", "Title is required."));
            String::new()
        }
    };

    let layer = non_null_opt(req.layer, "/layer", "Layer cannot be null.", &mut errors);
    let kind = non_null_opt(req.kind, "/kind", "Kind cannot be null.", &mut errors);
    let show_as = non_null_opt(
        req.show_as,
        "/showAs",
        "showAs cannot be null.",
        &mut errors,
    );
    let visibility = non_null_opt(
        req.visibility,
        "/visibility",
        "Visibility cannot be null.",
        &mut errors,
    );
    let description = non_null_opt(
        req.description,
        "/description",
        "Description cannot be null.",
        &mut errors,
    );
    let location = non_null_opt(
        req.location,
        "/location",
        "Location cannot be null.",
        &mut errors,
    );
    let color = non_null_opt(req.color, "/color", "Color cannot be null.", &mut errors);
    let attendee_ids = non_null_opt(
        req.attendee_ids,
        "/attendeeIds",
        "attendeeIds cannot be null.",
        &mut errors,
    );
    let is_all_day = non_null_opt(
        req.is_all_day,
        "/isAllDay",
        "isAllDay cannot be null.",
        &mut errors,
    );

    let input = CreateEvent {
        title,
        layer,
        team_id: req.team_id,
        kind,
        show_as,
        visibility,
        description,
        location,
        color,
        room_id: req.room_id,
        agenda_doc_id: req.agenda_doc_id,
        conference: req.conference,
        attendee_ids,
        is_all_day,
        start_local: req.start_local,
        time_zone: req.time_zone,
        duration_minutes: req.duration_minutes,
        start_on: req.start_on,
        end_on: req.end_on,
        rrule: req.rrule,
        reminder_minutes: req.reminder_minutes,
    };
    (input, errors)
}

fn non_null_opt<T>(
    raw: Option<Option<T>>,
    field: &str,
    message: &str,
    errors: &mut Vec<FieldError>,
) -> Option<T> {
    match raw {
        None => None,
        Some(None) => {
            errors.push(field_err(field, "invalid", message));
            None
        }
        Some(Some(v)) => Some(v),
    }
}

impl From<PatchEventRequest> for UpdateEvent {
    fn from(r: PatchEventRequest) -> Self {
        Self {
            title: r.title,
            layer: r.layer,
            team_id: r.team_id,
            kind: r.kind,
            show_as: r.show_as,
            visibility: r.visibility,
            description: r.description,
            location: r.location,
            color: r.color,
            room_id: r.room_id,
            agenda_doc_id: r.agenda_doc_id,
            conference: r.conference,
            attendee_ids: r.attendee_ids,
            is_all_day: r.is_all_day,
            start_local: r.start_local,
            time_zone: r.time_zone,
            duration_minutes: r.duration_minutes,
            start_on: r.start_on,
            end_on: r.end_on,
            rrule: r.rrule,
            reminder_minutes: r.reminder_minutes,
            edit_scope: r.edit_scope,
            instance_start: r.instance_start,
        }
    }
}

fn field_err(field: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn router_builds_without_conflicts() {
        let _router = super::router();
    }
}
