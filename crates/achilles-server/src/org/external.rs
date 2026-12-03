//! External contacts under `/v1/contacts/external*`.

use axum::Router;

use super::OrgState;

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi()]
pub(crate) struct ExternalDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
}
