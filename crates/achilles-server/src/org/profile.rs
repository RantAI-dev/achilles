//! A member's directory profile under `PATCH /v1/admin/users/{userId}/profile` (W2-7).

use achilles_contacts::profile::{
    ProfileService, UpdateMemberProfile, WorkingHours as DomainWorkingHours,
};
use achilles_contacts::teams::parse_path_uuid;
use achilles_core::error::ApiError;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::{Deserialize, Deserializer, Serialize};

use super::directory::DirectoryEntryResponse;
use super::{OrgCaller, OrgState};
use crate::middleware::ErrorEnvelope;

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(update_member_profile),
    components(schemas(PatchMemberProfileRequest, WorkingHours))
)]
pub(crate) struct ProfileDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new().route(
        "/v1/admin/users/{userId}/profile",
        axum::routing::patch(update_member_profile),
    )
}

/// The days and local hours a member works, in their own time zone.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WorkingHours {
    /// ISO weekdays, 1 = Monday to 7 = Sunday: non-empty, no duplicates, returned ascending.
    pub days: Vec<u8>,
    /// `HH:MM`, 00:00 to 23:59.
    pub start: String,
    /// `HH:MM`, 00:01 to 23:59, or `24:00`; later than `start`.
    pub end: String,
}

impl From<DomainWorkingHours> for WorkingHours {
    fn from(wh: DomainWorkingHours) -> Self {
        Self {
            days: wh.days,
            start: wh.start,
            end: wh.end,
        }
    }
}

impl From<WorkingHours> for DomainWorkingHours {
    fn from(wh: WorkingHours) -> Self {
        Self {
            days: wh.days,
            start: wh.start,
            end: wh.end,
        }
    }
}

/// Request body to change a member's profile. An absent key leaves the field unchanged; `null`
/// clears it (`jobTitle` is cleared with `""`, and `null` on it is a `400`).
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchMemberProfileRequest {
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub department_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub job_title: Option<Option<String>>,
    /// An IANA time zone name, exactly as listed in `crates/achilles-contacts/data/time-zones.txt`.
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub time_zone: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<WorkingHours>, required = false)]
    pub working_hours: Option<Option<WorkingHours>>,
}

/// Preserves the difference between an omitted field (`None`) and an explicit `null` (`Some(None)`).
pub(super) fn deserialize_present<'de, T, D>(deserializer: D) -> Result<Option<T>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// Sets a member's department, job title, time zone and working hours.
#[utoipa::path(
    patch,
    path = "/v1/admin/users/{userId}/profile",
    params(("userId" = String, Path, description = "Target user id")),
    request_body = PatchMemberProfileRequest,
    responses(
        (status = 200, description = "The member's updated directory entry", body = DirectoryEntryResponse),
        (status = 400, description = "Invalid field, unknown department, or a guest target", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can change profiles", body = ErrorEnvelope),
        (status = 404, description = "Not a member of the caller's organization", body = ErrorEnvelope),
        (status = 409, description = "The membership is deactivated", body = ErrorEnvelope),
    )
)]
pub(crate) async fn update_member_profile(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_user_id): Path<String>,
    Json(request): Json<PatchMemberProfileRequest>,
) -> Response {
    let target_user_id = match parse_path_uuid("userId", &raw_user_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let input = UpdateMemberProfile {
        department_id: request.department_id,
        job_title: request.job_title,
        time_zone: request.time_zone,
        working_hours: request
            .working_hours
            .map(|opt| opt.map(DomainWorkingHours::from)),
    };
    let service = ProfileService::new(state.pool().clone());
    match service.update(&caller, target_user_id, input).await {
        Ok(entry) => (StatusCode::OK, Json(DirectoryEntryResponse::from(entry))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
