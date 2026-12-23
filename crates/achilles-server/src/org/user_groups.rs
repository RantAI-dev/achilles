//! User groups that span departments, under `/v1/user-groups*` (W2-7).

use achilles_contacts::PageRequest;
use achilles_contacts::appearance::AppearancePatch;
use achilles_contacts::teams::parse_path_uuid;
use achilles_contacts::user_groups::{CreateUserGroup, UpdateUserGroup, UserGroup};
use achilles_core::error::ApiError;
use axum::extract::{Path, State};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use super::directory::{DirectoryEntryResponse, DirectoryPage};
use super::{OrgCaller, OrgState};
use crate::middleware::ErrorEnvelope;

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_user_groups,
        create_user_group,
        get_user_group,
        update_user_group,
        delete_user_group,
        list_user_group_members,
        add_user_group_member,
        remove_user_group_member,
    ),
    components(schemas(
        UserGroupResponse,
        UserGroupPage,
        CreateUserGroupRequest,
        PatchUserGroupRequest,
        AddUserGroupMemberRequest,
    ))
)]
pub(crate) struct UserGroupsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/user-groups",
            get(list_user_groups).post(create_user_group),
        )
        .route(
            "/v1/user-groups/{groupId}",
            get(get_user_group)
                .patch(update_user_group)
                .delete(delete_user_group),
        )
        .route(
            "/v1/user-groups/{groupId}/members",
            get(list_user_group_members).post(add_user_group_member),
        )
        .route(
            "/v1/user-groups/{groupId}/members/{userId}",
            axum::routing::delete(remove_user_group_member),
        )
}

/// A user group in the caller's organization.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UserGroupResponse {
    pub id: String,
    /// `@mention` handle without the `@`; a separate namespace from team handles.
    pub handle: String,
    pub name: String,
    pub description: String,
    /// Members whose membership is not deactivated (invited members included).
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

impl From<UserGroup> for UserGroupResponse {
    fn from(group: UserGroup) -> Self {
        let (icon, color) = group.appearance.into_parts();
        Self {
            id: group.id.to_string(),
            handle: group.handle,
            name: group.name,
            description: group.description,
            member_count: group.member_count,
            icon,
            color,
            created_at: group.created_at,
            updated_at: group.updated_at,
        }
    }
}

/// A page of user groups.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UserGroupPage {
    pub data: Vec<UserGroupResponse>,
    pub next_cursor: Option<String>,
}

/// Request body to create a user group.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateUserGroupRequest {
    pub handle: String,
    pub name: String,
    pub description: Option<String>,
    pub member_ids: Option<Vec<String>>,
    /// An icon name or one emoji.
    pub icon: Option<String>,
    pub color: Option<String>,
}

/// Request body to update a user group. An absent key leaves the field unchanged; `null` clears
/// `icon` and `color` and is a `400` on the others.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchUserGroupRequest {
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = String, required = false)]
    pub handle: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = String, required = false)]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = String, required = false)]
    pub description: Option<Option<String>>,
    /// An icon name or one emoji; `null` goes back to the automatic icon.
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub icon: Option<Option<String>>,
    /// `null` goes back to the automatic color.
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub color: Option<Option<String>>,
}

/// Request body to add a member to a user group.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AddUserGroupMemberRequest {
    pub user_id: String,
}

