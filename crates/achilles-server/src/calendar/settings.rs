//! Organization calendar settings endpoints under `/v1/calendar/settings`.

use achilles_calendar::{CalendarSettings, SettingsService, UpdateCalendarSettings};
use achilles_contacts::profile::WorkingHours as DomainWorkingHours;
use achilles_core::error::ApiError;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::chat::{deserialize_value, parse_json_value};
use crate::middleware::ErrorEnvelope;
use crate::org::profile::WorkingHours;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(get_calendar_settings, patch_calendar_settings),
    components(schemas(CalendarSettingsResponse, PatchCalendarSettingsRequest))
)]
pub(super) struct SettingsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new().route(
        "/v1/calendar/settings",
        axum::routing::get(get_calendar_settings).patch(patch_calendar_settings),
    )
}

/// Organization calendar settings.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CalendarSettingsResponse {
    pub working_hours: WorkingHours,
    #[schema(value_type = String, example = "monday")]
    pub week_starts_on: String,
    pub default_time_zone: String,
    #[schema(required = true)]
    pub updated_at: Option<String>,
}

impl From<CalendarSettings> for CalendarSettingsResponse {
    fn from(s: CalendarSettings) -> Self {
        Self {
            working_hours: WorkingHours::from(s.working_hours),
            week_starts_on: s.week_starts_on,
            default_time_zone: s.default_time_zone,
            updated_at: s.updated_at,
        }
    }
}

/// Partial update to organization calendar settings.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchCalendarSettingsRequest {
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<WorkingHours>, required = false)]
    pub working_hours: Option<Option<WorkingHours>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub week_starts_on: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub default_time_zone: Option<Option<String>>,
}

/// Reads the organization's calendar settings (or defaults when none are saved).
#[utoipa::path(
    get,
    path = "/v1/calendar/settings",
    responses(
        (status = 200, description = "Calendar settings", body = CalendarSettingsResponse),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_calendar_settings(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
) -> Response {
    let service = SettingsService::new(state.pool().clone());
    match service.get(&caller).await {
        Ok(settings) => (
            StatusCode::OK,
            Json(CalendarSettingsResponse::from(settings)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Partially updates the organization's calendar settings.
#[utoipa::path(
    patch,
    path = "/v1/calendar/settings",
    request_body = PatchCalendarSettingsRequest,
    responses(
        (status = 200, description = "Updated calendar settings", body = CalendarSettingsResponse),
        (status = 400, description = "Invalid request field", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can update calendar settings", body = ErrorEnvelope),
    )
)]
pub(crate) async fn patch_calendar_settings(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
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
    let request: PatchCalendarSettingsRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    let input = UpdateCalendarSettings {
        working_hours: request
            .working_hours
            .map(|opt| opt.map(DomainWorkingHours::from)),
        week_starts_on: request.week_starts_on,
        default_time_zone: request.default_time_zone,
    };
    let service = SettingsService::new(state.pool().clone());
    match service.update(&caller, input).await {
        Ok(settings) => (
            StatusCode::OK,
            Json(CalendarSettingsResponse::from(settings)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
