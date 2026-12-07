//! Free/busy endpoint under `/v1/calendar/free-busy`.

use achilles_calendar::{BusyRow, EventService, FreeBusyEntry, FreeBusyRequest};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::chat::{deserialize_value, parse_json_value};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(free_busy),
    components(schemas(
        FreeBusyRequestBody,
        FreeBusyResponse,
        FreeBusyUserEntryResponse,
        BusyRowResponse,
    ))
)]
pub(super) struct FreeBusyDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/calendar/free-busy",
            axum::routing::post(free_busy).fallback(free_busy_method_not_allowed),
        )
        .route(
            "/v1/calendar/free-busy/",
            axum::routing::any(free_busy_not_found),
        )
        .route(
            "/v1/calendar/free-busy/{*rest}",
            axum::routing::any(free_busy_not_found),
        )
}

async fn free_busy_method_not_allowed(OrgCaller(caller): OrgCaller) -> Response {
    if caller.is_guest() {
        return ApiError::new(ErrorCode::PermissionDenied).into_response();
    }
    ApiError::new(ErrorCode::MethodNotAllowed).into_response()
}

async fn free_busy_not_found(OrgCaller(caller): OrgCaller) -> Response {
    if caller.is_guest() {
        return ApiError::new(ErrorCode::PermissionDenied).into_response();
    }
    ApiError::new(ErrorCode::NotFound).into_response()
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FreeBusyRequestBody {
    pub user_ids: Vec<String>,
    pub from_at: String,
    pub to_at: String,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BusyRowResponse {
    pub start_at: String,
    pub end_at: String,
    pub show_as: String,
    pub owner_id: String,
    pub owner_display_name: String,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FreeBusyUserEntryResponse {
    pub user_id: String,
    pub visibility: String,
    pub busy: Vec<BusyRowResponse>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FreeBusyResponse {
    pub data: Vec<FreeBusyUserEntryResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<FreeBusyEntry> for FreeBusyUserEntryResponse {
    fn from(e: FreeBusyEntry) -> Self {
        Self {
            user_id: e.user_id.to_string(),
            visibility: e.visibility.to_owned(),
            busy: e
                .busy
                .into_iter()
                .map(|r: BusyRow| BusyRowResponse {
                    start_at: r.start_at,
                    end_at: r.end_at,
                    show_as: r.show_as,
                    owner_id: r.owner_id.to_string(),
                    owner_display_name: r.owner_display_name,
                })
                .collect(),
        }
    }
}

/// Returns masked free/busy blocks for 1..=50 user ids. Guests are rejected before reading input.
#[utoipa::path(
    post,
    path = "/v1/calendar/free-busy",
    request_body = FreeBusyRequestBody,
    responses(
        (status = 200, description = "Free/busy blocks per requested user", body = FreeBusyResponse),
        (status = 400, description = "Validation error", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot read free/busy", body = ErrorEnvelope),
    )
)]
pub(crate) async fn free_busy(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if caller.is_guest() {
        return ApiError::new(ErrorCode::PermissionDenied).into_response();
    }

    let bytes = match super::read_body(body).await {
        Ok(b) => b,
        Err(err) => return err.into_response(),
    };
    let val = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: FreeBusyRequestBody = match deserialize_value(val) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    let service = EventService::new(state.pool().clone());
    match service
        .free_busy(
            &caller,
            FreeBusyRequest {
                user_ids: req.user_ids,
                from_at: req.from_at,
                to_at: req.to_at,
            },
        )
        .await
    {
        Ok(entries) => (
            StatusCode::OK,
            Json(FreeBusyResponse {
                data: entries
                    .into_iter()
                    .map(FreeBusyUserEntryResponse::from)
                    .collect(),
                next_cursor: None,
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
