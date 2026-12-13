//! "Add Achilles Meeting" endpoints under `/v1/calendar/events/{eventId}/conference`.

use achilles_contacts::teams::parse_path_uuid;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::Router;
use axum::extract::State;
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};

use super::events::EventResponse;
use crate::chat::query_param;
use crate::meetings::media_unavailable_error;
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

#[derive(utoipa::OpenApi)]
#[openapi(paths(add_conference, remove_conference, add_occurrence_conference))]
pub(super) struct ConferenceDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/calendar/events/{eventId}/conference",
            axum::routing::post(add_conference)
                .delete(remove_conference)
                .fallback(conference_method_not_allowed),
        )
        .route(
            "/v1/calendar/events/{eventId}/conference/",
            axum::routing::any(conference_not_found),
        )
        .route(
            "/v1/calendar/events/{eventId}/conference/occurrence",
            axum::routing::post(add_occurrence_conference).fallback(conference_method_not_allowed),
        )
        .route(
            "/v1/calendar/events/{eventId}/conference/{*rest}",
            axum::routing::any(conference_not_found),
        )
}

async fn conference_method_not_allowed(OrgCaller(caller): OrgCaller) -> Response {
    if caller.is_guest() {
        return ApiError::new(ErrorCode::PermissionDenied).into_response();
    }
    ApiError::new(ErrorCode::MethodNotAllowed).into_response()
}

async fn conference_not_found(OrgCaller(caller): OrgCaller) -> Response {
    if caller.is_guest() {
        return ApiError::new(ErrorCode::PermissionDenied).into_response();
    }
    ApiError::new(ErrorCode::NotFound).into_response()
}

/// Provisions an Achilles meeting for a single calendar event or series master and links every
/// row in the series to it.
#[utoipa::path(
    post,
    path = "/v1/calendar/events/{eventId}/conference",
    params(("eventId" = String, Path, description = "Target event or series master id")),
    responses(
        (status = 200, description = "Event with Achilles meeting attached", body = EventResponse),
        (status = 400, description = "Invalid eventId, exception row, or ooo event", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests or non-organizers cannot attach a meeting", body = ErrorEnvelope),
        (status = 404, description = "Event not found", body = ErrorEnvelope),
        (status = 409, description = "Cancelled event or concurrent conference change", body = ErrorEnvelope),
        (status = 503, description = "Media plane unavailable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn add_conference(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    if caller.is_guest() {
        return ApiError::new(ErrorCode::PermissionDenied).into_response();
    }
    if !state.conference_available() {
        return media_unavailable_error().into_response();
    }

    let raw_id = super::raw_segment(&uri, "/v1/calendar/events/");
    let event_id = match parse_path_uuid("eventId", raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let service = state.event_service();
    match service.add_conference(&caller, event_id).await {
        Ok(ev) => (StatusCode::OK, axum::Json(EventResponse::from(ev))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes an Achilles meeting link from a single calendar event or series master and ends the
/// underlying meeting.
#[utoipa::path(
    delete,
    path = "/v1/calendar/events/{eventId}/conference",
    params(("eventId" = String, Path, description = "Target event or series master id")),
    responses(
        (status = 204, description = "Meeting link removed"),
        (status = 400, description = "Invalid eventId, exception row, or ooo event", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only the organizer can remove a meeting", body = ErrorEnvelope),
        (status = 404, description = "Event not found", body = ErrorEnvelope),
        (status = 409, description = "Cancelled event", body = ErrorEnvelope),
        (status = 503, description = "Media plane unavailable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn remove_conference(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    if caller.is_guest() {
        // A guest may take the meeting off an event they organize, as with PATCH; every
        // other id keeps the plain refusal, so the answer names nothing.
        let raw_id = super::raw_segment(&uri, "/v1/calendar/events/");
        let organizes = match parse_path_uuid("eventId", raw_id) {
            Ok(event_id) => match state.event_service().organizes(&caller, event_id).await {
                Ok(found) => found,
                Err(err) => return ApiError::from(err).into_response(),
            },
            Err(_) => false,
        };
        if !organizes {
            return ApiError::new(ErrorCode::PermissionDenied).into_response();
        }
    }
    if !state.conference_available() {
        return media_unavailable_error().into_response();
    }

    let raw_id = super::raw_segment(&uri, "/v1/calendar/events/");
    let event_id = match parse_path_uuid("eventId", raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let service = state.event_service();
    match service.remove_conference(&caller, event_id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Turns the Achilles meeting on for one occurrence of a series: an own meeting for that
/// occurrence, or the series meeting's link back when the series already has one.
#[utoipa::path(
    post,
    path = "/v1/calendar/events/{eventId}/conference/occurrence",
    params(
        ("eventId" = String, Path, description = "Series master id"),
        ("instanceStart" = Option<String>, Query, description = "RFC 3339 instant equal to the occurrence's instance key"),
    ),
    responses(
        (status = 200, description = "Occurrence with Achilles meeting attached", body = EventResponse),
        (status = 400, description = "Invalid eventId, missing or off-rule instanceStart, or ooo occurrence", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests or non-organizers cannot attach a meeting", body = ErrorEnvelope),
        (status = 404, description = "Event not found", body = ErrorEnvelope),
        (status = 409, description = "Cancelled series or occurrence", body = ErrorEnvelope),
        (status = 503, description = "Media plane unavailable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn add_occurrence_conference(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    if caller.is_guest() {
        return ApiError::new(ErrorCode::PermissionDenied).into_response();
    }
    if !state.conference_available() {
        return media_unavailable_error().into_response();
    }

    let raw_id = super::raw_segment(&uri, "/v1/calendar/events/");
    let event_id = match parse_path_uuid("eventId", raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let service = state.event_service();
    let instance_start = query_param(&uri, "instanceStart");
    match service
        .add_occurrence_conference(&caller, event_id, instance_start.as_deref())
        .await
    {
        Ok(ev) => (StatusCode::OK, axum::Json(EventResponse::from(ev))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn router_builds_without_conflicts() {
        let _router = super::router();
    }
}
