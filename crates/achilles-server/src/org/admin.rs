//! Owner and admin endpoints under `/v1/admin/*`.

use axum::Router;

use super::OrgState;

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi()]
pub(crate) struct AdminDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
}
