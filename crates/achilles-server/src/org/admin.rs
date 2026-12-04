//! Owner and admin endpoints under `/v1/admin/*`.

use std::fmt;

use achilles_contacts::ContactsError;
use achilles_contacts::MembershipStatus;
use achilles_contacts::PageRequest;
use achilles_contacts::admin::{AdminUser, InviteUserInput, OrgAdminService};
use achilles_core::error::ApiError;
use axum::extract::{Path, State};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::{Deserialize, Deserializer, Serialize};
use sqlx::types::Uuid;

use super::{OrgCaller, OrgState};
use crate::auth::handlers::OrgRole;
use crate::middleware::ErrorEnvelope;
use crate::web_guard::percent_decode_lossy;

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_users,
        invite_user,
        set_manager,
        deactivate_user,
        reactivate_user,
        issue_password_reset,
        resend_invite,
    ),
    components(schemas(
        AdminUserResponse,
        AdminUserPage,
        AdminUserStatus,
        InviteUserRequest,
        InviteRole,
        SetManagerRequest,
    ))
)]
pub(crate) struct AdminDoc;

#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AdminUserStatus {
    Invited,
    Active,
    Deactivated,
}

impl From<MembershipStatus> for AdminUserStatus {
    fn from(status: MembershipStatus) -> Self {
        match status {
            MembershipStatus::Invited => Self::Invited,
            MembershipStatus::Active => Self::Active,
            MembershipStatus::Deactivated => Self::Deactivated,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum InviteRole {
    Owner,
    Admin,
    Member,
    Guest,
}

impl From<InviteRole> for achilles_auth::OrgRole {
    fn from(role: InviteRole) -> Self {
        match role {
            InviteRole::Owner => Self::Owner,
            InviteRole::Admin => Self::Admin,
            InviteRole::Member => Self::Member,
            InviteRole::Guest => Self::Guest,
        }
    }
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InviteUserRequest {
    pub email: String,
    pub display_name: String,
    pub role: InviteRole,
}

impl fmt::Debug for InviteUserRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("InviteUserRequest")
            .field("email", &"<redacted>")
            .field("display_name", &"<redacted>")
            .field("role", &self.role)
            .finish()
    }
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SetManagerRequest {
    #[serde(default, deserialize_with = "deserialize_present")]
    #[schema(value_type = Option<String>, required = true)]
    pub manager_id: Option<Option<String>>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AdminUserResponse {
    pub id: String,
    pub email: String,
    pub display_name: String,
    pub role: OrgRole,
    pub status: AdminUserStatus,
    pub manager_id: Option<String>,
    pub created_at: String,
}

impl From<AdminUser> for AdminUserResponse {
    fn from(user: AdminUser) -> Self {
        Self {
            id: user.id.to_string(),
            email: user.email,
            display_name: user.display_name,
            role: OrgRole::from(user.role),
            status: AdminUserStatus::from(user.status),
            manager_id: user.manager_id.map(|id| id.to_string()),
            created_at: user.created_at,
        }
    }
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AdminUserPage {
    pub data: Vec<AdminUserResponse>,
    pub next_cursor: Option<String>,
}

pub(super) fn parse_list_query(uri: &Uri) -> (Option<String>, Option<String>) {
    let mut limit = None;
    let mut cursor = None;
    let Some(query) = uri.query() else {
        return (None, None);
    };
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_key, raw_val) = pair.split_once('=').unwrap_or((pair, ""));
        let key = percent_decode_lossy(raw_key);
        let val = percent_decode_lossy(raw_val);
        match key.as_str() {
            "limit" => limit = Some(val),
            "cursor" => cursor = Some(val),
            _ => {}
        }
    }
    (limit, cursor)
}

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route("/v1/admin/users", get(list_users))
        .route("/v1/admin/users/invites", post(invite_user))
        .route("/v1/admin/users/{userId}", patch(set_manager))
        .route("/v1/admin/users/{userId}/deactivate", post(deactivate_user))
        .route("/v1/admin/users/{userId}/reactivate", post(reactivate_user))
        .route(
            "/v1/admin/users/{userId}/password-reset",
            post(issue_password_reset),
        )
        .route(
            "/v1/admin/users/{userId}/resend-invite",
            post(resend_invite),
        )
}

/// Lists every membership in the caller's organization.
#[utoipa::path(
    get,
    path = "/v1/admin/users",
    params(
        ("limit" = Option<u32>, Query, description = "Maximum items per page (1..=200, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor from a previous page"),
    ),
    responses(
        (status = 200, description = "Page of organization memberships", body = AdminUserPage),
        (status = 400, description = "Invalid limit or cursor", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Owner or admin role required", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_users(
    OrgCaller(caller): OrgCaller,
    State(state): State<OrgState>,
    uri: Uri,
) -> Response {
    let (limit, cursor) = parse_list_query(&uri);
    let page = match PageRequest::parse(limit.as_deref(), cursor.as_deref()) {
        Ok(page) => page,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let service = OrgAdminService::new(state.pool().clone(), state.auth_service().clone());
    match service.list_users(&caller, page).await {
        Ok(page) => {
            let page = page.map(AdminUserResponse::from);
            (
                StatusCode::OK,
                Json(AdminUserPage {
                    data: page.data,
                    next_cursor: page.next_cursor,
                }),
            )
                .into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Invites a new member into the caller's organization.
#[utoipa::path(
    post,
    path = "/v1/admin/users/invites",
    request_body = InviteUserRequest,
    responses(
        (status = 201, description = "Invited user membership", body = AdminUserResponse),
        (status = 400, description = "Invalid email, display name or role", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not invite this role", body = ErrorEnvelope),
        (status = 409, description = "Email already belongs to a user", body = ErrorEnvelope),
    )
)]
pub(crate) async fn invite_user(
    OrgCaller(caller): OrgCaller,
    State(state): State<OrgState>,
    Json(request): Json<InviteUserRequest>,
) -> Response {
    let service = OrgAdminService::new(state.pool().clone(), state.auth_service().clone());
    let input = InviteUserInput {
        email: request.email,
        display_name: request.display_name,
        role: achilles_auth::OrgRole::from(request.role),
    };
    match service.invite_user(&caller, input).await {
        Ok(user) => (StatusCode::CREATED, Json(AdminUserResponse::from(user))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Sets or clears a member's reporting line (`managerId`).
#[utoipa::path(
    patch,
    path = "/v1/admin/users/{userId}",
    params(("userId" = String, Path, description = "Target user id")),
    request_body = SetManagerRequest,
    responses(
        (status = 200, description = "Updated membership", body = AdminUserResponse),
        (status = 400, description = "Invalid id, guest, ineligible manager or cycle", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Owner or admin role required", body = ErrorEnvelope),
        (status = 404, description = "User is not a member of this organization", body = ErrorEnvelope),
        (status = 409, description = "Target membership is deactivated", body = ErrorEnvelope),
    )
)]
pub(crate) async fn set_manager(
    OrgCaller(caller): OrgCaller,
    State(state): State<OrgState>,
    Path(raw_user_id): Path<String>,
    Json(request): Json<SetManagerRequest>,
) -> Response {
    let target_user_id = match parse_user_id(&raw_user_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let manager_id = match parse_manager_id(request.manager_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let service = OrgAdminService::new(state.pool().clone(), state.auth_service().clone());
    match service
        .set_manager(&caller, target_user_id, manager_id)
        .await
    {
        Ok(user) => (StatusCode::OK, Json(AdminUserResponse::from(user))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Deactivates a member in the caller's organization and revokes their sessions in it.
#[utoipa::path(
    post,
    path = "/v1/admin/users/{userId}/deactivate",
    params(("userId" = String, Path, description = "Target user id")),
    responses(
        (status = 200, description = "Deactivated membership", body = AdminUserResponse),
        (status = 400, description = "Invalid user id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not deactivate this role", body = ErrorEnvelope),
        (status = 404, description = "User is not a member of this organization", body = ErrorEnvelope),
        (status = 409, description = "Self-target, already deactivated or last active owner", body = ErrorEnvelope),
    )
)]
pub(crate) async fn deactivate_user(
    OrgCaller(caller): OrgCaller,
    State(state): State<OrgState>,
    Path(raw_user_id): Path<String>,
) -> Response {
    let target_user_id = match parse_user_id(&raw_user_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let service = OrgAdminService::new(state.pool().clone(), state.auth_service().clone());
    match service.deactivate_user(&caller, target_user_id).await {
        Ok(user) => {
            if let Some(gateway) = state.gateway() {
                gateway.disconnect_user(target_user_id, Some(caller.org_id));
            }
            (StatusCode::OK, Json(AdminUserResponse::from(user))).into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Reactivates a previously deactivated membership in the caller's organization.
#[utoipa::path(
    post,
    path = "/v1/admin/users/{userId}/reactivate",
    params(("userId" = String, Path, description = "Target user id")),
    responses(
        (status = 200, description = "Reactivated membership", body = AdminUserResponse),
        (status = 400, description = "Invalid user id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not reactivate this role", body = ErrorEnvelope),
        (status = 404, description = "User is not a member of this organization", body = ErrorEnvelope),
        (status = 409, description = "Self-target or membership is not deactivated", body = ErrorEnvelope),
    )
)]
pub(crate) async fn reactivate_user(
    OrgCaller(caller): OrgCaller,
    State(state): State<OrgState>,
    Path(raw_user_id): Path<String>,
) -> Response {
    let target_user_id = match parse_user_id(&raw_user_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let service = OrgAdminService::new(state.pool().clone(), state.auth_service().clone());
    match service.reactivate_user(&caller, target_user_id).await {
        Ok(user) => (StatusCode::OK, Json(AdminUserResponse::from(user))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Issues a password reset link for an active single-org member of the caller's organization.
#[utoipa::path(
    post,
    path = "/v1/admin/users/{userId}/password-reset",
    params(("userId" = String, Path, description = "Target user id")),
    responses(
        (status = 204, description = "Password reset link issued"),
        (status = 400, description = "Invalid user id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not reset this user or user belongs to another org", body = ErrorEnvelope),
        (status = 404, description = "Active member not found in this organization", body = ErrorEnvelope),
        (status = 409, description = "Self-target", body = ErrorEnvelope),
    )
)]
pub(crate) async fn issue_password_reset(
    OrgCaller(caller): OrgCaller,
    State(state): State<OrgState>,
    Path(raw_user_id): Path<String>,
) -> Response {
    let target_user_id = match parse_user_id(&raw_user_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let service = OrgAdminService::new(state.pool().clone(), state.auth_service().clone());
    match service.issue_password_reset(&caller, target_user_id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Replaces any unused invite links for a pending member and emails a new one.
#[utoipa::path(
    post,
    path = "/v1/admin/users/{userId}/resend-invite",
    params(("userId" = String, Path, description = "Target user id")),
    responses(
        (status = 204, description = "Fresh invite link issued"),
        (status = 400, description = "Invalid user id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller may not resend to this user or user belongs to another org", body = ErrorEnvelope),
        (status = 404, description = "User is not a member of this organization", body = ErrorEnvelope),
        (status = 409, description = "Member has no pending invite", body = ErrorEnvelope),
        (status = 429, description = "Too many resend attempts for this user", body = ErrorEnvelope),
    )
)]
pub(crate) async fn resend_invite(
    OrgCaller(caller): OrgCaller,
    State(state): State<OrgState>,
    Path(raw_user_id): Path<String>,
) -> Response {
    let target_user_id = match parse_user_id(&raw_user_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let service = OrgAdminService::new(state.pool().clone(), state.auth_service().clone());
    match service.resend_invite(&caller, target_user_id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn parse_user_id(raw: &str) -> Result<Uuid, ApiError> {
    raw.parse::<Uuid>().map_err(|_| {
        ApiError::from(ContactsError::field(
            "userId",
            "invalid",
            "Use a valid user id.",
        ))
    })
}

fn parse_manager_id(raw: Option<Option<String>>) -> Result<Option<Uuid>, ApiError> {
    match raw {
        None => Err(ApiError::from(ContactsError::field(
            "/managerId",
            "required",
            "Provide managerId as a user id or null.",
        ))),
        Some(None) => Ok(None),
        Some(Some(value)) => value.parse::<Uuid>().map(Some).map_err(|_| {
            ApiError::from(ContactsError::field(
                "/managerId",
                "invalid",
                "Use a valid user id or null.",
            ))
        }),
    }
}

fn deserialize_present<'de, T, D>(deserializer: D) -> Result<Option<T>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn set_manager_request_distinguishes_missing_null_and_uuid() {
        let missing: SetManagerRequest = serde_json::from_str("{}").unwrap();
        assert_eq!(missing.manager_id, None);
        assert!(parse_manager_id(missing.manager_id).is_err());

        let cleared: SetManagerRequest = serde_json::from_str(r#"{"managerId":null}"#).unwrap();
        assert_eq!(cleared.manager_id, Some(None));
        assert_eq!(parse_manager_id(cleared.manager_id).unwrap(), None);

        let id = Uuid::now_v7();
        let set: SetManagerRequest =
            serde_json::from_str(&format!(r#"{{"managerId":"{id}"}}"#)).unwrap();
        assert_eq!(parse_manager_id(set.manager_id).unwrap(), Some(id));

        let bad_uuid: SetManagerRequest =
            serde_json::from_str(r#"{"managerId":"not-a-uuid"}"#).unwrap();
        assert!(parse_manager_id(bad_uuid.manager_id).is_err());
    }

    #[test]
    fn list_query_parses_limit_and_cursor() {
        let uri: Uri = "/v1/admin/users?limit=10&cursor=abc%2Ddef".parse().unwrap();
        assert_eq!(
            parse_list_query(&uri),
            (Some("10".to_owned()), Some("abc-def".to_owned()))
        );
        let malformed: Uri = "/v1/admin/users?cursor=%%%".parse().unwrap();
        assert_eq!(parse_list_query(&malformed), (None, Some("%%%".to_owned())));
    }

    #[test]
    fn invite_request_debug_redacts_email_and_display_name() {
        let req = InviteUserRequest {
            email: "ada@example.test".to_owned(),
            display_name: "Ada Lovelace".to_owned(),
            role: InviteRole::Admin,
        };
        let shown = format!("{req:?}");
        assert!(!shown.contains("ada@example.test"), "{shown}");
        assert!(!shown.contains("Ada Lovelace"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
    }
}
