//! RSVP and propose-time endpoints under `/v1/calendar/events/{eventId}/rsvp` and
//! `/v1/calendar/events/{eventId}/propose-time`.

use achilles_calendar::{ProposeTime, RsvpResponse as DomainRsvpResponse, SetRsvp};
use achilles_contacts::teams::parse_path_uuid;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::chat::{deserialize_value, parse_json_value};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(post_rsvp, post_propose_time),
    components(schemas(RsvpRequest, ProposeTimeRequest, RsvpResponse))
)]
pub(super) struct RsvpDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/calendar/events/{eventId}/rsvp",
            axum::routing::post(post_rsvp).fallback(method_not_allowed),
        )
        .route(
            "/v1/calendar/events/{eventId}/propose-time",
            axum::routing::post(post_propose_time).fallback(method_not_allowed),
        )
}

async fn method_not_allowed(OrgCaller(_caller): OrgCaller) -> Response {
    ApiError::new(ErrorCode::MethodNotAllowed).into_response()
}

/// Request body for `POST /v1/calendar/events/{eventId}/rsvp`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RsvpRequest {
    pub rsvp: String,
    #[serde(default)]
    pub instance_start: Option<String>,
}

/// Request body for `POST /v1/calendar/events/{eventId}/propose-time`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProposeTimeRequest {
    pub start_at: String,
    pub end_at: String,
    #[serde(default)]
    pub instance_start: Option<String>,
}

/// Response for `POST /v1/calendar/events/{eventId}/rsvp` and `.../propose-time`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RsvpResponse {
    pub event_id: String,
    #[schema(required = true)]
    pub instance_start: Option<String>,
    pub user_id: String,
    pub rsvp: String,
    #[schema(required = true)]
    pub proposed_start_at: Option<String>,
    #[schema(required = true)]
    pub proposed_end_at: Option<String>,
}

impl From<DomainRsvpResponse> for RsvpResponse {
    fn from(r: DomainRsvpResponse) -> Self {
        Self {
            event_id: r.event_id.to_string(),
            instance_start: r.instance_start,
            user_id: r.user_id.to_string(),
            rsvp: r.rsvp,
            proposed_start_at: r.proposed_start_at,
            proposed_end_at: r.proposed_end_at,
        }
    }
}

/// Sets an attendee's RSVP answer for an event, series, occurrence, or exception row.
#[utoipa::path(
    post,
    path = "/v1/calendar/events/{eventId}/rsvp",
    params(("eventId" = String, Path, description = "Event UUID")),
    request_body = RsvpRequest,
    responses(
        (status = 200, description = "Updated RSVP state", body = RsvpResponse),
        (status = 400, description = "Validation error", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not an attendee", body = ErrorEnvelope),
        (status = 404, description = "Event not found or not visible", body = ErrorEnvelope),
        (status = 409, description = "Organizer cannot RSVP, or event/occurrence is cancelled", body = ErrorEnvelope),
        (status = 413, description = "Body exceeds 16 KiB", body = ErrorEnvelope),
    )
)]
pub(crate) async fn post_rsvp(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let event_id =
        match parse_path_uuid("eventId", super::raw_segment(&uri, "/v1/calendar/events/")) {
            Ok(id) => id,
            Err(err) => return ApiError::from(err).into_response(),
        };
    let bytes = match super::read_body(body).await {
        Ok(b) => b,
        Err(err) => return err.into_response(),
    };
    let val = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: RsvpRequest = match deserialize_value(val) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    let input = SetRsvp {
        rsvp: req.rsvp,
        instance_start: req.instance_start,
    };
    match state.event_service().rsvp(&caller, event_id, input).await {
        Ok(res) => (StatusCode::OK, Json(RsvpResponse::from(res))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Proposes an alternative time for an event, series, occurrence, or exception row.
#[utoipa::path(
    post,
    path = "/v1/calendar/events/{eventId}/propose-time",
    params(("eventId" = String, Path, description = "Event UUID")),
    request_body = ProposeTimeRequest,
    responses(
        (status = 200, description = "Updated proposal state", body = RsvpResponse),
        (status = 400, description = "Validation error", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller is not an attendee", body = ErrorEnvelope),
        (status = 404, description = "Event not found or not visible", body = ErrorEnvelope),
        (status = 409, description = "Organizer cannot propose time, or event/occurrence is cancelled", body = ErrorEnvelope),
        (status = 413, description = "Body exceeds 16 KiB", body = ErrorEnvelope),
    )
)]
pub(crate) async fn post_propose_time(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let event_id =
        match parse_path_uuid("eventId", super::raw_segment(&uri, "/v1/calendar/events/")) {
            Ok(id) => id,
            Err(err) => return ApiError::from(err).into_response(),
        };
    let bytes = match super::read_body(body).await {
        Ok(b) => b,
        Err(err) => return err.into_response(),
    };
    let val = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: ProposeTimeRequest = match deserialize_value(val) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    let input = ProposeTime {
        start_at: req.start_at,
        end_at: req.end_at,
        instance_start: req.instance_start,
    };
    match state
        .event_service()
        .propose_time(&caller, event_id, input)
        .await
    {
        Ok(res) => (StatusCode::OK, Json(RsvpResponse::from(res))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
