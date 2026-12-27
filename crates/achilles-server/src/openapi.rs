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
use crate::ws::handlers::WsTicketResponse;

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
        crate::blobs::handlers::cancel_blob,
        crate::blobs::handlers::complete_blob,
        crate::blobs::handlers::download_blob,
        crate::blobs::multipart::status,
        crate::blobs::multipart::abort,
        crate::blobs::multipart::part_urls,
        crate::blobs::multipart::complete,
        crate::ws::handlers::issue_ticket,
        crate::crdt::handlers::issue_document_ticket,
        crate::crdt::handlers::document_state,
        crate::crdt::versions::list_document_versions,
        crate::crdt::versions::name_live_document_version,
        crate::crdt::versions::name_document_version,
        crate::crdt::version_state::document_version_state,
        crate::crdt::restore::restore_document_version,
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
        crate::blobs::multipart::MultipartUploadResource,
        crate::blobs::multipart::MultipartUploadState,
        crate::blobs::multipart::UploadedPart,
        crate::blobs::multipart::MultipartUploadResponse,
        crate::blobs::multipart::PartUrlsRequest,
        crate::blobs::multipart::PartUrlsResponse,
        crate::blobs::multipart::PartUrl,
        crate::blobs::multipart::CompleteMultipartRequest,
        crate::blobs::multipart::CompletedPartRequest,
        WsTicketResponse,
        crate::crdt::versions::DocumentVersion,
        crate::crdt::versions::DocumentVersionAuthor,
        crate::crdt::versions::DocumentVersionKind,
        crate::crdt::versions::DocumentVersionList,
        crate::crdt::versions::NameVersionRequest,
        crate::crdt::restore::RestoreVersionRequest,
        crate::crdt::restore::RestoredDocumentVersion,
    ))
)]
struct ApiDoc;

/// Serializes the OpenAPI document as pretty JSON followed by a single newline.
pub fn spec_json() -> Result<String, serde_json::Error> {
    let mut doc = ApiDoc::openapi();
    doc.merge(crate::org::openapi());
    doc.merge(crate::calendar::openapi());
    doc.merge(crate::chat::openapi());
    doc.merge(crate::notifications::openapi());
    doc.merge(crate::meetings::openapi());
    doc.merge(crate::calls::openapi());
    doc.merge(crate::workspace::openapi());
    doc.merge(crate::docs::openapi());
    doc.merge(crate::office::openapi());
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
        assert!(paths["/v1/blobs/{id}"]["delete"]["responses"]["204"].is_object());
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

    #[test]
    fn openapi_documents_ws_ticket_and_omits_ws_upgrade() {
        let doc: serde_json::Value = serde_json::from_str(&spec_json().unwrap()).unwrap();
        let paths = &doc["paths"];
        let ticket = &paths["/v1/ws-ticket"]["post"]["responses"];
        assert!(ticket["201"].is_object());
        assert!(ticket["401"].is_object());
        assert!(ticket["403"].is_object());
        assert!(ticket["503"].is_object());
        assert!(paths["/v1/ws"].is_null());

        let schema = &doc["components"]["schemas"]["WsTicketResponse"];
        assert!(schema.is_object());
        let props = &schema["properties"];
        assert!(props["ticket"].is_object());
        assert!(props["expiresAt"].is_object());
    }
}
