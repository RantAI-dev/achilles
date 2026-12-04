//! The department tree under `/v1/departments*` (W2-7).
//!
//! Contract first: the lead committed these shapes and paths before the build. Slice A replaces
//! every `not_built()` with a call into `achilles_contacts::departments`.

// Slice A reads every field and then deletes this line; `expect` fails the build if it forgets.
#![expect(
    dead_code,
    reason = "W2-7 contract stubs until slice A wires the service"
)]

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::extract::{Path, State};
use axum::http::Uri;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use super::{OrgCaller, OrgState};
use crate::middleware::ErrorEnvelope;

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_departments,
        create_department,
        update_department,
        delete_department
    ),
    components(schemas(
        DepartmentResponse,
        DepartmentPage,
        CreateDepartmentRequest,
        PatchDepartmentRequest,
    ))
)]
pub(crate) struct DepartmentsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/departments",
            get(list_departments).post(create_department),
        )
        .route(
            "/v1/departments/{departmentId}",
            axum::routing::patch(update_department).delete(delete_department),
        )
}

/// One node of the caller's organization department tree.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DepartmentResponse {
    pub id: String,
    pub name: String,
    /// `null` for a root department.
    pub parent_id: Option<String>,
    /// `null` when there is no head, or the head's membership is deactivated.
    pub head_id: Option<String>,
    /// Direct members whose membership is not deactivated (invited members included). Children's
    /// members are not counted.
    pub member_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// A page of departments.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DepartmentPage {
    pub data: Vec<DepartmentResponse>,
    pub next_cursor: Option<String>,
}

/// Request body to create a department.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateDepartmentRequest {
    pub name: String,
    /// Absent or `null` creates a root department.
    pub parent_id: Option<String>,
    pub head_id: Option<String>,
}

/// Request body to update a department. An absent key leaves the field unchanged; `null` makes the
/// department a root (`parentId`) or clears its head (`headId`); `null` on `name` is a `400`.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchDepartmentRequest {
    #[serde(default, deserialize_with = "super::profile::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "super::profile::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub parent_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "super::profile::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub head_id: Option<Option<String>>,
}

fn not_built() -> Response {
    ApiError::new(ErrorCode::Unavailable).into_response()
}

/// Lists the departments of the caller's organization in id order.
#[utoipa::path(
    get,
    path = "/v1/departments",
    params(
        ("limit" = Option<String>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of departments", body = DepartmentPage),
        (status = 400, description = "Invalid limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot view departments", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_departments(
    OrgCaller(_caller): OrgCaller,
    State(_state): State<OrgState>,
    _uri: Uri,
) -> Response {
    not_built()
}

/// Creates a department, as a root or under a parent.
#[utoipa::path(
    post,
    path = "/v1/departments",
    request_body = CreateDepartmentRequest,
    responses(
        (status = 201, description = "Department created", body = DepartmentResponse),
        (status = 400, description = "Invalid name, parent, head, or the tree would be deeper than 10 levels", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can manage departments", body = ErrorEnvelope),
        (status = 409, description = "A sibling has this name, or the organization has 1000 departments", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_department(
    State(_state): State<OrgState>,
    OrgCaller(_caller): OrgCaller,
    Json(_request): Json<CreateDepartmentRequest>,
) -> Response {
    not_built()
}

/// Renames, moves, or changes the head of a department.
#[utoipa::path(
    patch,
    path = "/v1/departments/{departmentId}",
    params(("departmentId" = String, Path, description = "Department id")),
    request_body = PatchDepartmentRequest,
    responses(
        (status = 200, description = "Updated department", body = DepartmentResponse),
        (status = 400, description = "Invalid fields, a cycle, or a tree deeper than 10 levels", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can manage departments", body = ErrorEnvelope),
        (status = 404, description = "Department not found", body = ErrorEnvelope),
        (status = 409, description = "A sibling has this name", body = ErrorEnvelope),
    )
)]
pub(crate) async fn update_department(
    State(_state): State<OrgState>,
    OrgCaller(_caller): OrgCaller,
    Path(_raw_id): Path<String>,
    Json(_request): Json<PatchDepartmentRequest>,
) -> Response {
    not_built()
}

/// Deletes a department that has no child department and no member.
#[utoipa::path(
    delete,
    path = "/v1/departments/{departmentId}",
    params(("departmentId" = String, Path, description = "Department id")),
    responses(
        (status = 204, description = "Department deleted"),
        (status = 400, description = "Invalid department id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can manage departments", body = ErrorEnvelope),
        (status = 404, description = "Department not found", body = ErrorEnvelope),
        (status = 409, description = "The department still has a child department or a member", body = ErrorEnvelope),
    )
)]
pub(crate) async fn delete_department(
    State(_state): State<OrgState>,
    OrgCaller(_caller): OrgCaller,
    Path(_raw_id): Path<String>,
) -> Response {
    not_built()
}
