//! The internal directory under `/v1/contacts/directory*`.

use axum::Router;

use super::OrgState;

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi()]
pub(crate) struct DirectoryDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
}
