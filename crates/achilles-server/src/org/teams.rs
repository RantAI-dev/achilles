//! Teams and their rosters under `/v1/teams*`.

use axum::Router;

use super::OrgState;

/// This area's OpenAPI paths and schemas.
#[derive(utoipa::OpenApi)]
#[openapi()]
pub(crate) struct TeamsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
}
