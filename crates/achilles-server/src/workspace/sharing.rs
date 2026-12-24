//! Direct grants on one asset under `/v1/workspace/assets/{assetId}/grants*` (W4-2b, PR A).
//!
//! HTTP wiring only: the rules live in `achilles-workspace`. Request bodies are parsed here with
//! `read_json`, so an unknown field is a `400`. A role or recipient problem is a field error.

use achilles_core::error::ApiError;
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::{AssetGrant, AssetRole, CreateGrant, GrantTarget, GrantWrite};
use achilles_workspace::spaces::parse_limit_up_to;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{field_error, parse_uuid, query_value, read_json, workspace_caller};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(list_grants, create_grant, update_grant, delete_grant),
    components(schemas(
        CreateGrantRequest,
        PatchGrantRequest,
        AssetGrantResponse,
        GrantSubjectResponse,
        AssetGrantPageResponse,
    ))
)]
pub(super) struct SharingDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/workspace/assets/{assetId}/grants",
            axum::routing::get(list_grants).post(create_grant),
        )
        .route(
            "/v1/workspace/assets/{assetId}/grants/{grantId}",
            axum::routing::patch(update_grant).delete(delete_grant),
        )
}

/// Request body to grant an asset: exactly one of `email` or `groupId`, and a `role`.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateGrantRequest {
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    /// Whether the recipient gets a notification (PR B); defaults to true.
    #[serde(default)]
    pub notify: Option<bool>,
}

/// Request body to set one grant's role.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatchGrantRequest {
    #[serde(default)]
    pub role: Option<String>,
}

/// The subject of one grant, as the API shows it. `email` is null for a group.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GrantSubjectResponse {
    #[serde(rename = "type")]
    pub subject_type: String,
    pub id: String,
    pub display_name: Option<String>,
    pub email: Option<String>,
}

/// One direct grant on an asset.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetGrantResponse {
    pub id: String,
    pub subject: GrantSubjectResponse,
    pub role: String,
    pub granted_by: Option<String>,
    pub created_at: String,
}

impl From<AssetGrant> for AssetGrantResponse {
    fn from(grant: AssetGrant) -> Self {
        Self {
            id: grant.id.to_string(),
            subject: GrantSubjectResponse {
                subject_type: grant.subject.subject_type.as_str().to_owned(),
                id: grant.subject.id.to_string(),
                display_name: grant.subject.display_name,
                email: grant.subject.email,
            },
            role: grant.role.as_str().to_owned(),
            granted_by: grant.granted_by.map(|id| id.to_string()),
            created_at: grant.created_at,
        }
    }
}

/// A page of grants, newest first.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetGrantPageResponse {
    pub data: Vec<AssetGrantResponse>,
    pub next_cursor: Option<String>,
}

/// A grant role from the body: `viewer`, `commenter` or `editor`.
pub(super) fn parse_role(raw: Option<&str>) -> Result<AssetRole, WorkspaceError> {
    raw.and_then(AssetRole::parse)
        .ok_or_else(|| field_error("/role", "Role must be viewer, commenter or editor."))
}

/// The one recipient a create names: an email or a group id, never both and never neither.
fn grant_target(request: &CreateGrantRequest) -> Result<GrantTarget, WorkspaceError> {
    match (&request.email, &request.group_id) {
        (Some(email), None) => Ok(GrantTarget::Email(email.clone())),
        (None, Some(raw)) => Uuid::parse_str(raw)
            .map(GrantTarget::Group)
            .map_err(|_| field_error("/groupId", "Use a valid UUID.")),
        (None, None) => Err(field_error("/email", "Give an email or a groupId.")),
        (Some(_), Some(_)) => Err(field_error(
            "/groupId",
            "Give an email or a groupId, not both.",
        )),
    }
}

/// The `limit` of a grant list: 50 by default, at most 200.
fn parse_grant_limit(uri: &Uri) -> Result<i64, WorkspaceError> {
    parse_limit_up_to(query_value(uri, "limit").as_deref(), 200)
}

