//! Spaces and their members under `/v1/workspace/spaces*`.

use achilles_core::error::ApiError;
use achilles_workspace::WorkspaceError;
use achilles_workspace::spaces::{
    CreateSpace, DefaultAccess, SpaceIcon, SpaceMemberRole, SpaceVisibility, UpdateSpace,
};
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::Deserialize;
use uuid::Uuid;

use super::{
    SpaceAccessResponse, SpaceMemberPageResponse, SpaceMemberResponse, SpacePageResponse,
    SpaceResponse, field_error, parse_uuid, query_value, read_json, workspace_caller,
};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_spaces,
        create_space,
        get_space,
        update_space,
        list_space_members,
        set_space_member,
        remove_space_member,
    ),
    components(schemas(
        CreateSpaceRequest,
        PatchSpaceRequest,
        SetSpaceMemberRequest,
        SpaceResponse,
        SpacePageResponse,
        SpaceAccessResponse,
        SpaceMemberResponse,
        SpaceMemberPageResponse,
    ))
)]
pub(super) struct SpacesDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/workspace/spaces",
            axum::routing::get(list_spaces).post(create_space),
        )
        .route(
            "/v1/workspace/spaces/{spaceId}",
            axum::routing::get(get_space).patch(update_space),
        )
        .route(
            "/v1/workspace/spaces/{spaceId}/members",
            axum::routing::get(list_space_members),
        )
        .route(
            "/v1/workspace/spaces/{spaceId}/members/{userId}",
            axum::routing::put(set_space_member).delete(remove_space_member),
        )
}

/// Request body to create a Space. Values stay strings so a bad one names its field.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateSpaceRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub visibility: Option<String>,
    #[serde(default)]
    pub default_access: Option<String>,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub manager_ids: Option<Vec<String>>,
    #[serde(default)]
    pub member_ids: Option<Vec<String>>,
}

/// Request body to patch a Space. Omitted keeps the value; explicit `null` keeps nothing
/// but `teamId`, where it clears the team.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchSpaceRequest {
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub visibility: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub default_access: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub team_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::json_fields::deserialize_present")]
    #[schema(value_type = Option<String>, required = false)]
    pub icon: Option<Option<String>>,
}

/// Request body to set one Space member's role.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetSpaceMemberRequest {
    pub role: Option<String>,
}

fn parse_uuids(field: &str, raw: Vec<String>) -> Result<Vec<Uuid>, WorkspaceError> {
    raw.iter()
        .enumerate()
        .map(|(index, value)| {
            Uuid::parse_str(value)
                .map_err(|_| field_error(&format!("{field}/{index}"), "Use a valid UUID."))
        })
        .collect()
}

impl CreateSpaceRequest {
    fn into_input(self) -> Result<CreateSpace, WorkspaceError> {
        let visibility = self
            .visibility
            .as_deref()
            .and_then(SpaceVisibility::parse)
            .ok_or_else(|| {
                field_error(
                    "/visibility",
                    "Visibility must be company, team or private.",
                )
            })?;
        let default_access = match self.default_access.as_deref() {
            None => None,
            Some(raw) => Some(DefaultAccess::parse(raw).ok_or_else(|| {
                field_error("/defaultAccess", "Default access must be view or edit.")
            })?),
        };
        let icon = match self.icon.as_deref() {
            None => None,
            Some(raw) => Some(
                SpaceIcon::parse(raw)
                    .ok_or_else(|| field_error("/icon", "Icon is not a known Space icon."))?,
            ),
        };
        let team_id = match self.team_id.as_deref() {
            None => None,
            Some(raw) => Some(
                Uuid::parse_str(raw).map_err(|_| field_error("/teamId", "Use a valid UUID."))?,
            ),
        };
        let manager_ids = parse_uuids("/managerIds", self.manager_ids.unwrap_or_default())?;
        let member_ids = parse_uuids("/memberIds", self.member_ids.unwrap_or_default())?;
        Ok(CreateSpace {
            name: self.name.unwrap_or_default(),
            description: self.description,
            visibility,
            default_access,
            team_id,
            icon,
            manager_ids,
            member_ids,
        })
    }
}

