//! The `/v1/auth/*` handlers and their request and response types.
//!
//! Schemas keep the exact names plan behaviour 31 lists, so the generated TypeScript contract
//! (`apps/web/src/api/schema.gen.ts`) and the contract suite can rely on them.

use achilles_auth::Me;
use achilles_core::error::ApiError;
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use crate::auth::{AuthState, Session, SessionCookie, cookie};
use crate::middleware::ErrorEnvelope;
use crate::web_guard::Client;

/// The sign-in body.
#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LoginRequest {
    pub email: String,
    pub password: String,
}

impl std::fmt::Debug for LoginRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // A log line of a request must never show the password or the address.
        f.debug_struct("LoginRequest")
            .field("email", &"<redacted>")
            .field("password", &"<redacted>")
            .finish()
    }
}

/// The invite-acceptance body. `displayName`, when given, replaces the invite's name after trim.
#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AcceptInviteRequest {
    pub token: String,
    pub password: String,
    pub display_name: Option<String>,
}

impl std::fmt::Debug for AcceptInviteRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // A log line of a request must never show the one-time token, the password or a name.
        f.debug_struct("AcceptInviteRequest")
            .field("token", &"<redacted>")
            .field("password", &"<redacted>")
            .field(
                "display_name",
                &self.display_name.as_ref().map(|_| "<redacted>"),
            )
            .finish()
    }
}

/// The password-reset confirmation body.
#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ConfirmPasswordResetRequest {
    pub token: String,
    pub password: String,
}

impl std::fmt::Debug for ConfirmPasswordResetRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // A log line of a request must never show the one-time token or the password.
        f.debug_struct("ConfirmPasswordResetRequest")
            .field("token", &"<redacted>")
            .field("password", &"<redacted>")
            .finish()
    }
}

/// A person's role in one organization, spelled as stored in `org_members.role`.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum OrgRole {
    Owner,
    Admin,
    Member,
    Guest,
}

impl From<achilles_auth::OrgRole> for OrgRole {
    fn from(role: achilles_auth::OrgRole) -> Self {
        match role {
            achilles_auth::OrgRole::Owner => Self::Owner,
            achilles_auth::OrgRole::Admin => Self::Admin,
            achilles_auth::OrgRole::Member => Self::Member,
            achilles_auth::OrgRole::Guest => Self::Guest,
        }
    }
}

/// The signed-in person.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeUser {
    pub id: String,
    pub email: String,
    pub display_name: String,
}

/// The session's organization with the person's role in it.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeOrganization {
    pub id: String,
    pub name: String,
    pub role: OrgRole,
}

/// The body of sign-in, invite acceptance and `/me`: the person, their organization and the
/// modules the server backs. `maxUploadBytes` is the blob size limit the server enforces
/// (`null` when object storage is not configured) and `isStorageConfigured` says whether
/// uploads can reach storage at all; no storage detail beyond that.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MeResponse {
    pub user: MeUser,
    pub organization: MeOrganization,
    pub capabilities: Vec<String>,
    #[schema(required = true)]
    pub max_upload_bytes: Option<u64>,
    pub is_storage_configured: bool,
}

impl MeResponse {
    pub(crate) fn from_me(me: Me, capabilities: &[String], upload_max_bytes: Option<u64>) -> Self {
        Self {
            user: MeUser {
                id: me.user.id.to_string(),
                email: me.user.email,
                display_name: me.user.display_name,
            },
            organization: MeOrganization {
                id: me.organization.id.to_string(),
                name: me.organization.name,
                role: OrgRole::from(me.organization.role),
            },
            capabilities: capabilities.to_vec(),
            is_storage_configured: upload_max_bytes.is_some(),
            max_upload_bytes: upload_max_bytes,
        }
    }
}

