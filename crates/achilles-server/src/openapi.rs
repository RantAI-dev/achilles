use utoipa::OpenApi;

use crate::auth::handlers::{
    AcceptInviteRequest, ConfirmPasswordResetRequest, LoginRequest, MeOrganization, MeResponse,
    MeUser, OrgRole,
};
use crate::middleware::{ErrorBody, ErrorEnvelope};
use crate::ready::{HealthBody, ReadyBody, ReadyChecks};

#[derive(OpenApi)]
#[openapi(
    info(title = "Achilles API", version = env!("CARGO_PKG_VERSION")),
    paths(
        crate::ready::health,
        crate::ready::ready,
        crate::auth::handlers::login,
        crate::auth::handlers::logout,
        crate::auth::handlers::me,
        crate::auth::handlers::accept_invite,
        crate::auth::handlers::confirm_password_reset,
    ),
    components(schemas(
        HealthBody,
        ReadyBody,
        ReadyChecks,
        ErrorEnvelope,
        ErrorBody,
        achilles_core::error::FieldError,
        LoginRequest,
        AcceptInviteRequest,
        ConfirmPasswordResetRequest,
        MeResponse,
        MeUser,
        MeOrganization,
        OrgRole,
    ))
)]
struct ApiDoc;

/// Serializes the OpenAPI document as pretty JSON followed by a single newline.
pub fn spec_json() -> Result<String, serde_json::Error> {
    let mut doc = ApiDoc::openapi();
    doc.merge(crate::org::openapi());
    let mut json = serde_json::to_string_pretty(&doc)?;
    json.push('\n');
    Ok(json)
}
