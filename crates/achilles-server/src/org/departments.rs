//! The department tree under `/v1/departments*` (W2-7).

use achilles_contacts::PageRequest;
use achilles_contacts::appearance::AppearancePatch;
use achilles_contacts::departments::{
    CreateDepartment, Department, DepartmentService, UpdateDepartment,
};
use achilles_contacts::teams::parse_path_uuid;
use achilles_core::error::ApiError;
use axum::extract::{Path, State};
use axum::http::{StatusCode, Uri};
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
    /// An icon name or one emoji; absent while nobody picked one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// `blue`, `purple`, `teal`, `green`, `yellow`, `orange`, `red`, `pink` or `gray`; absent while
    /// nobody picked one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl From<Department> for DepartmentResponse {
    fn from(dept: Department) -> Self {
        let (icon, color) = dept.appearance.into_parts();
        Self {
            id: dept.id.to_string(),
            name: dept.name,
            parent_id: dept.parent_id.map(|id| id.to_string()),
            head_id: dept.head_id.map(|id| id.to_string()),
            member_count: dept.member_count,
            icon,
            color,
            created_at: dept.created_at,
            updated_at: dept.updated_at,
        }
    }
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
    /// An icon name or one emoji.
    pub icon: Option<String>,
    pub color: Option<String>,
}

/// Request body to update a department. An absent key leaves the field unchanged; `null` makes the
/// department a root (`parentId`) or clears its head (`headId`); `null` on `name` is a `400`.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchDepartmentRequest {
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub parent_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub head_id: Option<Option<String>>,
    /// An icon name or one emoji; `null` goes back to the automatic icon.
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub icon: Option<Option<String>>,
    /// `null` goes back to the automatic color.
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub color: Option<Option<String>>,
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
    OrgCaller(caller): OrgCaller,
    State(state): State<OrgState>,
    uri: Uri,
) -> Response {
    let (limit, cursor) = super::admin::parse_list_query(&uri);
    let page = match PageRequest::parse(limit.as_deref(), cursor.as_deref()) {
        Ok(page) => page,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = DepartmentService::new(state.pool().clone());
    match service.list(&caller, page).await {
        Ok(page) => {
            let page = page.map(DepartmentResponse::from);
            (
                StatusCode::OK,
                Json(DepartmentPage {
                    data: page.data,
                    next_cursor: page.next_cursor,
                }),
            )
                .into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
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
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Json(request): Json<CreateDepartmentRequest>,
) -> Response {
    let appearance = AppearancePatch::picked(request.icon, request.color);
    let input = CreateDepartment {
        name: request.name,
        parent_id: request.parent_id,
        head_id: request.head_id,
    };
    let service = DepartmentService::new(state.pool().clone());
    match service
        .create_with_appearance(&caller, input, &appearance)
        .await
    {
        Ok(dept) => (StatusCode::CREATED, Json(DepartmentResponse::from(dept))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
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
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_id): Path<String>,
    Json(request): Json<PatchDepartmentRequest>,
) -> Response {
    let department_id = match parse_path_uuid("departmentId", &raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let input = UpdateDepartment {
        name: request.name,
        parent_id: request.parent_id,
        head_id: request.head_id,
        appearance: AppearancePatch {
            icon: request.icon,
            color: request.color,
        },
    };
    let service = DepartmentService::new(state.pool().clone());
    match service.update(&caller, department_id, input).await {
        Ok(dept) => (StatusCode::OK, Json(DepartmentResponse::from(dept))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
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
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_id): Path<String>,
) -> Response {
    let department_id = match parse_path_uuid("departmentId", &raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = DepartmentService::new(state.pool().clone());
    match service.delete(&caller, department_id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
