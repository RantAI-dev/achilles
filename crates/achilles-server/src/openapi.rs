use utoipa::OpenApi;

use crate::auth::handlers::{
    AcceptInviteRequest, ConfirmPasswordResetRequest, LoginRequest, MeOrganization, MeResponse,
    MeUser, OrgRole,
};
use crate::blobs::handlers::{
    BlobResource, BlobResponse, BlobStatus, CreateBlobRequest, CreateBlobResponse,
    DownloadBlobResponse, DownloadTarget, UploadHeader, UploadTarget,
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
        crate::blobs::handlers::create_blob,
        crate::blobs::handlers::get_blob,
        crate::blobs::handlers::complete_blob,
        crate::blobs::handlers::download_blob,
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
        CreateBlobRequest,
        CreateBlobResponse,
        UploadTarget,
        UploadHeader,
        BlobResponse,
        DownloadBlobResponse,
        DownloadTarget,
        BlobResource,
        BlobStatus,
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn openapi_documents_all_four_blob_paths() {
        let doc: serde_json::Value = serde_json::from_str(&spec_json().unwrap()).unwrap();
        let paths = &doc["paths"];
        assert!(paths["/v1/blobs"]["post"]["responses"]["201"].is_object());
        assert!(paths["/v1/blobs"]["post"]["responses"]["503"].is_object());
        assert!(paths["/v1/blobs/{id}"]["get"]["responses"]["200"].is_object());
        assert!(paths["/v1/blobs/{id}/complete"]["post"]["responses"]["200"].is_object());
        assert!(paths["/v1/blobs/{id}/download"]["get"]["responses"]["200"].is_object());

        let schemas = &doc["components"]["schemas"];
        for name in [
            "CreateBlobRequest",
            "CreateBlobResponse",
            "UploadTarget",
            "UploadHeader",
            "BlobResponse",
            "DownloadBlobResponse",
            "DownloadTarget",
            "BlobResource",
            "BlobStatus",
        ] {
            assert!(schemas[name].is_object(), "missing schema {name}");
        }
        assert_eq!(schemas["CreateBlobRequest"]["additionalProperties"], false);
    }
}