/// One present patch field: omitted stays unset, explicit `null` is an error on its field.
fn present<T>(
    value: Option<Option<T>>,
    field: &str,
    message: &str,
) -> Result<Option<T>, WorkspaceError> {
    match value {
        None => Ok(None),
        Some(Some(inner)) => Ok(Some(inner)),
        Some(None) => Err(field_error(field, message)),
    }
}

impl PatchSpaceRequest {
    fn into_input(self) -> Result<UpdateSpace, WorkspaceError> {
        let name = present(self.name, "/name", "Name must not be null.")?;
        let description = present(
            self.description,
            "/description",
            "Description must not be null.",
        )?;
        let visibility = match present(
            self.visibility,
            "/visibility",
            "Visibility must not be null.",
        )? {
            None => None,
            Some(raw) => Some(SpaceVisibility::parse(&raw).ok_or_else(|| {
                field_error(
                    "/visibility",
                    "Visibility must be company, team or private.",
                )
            })?),
        };
        let default_access = match present(
            self.default_access,
            "/defaultAccess",
            "Default access must not be null.",
        )? {
            None => None,
            Some(raw) => Some(DefaultAccess::parse(&raw).ok_or_else(|| {
                field_error("/defaultAccess", "Default access must be view or edit.")
            })?),
        };
        let icon = match present(self.icon, "/icon", "Icon must not be null.")? {
            None => None,
            Some(raw) => Some(
                SpaceIcon::parse(&raw)
                    .ok_or_else(|| field_error("/icon", "Icon is not a known Space icon."))?,
            ),
        };
        let team_id = match self.team_id {
            None => None,
            Some(None) => Some(None),
            Some(Some(raw)) => Some(Some(
                Uuid::parse_str(&raw).map_err(|_| field_error("/teamId", "Use a valid UUID."))?,
            )),
        };
        Ok(UpdateSpace {
            name,
            description,
            icon,
            default_access,
            visibility,
            team_id,
        })
    }
}

