//! HTTP routing and OpenAPI composition for Work v7 team rosters, contributors, settings,
//! contexts, person role profiles, personal pins, and atomic team creation.
mod contributors;
mod create_team;
mod links;
mod queries;
mod query;

use axum::Router;
use utoipa::OpenApi;

use super::super::OrgState;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .merge(links::router())
        .merge(contributors::router())
        .merge(queries::router())
        .merge(create_team::router())
}

pub(super) fn openapi() -> utoipa::openapi::OpenApi {
    let mut doc = links::LinksDoc::openapi();
    doc.merge(contributors::ContributorsDoc::openapi());
    doc.merge(queries::QueriesDoc::openapi());
    doc.merge(create_team::CreateTeamDoc::openapi());
    doc
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openapi_publishes_all_roster_paths() {
        let doc = openapi();
        for path in [
            "/v1/projects/{projectId}/teams",
            "/v1/projects/{projectId}/teams/{teamId}",
            "/v1/products/{productId}/teams",
            "/v1/products/{productId}/teams/{teamId}",
            "/v1/projects/{projectId}/contributors",
            "/v1/projects/{projectId}/contributors/{userId}",
            "/v1/products/{productId}/contributors",
            "/v1/products/{productId}/contributors/{userId}",
            "/v1/work-teams",
            "/v1/work-teams/{teamId}/contexts",
            "/v1/work-teams/{teamId}/settings",
            "/v1/work-people/{userId}/roles",
            "/v1/me/work-team-pins/{teamId}",
        ] {
            assert!(
                doc.paths.paths.contains_key(path),
                "missing OpenAPI path: {path}"
            );
        }
    }
}
