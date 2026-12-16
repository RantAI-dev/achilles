//! The org's Space creation policy endpoints under `/v1/workspace/settings`.

use achilles_core::error::ApiError;
use achilles_workspace::{SpaceCreationPolicy, WorkspaceSettings};
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use super::{field_error, read_json, workspace_caller};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(get_workspace_settings, patch_workspace_settings),
    components(schemas(WorkspaceSettingsResponse, PatchWorkspaceSettingsRequest))
)]
pub(super) struct SettingsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new().route(
        "/v1/workspace/settings",
        axum::routing::get(get_workspace_settings).patch(patch_workspace_settings),
    )
}

/// The org's creation policy beside whether this caller may create a Space.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceSettingsResponse {
    pub space_creation_policy: String,
    pub can_create_space: bool,
}

impl From<WorkspaceSettings> for WorkspaceSettingsResponse {
    fn from(settings: WorkspaceSettings) -> Self {
        Self {
            space_creation_policy: settings.space_creation_policy.as_str().to_owned(),
            can_create_space: settings.can_create_space,
        }
    }
}

/// The new creation policy. An unknown value is a field error on `/spaceCreationPolicy`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchWorkspaceSettingsRequest {
    pub space_creation_policy: Option<String>,
}

/// Reads the org's Space creation policy and whether the caller may create a Space.
#[utoipa::path(
    get,
    path = "/v1/workspace/settings",
    responses(
        (status = 200, description = "Workspace settings", body = WorkspaceSettingsResponse),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests do not read workspace settings", body = ErrorEnvelope),
    )
)]
pub(crate) async fn get_workspace_settings(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
) -> Response {
    let caller = workspace_caller(&caller);
    match state.workspace_service().get_settings(&caller).await {
        Ok(settings) => (
            StatusCode::OK,
            Json(WorkspaceSettingsResponse::from(settings)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Updates the org's Space creation policy. Owner or admin only.
#[utoipa::path(
    patch,
    path = "/v1/workspace/settings",
    request_body = PatchWorkspaceSettingsRequest,
    responses(
        (status = 200, description = "Workspace settings", body = WorkspaceSettingsResponse),
        (status = 400, description = "Unknown spaceCreationPolicy", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Only org owners or admins update the policy", body = ErrorEnvelope),
    )
)]
pub(crate) async fn patch_workspace_settings(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let request: PatchWorkspaceSettingsRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let policy = match request
        .space_creation_policy
        .as_deref()
        .and_then(SpaceCreationPolicy::parse)
    {
        Some(policy) => policy,
        None => {
            return ApiError::from(field_error(
                "/spaceCreationPolicy",
                "Space creation policy must be admins_only, admins_and_leads or all_members.",
            ))
            .into_response();
        }
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .update_settings(&caller, policy)
        .await
    {
        Ok(settings) => (
            StatusCode::OK,
            Json(WorkspaceSettingsResponse::from(settings)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}