/// Lists the Spaces the caller can view, by name.
#[utoipa::path(
    get,
    path = "/v1/workspace/spaces",
    params(
        ("limit" = Option<String>, Query, description = "Page size (default 50, maximum 100)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
        ("sort" = Option<String>, Query, description = "name or -name"),
    ),
    responses(
        (status = 200, description = "Page of Spaces", body = SpacePageResponse),
        (status = 400, description = "Invalid limit, cursor or sort", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_spaces(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    uri: Uri,
) -> Response {
    let limit = query_value(&uri, "limit");
    let cursor = query_value(&uri, "cursor");
    let sort = query_value(&uri, "sort");
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .list_spaces(
            &caller,
            limit.as_deref(),
            cursor.as_deref(),
            sort.as_deref(),
        )
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(SpacePageResponse {
                data: page.data.into_iter().map(SpaceResponse::from).collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Creates a Space under the org's creation policy.
#[utoipa::path(
    post,
    path = "/v1/workspace/spaces",
    request_body = CreateSpaceRequest,
    responses(
        (status = 201, description = "Space created", body = SpaceResponse),
        (status = 400, description = "Invalid Space fields", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The creation policy does not allow this caller", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_space(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let request: CreateSpaceRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let input = match request.into_input() {
        Ok(input) => input,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let caller = workspace_caller(&caller);
    match state.workspace_service().create_space(&caller, input).await {
        Ok(space) => (StatusCode::CREATED, Json(SpaceResponse::from(space))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Returns one Space the caller can view.
#[utoipa::path(
    get,
    path = "/v1/workspace/spaces/{spaceId}",
    params(("spaceId" = String, Path, description = "Space id")),
    responses(
        (status = 200, description = "Space details", body = SpaceResponse),
        (status = 400, description = "Invalid space id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Space not found or not viewable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_space(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_space_id): Path<String>,
) -> Response {
    let space_id = match parse_uuid("/spaceId", &raw_space_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state.workspace_service().get_space(&caller, space_id).await {
        Ok(space) => (StatusCode::OK, Json(SpaceResponse::from(space))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Updates a Space the caller manages.
#[utoipa::path(
    patch,
    path = "/v1/workspace/spaces/{spaceId}",
    params(("spaceId" = String, Path, description = "Space id")),
    request_body = PatchSpaceRequest,
    responses(
        (status = 200, description = "Space updated", body = SpaceResponse),
        (status = 400, description = "Invalid Space fields", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only Space managers update it", body = ErrorEnvelope),
        (status = 404, description = "Space not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "A team default Space keeps its team and visibility", body = ErrorEnvelope),
    )
)]
pub(crate) async fn update_space(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_space_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let space_id = match parse_uuid("/spaceId", &raw_space_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: PatchSpaceRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let input = match request.into_input() {
        Ok(input) => input,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .update_space(&caller, space_id, input)
        .await
    {
        Ok(space) => (StatusCode::OK, Json(SpaceResponse::from(space))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Lists a Space's explicit members, managers first.
#[utoipa::path(
    get,
    path = "/v1/workspace/spaces/{spaceId}/members",
    params(
        ("spaceId" = String, Path, description = "Space id"),
        ("limit" = Option<String>, Query, description = "Page size (default 50, maximum 100)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Space members", body = SpaceMemberPageResponse),
        (status = 400, description = "Invalid space id, limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Space not found or not viewable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_space_members(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_space_id): Path<String>,
    uri: Uri,
) -> Response {
    let space_id = match parse_uuid("/spaceId", &raw_space_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let limit = query_value(&uri, "limit");
    let cursor = query_value(&uri, "cursor");
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .list_space_members(&caller, space_id, limit.as_deref(), cursor.as_deref())
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(SpaceMemberPageResponse {
                data: page
                    .data
                    .into_iter()
                    .map(SpaceMemberResponse::from)
                    .collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Sets one member's role on a Space the caller manages.
#[utoipa::path(
    put,
    path = "/v1/workspace/spaces/{spaceId}/members/{userId}",
    params(
        ("spaceId" = String, Path, description = "Space id"),
        ("userId" = String, Path, description = "User id"),
    ),
    request_body = SetSpaceMemberRequest,
    responses(
        (status = 200, description = "Space member", body = SpaceMemberResponse),
        (status = 400, description = "Invalid ids or role", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only Space managers set members", body = ErrorEnvelope),
        (status = 404, description = "Space not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "The last manager cannot be demoted", body = ErrorEnvelope),
    )
)]
pub(crate) async fn set_space_member(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_space_id, raw_user_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let space_id = match parse_uuid("/spaceId", &raw_space_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let user_id = match parse_uuid("/userId", &raw_user_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: SetSpaceMemberRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let role = match request.role.as_deref().and_then(SpaceMemberRole::parse) {
        Some(role) => role,
        None => {
            return ApiError::from(field_error("/role", "Role must be manager or member."))
                .into_response();
        }
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .set_space_member(&caller, space_id, user_id, role)
        .await
    {
        Ok(member) => (StatusCode::OK, Json(SpaceMemberResponse::from(member))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes one explicit member: by a manager, or by the member themself.
#[utoipa::path(
    delete,
    path = "/v1/workspace/spaces/{spaceId}/members/{userId}",
    params(
        ("spaceId" = String, Path, description = "Space id"),
        ("userId" = String, Path, description = "User id"),
    ),
    responses(
        (status = 204, description = "Member removed"),
        (status = 400, description = "Invalid ids", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only Space managers remove other members", body = ErrorEnvelope),
        (status = 404, description = "Space or member not found", body = ErrorEnvelope),
        (status = 409, description = "The last manager cannot leave", body = ErrorEnvelope),
    )
)]
pub(crate) async fn remove_space_member(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_space_id, raw_user_id)): Path<(String, String)>,
) -> Response {
    let space_id = match parse_uuid("/spaceId", &raw_space_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let user_id = match parse_uuid("/userId", &raw_user_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .remove_space_member(&caller, space_id, user_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