/// Signs a person in with email and password and starts one session.
#[utoipa::path(
    post,
    path = "/v1/auth/login",
    request_body = LoginRequest,
    responses(
        (
            status = 200,
            description = "Signed in; the session cookie rides on the response",
            body = MeResponse
        ),
        (status = 400, description = "The body is not shaped right", body = ErrorEnvelope),
        (status = 401, description = "Wrong credentials, or an account that cannot sign in", body = ErrorEnvelope),
        (status = 429, description = "Too many failed sign-ins", body = ErrorEnvelope),
    )
)]
pub(crate) async fn login(
    State(auth): State<AuthState>,
    Client(client): Client,
    Json(request): Json<LoginRequest>,
) -> Response {
    match auth
        .service
        .login(&request.email, &request.password, &client)
        .await
    {
        Ok(session) => signed_in(&auth, &session.token, session.me),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// The signed-in person and their organization, capabilities included.
#[utoipa::path(
    get,
    path = "/v1/auth/me",
    responses(
        (status = 200, description = "The session's person and organization", body = MeResponse),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(crate) async fn me(State(auth): State<AuthState>, session: Session) -> Response {
    match auth.service.me(&session.ctx).await {
        Ok(me) => (
            StatusCode::OK,
            Json(MeResponse::from_me(
                me,
                &auth.capabilities,
                auth.upload_max_bytes,
            )),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Revokes the session behind the cookie when there is one, and always clears the cookie.
#[utoipa::path(
    post,
    path = "/v1/auth/logout",
    responses(
        (
            status = 204,
            description = "Signed out; the clearing cookie rides on the response",
            headers(("Set-Cookie" = String, description = "Clears achilles_session"))
        ),
        (status = 500, description = "The sign-out could not be recorded", body = ErrorEnvelope),
    )
)]
pub(crate) async fn logout(
    State(auth): State<AuthState>,
    SessionCookie(token): SessionCookie,
) -> Response {
    let outcome = match token.as_deref() {
        Some(token) => auth.service.logout(token).await,
        None => Ok(None),
    };
    match outcome {
        Ok(revoked_session) => {
            if let (Some(session_id), Some(gateway)) = (revoked_session, &auth.gateway) {
                gateway.disconnect_session(session_id);
            }
            let mut response = StatusCode::NO_CONTENT.into_response();
            cookie::clear_session(response.headers_mut(), auth.cookie_secure);
            response
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Sets an invited person's password, activates the account and signs them in.
#[utoipa::path(
    post,
    path = "/v1/auth/invites/accept",
    request_body = AcceptInviteRequest,
    responses(
        (
            status = 200,
            description = "Invite accepted; the session cookie rides on the response",
            body = MeResponse
        ),
        (status = 400, description = "A bad token, or a password outside the policy", body = ErrorEnvelope),
        (status = 409, description = "The address already belongs to a user", body = ErrorEnvelope),
        (status = 429, description = "Too many failed acceptances from one address", body = ErrorEnvelope),
    )
)]
pub(crate) async fn accept_invite(
    State(auth): State<AuthState>,
    Client(client): Client,
    Json(request): Json<AcceptInviteRequest>,
) -> Response {
    match auth
        .service
        .accept_invite(
            &request.token,
            &request.password,
            request.display_name.as_deref(),
            &client,
        )
        .await
    {
        Ok(session) => signed_in(&auth, &session.token, session.me),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Replaces a password through a reset link and revokes every session the user holds.
#[utoipa::path(
    post,
    path = "/v1/auth/password-resets/confirm",
    request_body = ConfirmPasswordResetRequest,
    responses(
        (
            status = 204,
            description = "Password replaced; the clearing cookie rides on the response"
        ),
        (status = 400, description = "A bad token, or a password outside the policy", body = ErrorEnvelope),
        (status = 429, description = "Too many failed confirmations from one address", body = ErrorEnvelope),
    )
)]
pub(crate) async fn confirm_password_reset(
    State(auth): State<AuthState>,
    Client(client): Client,
    Json(request): Json<ConfirmPasswordResetRequest>,
) -> Response {
    match auth
        .service
        .confirm_password_reset(&request.token, &request.password, &client)
        .await
    {
        Ok(user_id) => {
            if let Some(gateway) = &auth.gateway {
                gateway.disconnect_user(user_id, None);
            }
            let mut response = StatusCode::NO_CONTENT.into_response();
            cookie::clear_session(response.headers_mut(), auth.cookie_secure);
            response
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// The `200 Me` plus `Set-Cookie` shape shared by sign-in and invite acceptance.
fn signed_in(auth: &AuthState, token: &str, me: Me) -> Response {
    let mut response = (
        StatusCode::OK,
        Json(MeResponse::from_me(
            me,
            &auth.capabilities,
            auth.upload_max_bytes,
        )),
    )
        .into_response();
    cookie::set_session(
        response.headers_mut(),
        token,
        auth.session_ttl,
        auth.cookie_secure,
    );
    response
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn debug_output_hides_secrets_and_personal_data() {
        let login = LoginRequest {
            email: "ada@example.test".to_owned(),
            password: "secret-password".to_owned(),
        };
        let text = format!("{login:?}");
        assert!(!text.contains("ada@example.test"), "{text}");
        assert!(!text.contains("secret-password"), "{text}");

        let accept = AcceptInviteRequest {
            token: "secret-token-value".to_owned(),
            password: "secret-password".to_owned(),
            display_name: Some("Ada Lovelace".to_owned()),
        };
        let text = format!("{accept:?}");
        assert!(!text.contains("Ada Lovelace"), "{text}");
        assert!(!text.contains("secret-token-value"), "{text}");
        assert!(!text.contains("secret-password"), "{text}");

        let confirm = ConfirmPasswordResetRequest {
            token: "secret-token-value".to_owned(),
            password: "secret-password".to_owned(),
        };
        let text = format!("{confirm:?}");
        assert!(!text.contains("secret-token-value"), "{text}");
        assert!(!text.contains("secret-password"), "{text}");
    }
}
