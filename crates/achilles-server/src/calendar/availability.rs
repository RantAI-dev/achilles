//! Profile-card availability endpoint under `/v1/calendar/availability/{userId}`.

use std::sync::Arc;

use achilles_calendar::AvailabilityService;
use achilles_contacts::teams::parse_path_uuid;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::extract::State;
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::Serialize;

use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(user_availability),
    components(schemas(UserAvailabilityResponse,))
)]
pub(super) struct AvailabilityDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/calendar/availability",
            axum::routing::any(availability_not_found),
        )
        .route(
            "/v1/calendar/availability/",
            axum::routing::any(availability_not_found),
        )
        .route(
            "/v1/calendar/availability/{userId}",
            axum::routing::get(user_availability).fallback(availability_method_not_allowed),
        )
        .route(
            "/v1/calendar/availability/{userId}/",
            axum::routing::any(availability_not_found),
        )
        .route(
            "/v1/calendar/availability/{userId}/{*rest}",
            axum::routing::any(availability_not_found),
        )
}

async fn availability_method_not_allowed(OrgCaller(caller): OrgCaller) -> Response {
    if caller.is_guest() {
        return ApiError::new(ErrorCode::PermissionDenied).into_response();
    }
    ApiError::new(ErrorCode::MethodNotAllowed).into_response()
}

async fn availability_not_found(OrgCaller(caller): OrgCaller) -> Response {
    if caller.is_guest() {
        return ApiError::new(ErrorCode::PermissionDenied).into_response();
    }
    ApiError::new(ErrorCode::NotFound).into_response()
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UserAvailabilityResponse {
    pub user_id: String,
    pub status: String,
}

/// Returns one user's current availability (`available`, `in_meeting`, `busy`, `ooo`, or
/// `unknown`). Guests are rejected before reading the path parameter.
#[utoipa::path(
    get,
    path = "/v1/calendar/availability/{userId}",
    params(("userId" = String, Path, description = "Target user id")),
    responses(
        (status = 200, description = "Current availability status", body = UserAvailabilityResponse),
        (status = 400, description = "Invalid user id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot read availability", body = ErrorEnvelope),
    )
)]
pub(crate) async fn user_availability(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    if caller.is_guest() {
        return ApiError::new(ErrorCode::PermissionDenied).into_response();
    }

    let raw_id = super::raw_segment(&uri, "/v1/calendar/availability/");
    let user_id = match parse_path_uuid("userId", raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let service = AvailabilityService::new(state.pool().clone(), Arc::clone(state.live_meetings()));
    match service.status(&caller, user_id).await {
        Ok(status) => (
            StatusCode::OK,
            Json(UserAvailabilityResponse {
                user_id: user_id.to_string(),
                status: status.as_str().to_owned(),
            }),
        )
            .into_response(),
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
