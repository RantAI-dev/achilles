//! Organization holiday endpoints under `/v1/calendar/holidays`.

use achilles_calendar::{CreateHoliday, Holiday, HolidayService, ListHolidaysQuery, UpdateHoliday};
use achilles_contacts::teams::parse_path_uuid;
use achilles_core::error::ApiError;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::chat::{deserialize_value, parse_json_value, query_param};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(list_holidays, create_holiday, patch_holiday, delete_holiday),
    components(schemas(
        HolidayResponse,
        HolidayPageResponse,
        CreateHolidayRequest,
        PatchHolidayRequest,
    ))
)]
pub(super) struct HolidaysDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/calendar/holidays",
            axum::routing::get(list_holidays).post(create_holiday),
        )
        .route(
            "/v1/calendar/holidays/{holidayId}",
            axum::routing::patch(patch_holiday).delete(delete_holiday),
        )
}

/// One organization holiday.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HolidayResponse {
    pub id: String,
    pub occurs_on: String,
    pub name: String,
    #[schema(value_type = String, example = "public")]
    pub kind: String,
    pub created_at: String,
    pub updated_at: String,
}

impl From<Holiday> for HolidayResponse {
    fn from(h: Holiday) -> Self {
        Self {
            id: h.id.to_string(),
            occurs_on: h.occurs_on,
            name: h.name,
            kind: h.kind,
            created_at: h.created_at,
            updated_at: h.updated_at,
        }
    }
}

/// A page of holidays.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HolidayPageResponse {
    pub data: Vec<HolidayResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

/// Request body to create a holiday.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateHolidayRequest {
    pub occurs_on: String,
    pub name: String,
    #[schema(value_type = String, example = "public")]
    pub kind: String,
}

/// Partial update to a holiday.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchHolidayRequest {
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub occurs_on: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub kind: Option<Option<String>>,
}

/// Lists organization holidays ordered by `occursOn` then `id`.
#[utoipa::path(
    get,
    path = "/v1/calendar/holidays",
    params(
        ("fromOn" = Option<String>, Query, description = "Inclusive start date (YYYY-MM-DD)"),
        ("toOn" = Option<String>, Query, description = "Inclusive end date (YYYY-MM-DD)"),
        ("limit" = Option<u32>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of holidays", body = HolidayPageResponse),
        (status = 400, description = "Invalid query parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_holidays(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let from_on = query_param(&uri, "fromOn");
    let to_on = query_param(&uri, "toOn");
    let limit = query_param(&uri, "limit");
    let cursor = query_param(&uri, "cursor");

    let query = match ListHolidaysQuery::parse(
        from_on.as_deref(),
        to_on.as_deref(),
        limit.as_deref(),
        cursor.as_deref(),
    ) {
        Ok(q) => q,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let service = HolidayService::new(state.pool().clone());
    match service.list(&caller, query).await {
        Ok(page) => (
            StatusCode::OK,
            Json(HolidayPageResponse {
                data: page.data.into_iter().map(HolidayResponse::from).collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Creates a holiday in the caller's organization.
#[utoipa::path(
    post,
    path = "/v1/calendar/holidays",
    request_body = CreateHolidayRequest,
    responses(
        (status = 201, description = "Created holiday", body = HolidayResponse),
        (status = 400, description = "Invalid field", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can create holidays", body = ErrorEnvelope),
        (status = 409, description = "A holiday already exists on that date", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_holiday(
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
    let request: CreateHolidayRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    let service = HolidayService::new(state.pool().clone());
    match service
        .create(
            &caller,
            CreateHoliday {
                occurs_on: request.occurs_on,
                name: request.name,
                kind: request.kind,
            },
        )
        .await
    {
        Ok(holiday) => (StatusCode::CREATED, Json(HolidayResponse::from(holiday))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Partially updates a holiday in the caller's organization.
#[utoipa::path(
    patch,
    path = "/v1/calendar/holidays/{holidayId}",
    params(("holidayId" = String, Path, description = "Holiday id")),
    request_body = PatchHolidayRequest,
    responses(
        (status = 200, description = "Updated holiday", body = HolidayResponse),
        (status = 400, description = "Invalid field or path id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can update holidays", body = ErrorEnvelope),
        (status = 404, description = "Holiday not found in the caller's organization", body = ErrorEnvelope),
        (status = 409, description = "A holiday already exists on that date", body = ErrorEnvelope),
    )
)]
pub(crate) async fn patch_holiday(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(err) = caller.require_org_admin() {
        return ApiError::from(err).into_response();
    }
    let holiday_id = match parse_path_uuid(
        "holidayId",
        super::raw_segment(&uri, "/v1/calendar/holidays/"),
    ) {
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
    let request: PatchHolidayRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };
    let service = HolidayService::new(state.pool().clone());
    match service
        .update(
            &caller,
            holiday_id,
            UpdateHoliday {
                occurs_on: request.occurs_on,
                name: request.name,
                kind: request.kind,
            },
        )
        .await
    {
        Ok(holiday) => (StatusCode::OK, Json(HolidayResponse::from(holiday))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Deletes a holiday in the caller's organization.
#[utoipa::path(
    delete,
    path = "/v1/calendar/holidays/{holidayId}",
    params(("holidayId" = String, Path, description = "Holiday id")),
    responses(
        (status = 204, description = "Holiday deleted"),
        (status = 400, description = "Invalid path id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can delete holidays", body = ErrorEnvelope),
        (status = 404, description = "Holiday not found in the caller's organization", body = ErrorEnvelope),
    )
)]
pub(crate) async fn delete_holiday(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    if let Err(err) = caller.require_org_admin() {
        return ApiError::from(err).into_response();
    }
    let holiday_id = match parse_path_uuid(
        "holidayId",
        super::raw_segment(&uri, "/v1/calendar/holidays/"),
    ) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = HolidayService::new(state.pool().clone());
    match service.delete(&caller, holiday_id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