/// Lists the direct grants on one asset the caller may share, newest first.
#[utoipa::path(
    get,
    path = "/v1/workspace/assets/{assetId}/grants",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("limit" = Option<String>, Query, description = "Page size (default 50, maximum 200)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of grants", body = AssetGrantPageResponse),
        (status = 400, description = "Invalid asset id, limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may view the asset but not share it, or is a guest", body = ErrorEnvelope),
        (status = 404, description = "Asset not found or not viewable", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_grants(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    uri: Uri,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let limit = match parse_grant_limit(&uri) {
        Ok(limit) => limit,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let cursor = query_value(&uri, "cursor");
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .list_grants(&caller, asset_id, limit, cursor.as_deref())
        .await
    {
        Ok(page) => (
            StatusCode::OK,
            Json(AssetGrantPageResponse {
                data: page
                    .data
                    .into_iter()
                    .map(AssetGrantResponse::from)
                    .collect(),
                next_cursor: page.next_cursor,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Grants a role on one asset to one person by email, or to one group. A subject that already
/// holds a grant has its role set and answers `200`.
#[utoipa::path(
    post,
    path = "/v1/workspace/assets/{assetId}/grants",
    params(("assetId" = String, Path, description = "Asset id")),
    request_body = CreateGrantRequest,
    responses(
        (status = 200, description = "The subject already held a grant; its role is set", body = AssetGrantResponse),
        (status = 201, description = "Grant created", body = AssetGrantResponse),
        (status = 400, description = "Invalid body: exactly one of email or groupId, and a role", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not share, the role is above the caller's own, or the caller is a guest", body = ErrorEnvelope),
        (status = 404, description = "Asset or recipient not found, or recipient not in this organization", body = ErrorEnvelope),
        (status = 409, description = "The recipient is the owner, or the asset is in Trash", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_grant(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: CreateGrantRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let target = match grant_target(&request) {
        Ok(target) => target,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let role = match parse_role(request.role.as_deref()) {
        Ok(role) => role,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let input = CreateGrant {
        target,
        role,
        notify: request.notify.unwrap_or(true),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .create_grant(&caller, asset_id, input)
        .await
    {
        Ok(GrantWrite { grant, created }) => {
            state.recheck_document(asset_id, &grant);
            let status = if created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (status, Json(AssetGrantResponse::from(grant))).into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Sets the role of one grant on an asset the caller may share.
#[utoipa::path(
    patch,
    path = "/v1/workspace/assets/{assetId}/grants/{grantId}",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("grantId" = String, Path, description = "Grant id"),
    ),
    request_body = PatchGrantRequest,
    responses(
        (status = 200, description = "Grant updated", body = AssetGrantResponse),
        (status = 400, description = "Invalid id or role", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not share, the role is above the caller's own, or the caller is a guest", body = ErrorEnvelope),
        (status = 404, description = "Asset or grant not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "The asset is in Trash", body = ErrorEnvelope),
    )
)]
pub(crate) async fn update_grant(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_grant_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let grant_id = match parse_uuid("/grantId", &raw_grant_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let request: PatchGrantRequest = match read_json(&headers, body).await {
        Ok(request) => request,
        Err(err) => return err.into_response(),
    };
    let role = match parse_role(request.role.as_deref()) {
        Ok(role) => role,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .update_grant(&caller, asset_id, grant_id, role)
        .await
    {
        Ok(grant) => {
            state.recheck_document(asset_id, &grant);
            (StatusCode::OK, Json(AssetGrantResponse::from(grant))).into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Removes one grant on an asset. A grantee may remove their own user grant (leave).
#[utoipa::path(
    delete,
    path = "/v1/workspace/assets/{assetId}/grants/{grantId}",
    params(
        ("assetId" = String, Path, description = "Asset id"),
        ("grantId" = String, Path, description = "Grant id"),
    ),
    responses(
        (status = 204, description = "Grant removed"),
        (status = 400, description = "Invalid id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "The caller may not share and the grant is not their own, or the caller is a guest", body = ErrorEnvelope),
        (status = 404, description = "Asset or grant not found or not viewable", body = ErrorEnvelope),
        (status = 409, description = "The asset is in Trash", body = ErrorEnvelope),
    )
)]
pub(crate) async fn delete_grant(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path((raw_asset_id, raw_grant_id)): Path<(String, String)>,
) -> Response {
    let asset_id = match parse_uuid("/assetId", &raw_asset_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let grant_id = match parse_uuid("/grantId", &raw_grant_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let caller = workspace_caller(&caller);
    match state
        .workspace_service()
        .delete_grant(&caller, asset_id, grant_id)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn fields(err: WorkspaceError) -> Vec<String> {
        match err {
            WorkspaceError::Invalid(errors) => errors.into_iter().map(|e| e.field).collect(),
            _ => Vec::new(),
        }
    }

    #[test]
    fn exactly_one_recipient_else_a_field_pointer() {
        let neither = CreateGrantRequest::default();
        assert_eq!(fields(grant_target(&neither).unwrap_err()), ["/email"]);
        let both = CreateGrantRequest {
            email: Some("a@b.test".to_owned()),
            group_id: Some(Uuid::now_v7().to_string()),
            ..CreateGrantRequest::default()
        };
        assert_eq!(fields(grant_target(&both).unwrap_err()), ["/groupId"]);
        let email = CreateGrantRequest {
            email: Some("a@b.test".to_owned()),
            ..CreateGrantRequest::default()
        };
        assert!(matches!(grant_target(&email), Ok(GrantTarget::Email(_))));
    }

    #[test]
    fn the_role_must_be_one_of_three() {
        assert_eq!(parse_role(Some("editor")).unwrap(), AssetRole::Editor);
        assert_eq!(fields(parse_role(Some("owner")).unwrap_err()), ["/role"]);
        assert_eq!(fields(parse_role(None).unwrap_err()), ["/role"]);
    }
}