/// Lists the user groups of the caller's organization in id order.
#[utoipa::path(
    get,
    path = "/v1/user-groups",
    params(
        ("limit" = Option<String>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of user groups", body = UserGroupPage),
        (status = 400, description = "Invalid limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot view user groups", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_user_groups(
    OrgCaller(caller): OrgCaller,
    State(state): State<OrgState>,
    uri: Uri,
) -> Response {
    let (limit, cursor) = super::admin::parse_list_query(&uri);
    let page = match PageRequest::parse(limit.as_deref(), cursor.as_deref()) {
        Ok(page) => page,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = state.user_group_service();
    match service.list(&caller, page).await {
        Ok(page) => {
            let page = page.map(UserGroupResponse::from);
            (
                StatusCode::OK,
                Json(UserGroupPage {
                    data: page.data,
                    next_cursor: page.next_cursor,
                }),
            )
                .into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Creates a user group and its initial members.
#[utoipa::path(
    post,
    path = "/v1/user-groups",
    request_body = CreateUserGroupRequest,
    responses(
        (status = 201, description = "User group created", body = UserGroupResponse),
        (status = 400, description = "Invalid fields or an ineligible member", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can manage user groups", body = ErrorEnvelope),
        (status = 409, description = "Handle is already taken in this organization", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_user_group(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Json(request): Json<CreateUserGroupRequest>,
) -> Response {
    let appearance = AppearancePatch::picked(request.icon, request.color);
    let input = CreateUserGroup {
        handle: request.handle,
        name: request.name,
        description: request.description.unwrap_or_default(),
        member_ids: request.member_ids.unwrap_or_default(),
    };
    let service = state.user_group_service();
    match service
        .create_with_appearance(&caller, input, &appearance)
        .await
    {
        Ok(group) => (StatusCode::CREATED, Json(UserGroupResponse::from(group))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Returns one user group.
#[utoipa::path(
    get,
    path = "/v1/user-groups/{groupId}",
    params(("groupId" = String, Path, description = "User group id")),
    responses(
        (status = 200, description = "User group", body = UserGroupResponse),
        (status = 400, description = "Invalid group id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot view user groups", body = ErrorEnvelope),
        (status = 404, description = "User group not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_user_group(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_id): Path<String>,
) -> Response {
    let group_id = match parse_path_uuid("groupId", &raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = state.user_group_service();
    match service.get(&caller, group_id).await {
        Ok(group) => (StatusCode::OK, Json(UserGroupResponse::from(group))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Changes a user group's handle, name or description.
#[utoipa::path(
    patch,
    path = "/v1/user-groups/{groupId}",
    params(("groupId" = String, Path, description = "User group id")),
    request_body = PatchUserGroupRequest,
    responses(
        (status = 200, description = "Updated user group", body = UserGroupResponse),
        (status = 400, description = "Invalid fields or null on a field", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can manage user groups", body = ErrorEnvelope),
        (status = 404, description = "User group not found", body = ErrorEnvelope),
        (status = 409, description = "Handle is already taken in this organization", body = ErrorEnvelope),
    )
)]
pub(crate) async fn update_user_group(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_id): Path<String>,
    Json(request): Json<PatchUserGroupRequest>,
) -> Response {
    let group_id = match parse_path_uuid("groupId", &raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let input = UpdateUserGroup {
        handle: request.handle,
        name: request.name,
        description: request.description,
        appearance: AppearancePatch {
            icon: request.icon,
            color: request.color,
        },
    };
    let service = state.user_group_service();
    match service.update(&caller, group_id, input).await {
        Ok(group) => (StatusCode::OK, Json(UserGroupResponse::from(group))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Deletes a user group, its roster and its permission tuples.
#[utoipa::path(
    delete,
    path = "/v1/user-groups/{groupId}",
    params(("groupId" = String, Path, description = "User group id")),
    responses(
        (status = 204, description = "User group deleted"),
        (status = 400, description = "Invalid group id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can manage user groups", body = ErrorEnvelope),
        (status = 404, description = "User group not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn delete_user_group(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_id): Path<String>,
) -> Response {
    let group_id = match parse_path_uuid("groupId", &raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = state.user_group_service();
    match service.delete(&caller, group_id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Resolves a user group to its active members, in id order: the set an `@mention` or a bulk grant
/// reaches. Invited and deactivated members are left out.
#[utoipa::path(
    get,
    path = "/v1/user-groups/{groupId}/members",
    params(
        ("groupId" = String, Path, description = "User group id"),
        ("limit" = Option<String>, Query, description = "Page size (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of active members", body = DirectoryPage),
        (status = 400, description = "Invalid group id, limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot view user groups", body = ErrorEnvelope),
        (status = 404, description = "User group not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_user_group_members(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_id): Path<String>,
    uri: Uri,
) -> Response {
    let group_id = match parse_path_uuid("groupId", &raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let (limit, cursor) = super::admin::parse_list_query(&uri);
    let page = match PageRequest::parse(limit.as_deref(), cursor.as_deref()) {
        Ok(page) => page,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = state.user_group_service();
    match service.list_members(&caller, group_id, page).await {
        Ok(page) => {
            let page = page.map(DirectoryEntryResponse::from);
            (
                StatusCode::OK,
                Json(DirectoryPage {
                    data: page.data,
                    next_cursor: page.next_cursor,
                }),
            )
                .into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Adds a member to a user group.
#[utoipa::path(
    post,
    path = "/v1/user-groups/{groupId}/members",
    params(("groupId" = String, Path, description = "User group id")),
    request_body = AddUserGroupMemberRequest,
    responses(
        (status = 201, description = "Member added; the member's directory entry", body = DirectoryEntryResponse),
        (status = 400, description = "Invalid id, or the user is a guest, deactivated or not in this organization", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can manage user groups", body = ErrorEnvelope),
        (status = 404, description = "User group not found", body = ErrorEnvelope),
        (status = 409, description = "The user is already a member", body = ErrorEnvelope),
    )
)]
pub(crate) async fn add_user_group_member(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_id): Path<String>,
    Json(request): Json<AddUserGroupMemberRequest>,
) -> Response {
    let group_id = match parse_path_uuid("groupId", &raw_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = state.user_group_service();
    match service
        .add_member(&caller, group_id, &request.user_id)
        .await
    {
        Ok(entry) => (
            StatusCode::CREATED,
            Json(DirectoryEntryResponse::from(entry)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes a member from a user group.
#[utoipa::path(
    delete,
    path = "/v1/user-groups/{groupId}/members/{userId}",
    params(
        ("groupId" = String, Path, description = "User group id"),
        ("userId" = String, Path, description = "Member user id"),
    ),
    responses(
        (status = 204, description = "Member removed"),
        (status = 400, description = "Invalid id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins can manage user groups", body = ErrorEnvelope),
        (status = 404, description = "User group not found, or the user is not a member", body = ErrorEnvelope),
    )
)]
pub(crate) async fn remove_user_group_member(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_group_id, raw_user_id)): Path<(String, String)>,
) -> Response {
    let group_id = match parse_path_uuid("groupId", &raw_group_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let user_id = match parse_path_uuid("userId", &raw_user_id) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = state.user_group_service();
    match service.remove_member(&caller, group_id, user_id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
