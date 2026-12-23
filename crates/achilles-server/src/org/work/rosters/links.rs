//! Project and product team participation routes (`/v1/{projects|products}/{id}/teams*`).
use achilles_tasks::{
    Page, Result, parse_id,
    rosters::{
        self, ContextKind, CreateTeamLink, ExpectedVersionQuery, TeamLink, TeamParticipant,
        TeamParticipantInput, TeamRosterQuery, TeamRosterRow, UpdateTeamLink,
    },
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    routing::{get, patch},
};

use super::super::{OrgCaller, OrgState, request_key};
use super::query::{expected_version_query, roster_query};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_project_teams,
        link_project_team,
        update_project_team,
        unlink_project_team,
        list_product_teams,
        link_product_team,
        update_product_team,
        unlink_product_team,
    ),
    components(schemas(
        TeamParticipantInput,
        TeamParticipant,
        CreateTeamLink,
        UpdateTeamLink,
        TeamLink,
        TeamRosterRow,
        Page<TeamRosterRow>,
    ))
)]
pub(super) struct LinksDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/projects/{projectId}/teams",
            get(list_project_teams).post(link_project_team),
        )
        .route(
            "/v1/projects/{projectId}/teams/{teamId}",
            patch(update_project_team).delete(unlink_project_team),
        )
        .route(
            "/v1/products/{productId}/teams",
            get(list_product_teams).post(link_product_team),
        )
        .route(
            "/v1/products/{productId}/teams/{teamId}",
            patch(update_product_team).delete(unlink_product_team),
        )
}

#[utoipa::path(
    get,
    path = "/v1/projects/{projectId}/teams",
    params(("projectId" = String, Path), TeamRosterQuery),
    responses((status = 200, body = Page<TeamRosterRow>))
)]
async fn list_project_teams(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<TeamRosterRow>>> {
    let id = parse_id(&project_id, "projectId")?;
    let query = roster_query(uri.query())?;
    Ok(Json(
        rosters::list_team_links(&s.pool, &c, ContextKind::Project, id, query).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/projects/{projectId}/teams",
    params(("projectId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = CreateTeamLink,
    responses((status = 201, body = TeamLink))
)]
async fn link_project_team(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<CreateTeamLink>,
) -> Result<(StatusCode, Json<TeamLink>)> {
    let id = parse_id(&project_id, "projectId")?;
    let link = rosters::link_team(
        &s.pool,
        &c,
        ContextKind::Project,
        id,
        request_key(&headers)?,
        input,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(link)))
}

#[utoipa::path(
    patch,
    path = "/v1/projects/{projectId}/teams/{teamId}",
    params(("projectId" = String, Path), ("teamId" = String, Path)),
    request_body = UpdateTeamLink,
    responses((status = 200, body = TeamLink))
)]
async fn update_project_team(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((project_id, team_id)): Path<(String, String)>,
    Json(input): Json<UpdateTeamLink>,
) -> Result<Json<TeamLink>> {
    let pid = parse_id(&project_id, "projectId")?;
    let tid = parse_id(&team_id, "teamId")?;
    Ok(Json(
        rosters::update_team_link(&s.pool, &c, ContextKind::Project, pid, tid, input).await?,
    ))
}

#[utoipa::path(
    delete,
    path = "/v1/projects/{projectId}/teams/{teamId}",
    params(("projectId" = String, Path), ("teamId" = String, Path), ExpectedVersionQuery),
    responses((status = 204))
)]
async fn unlink_project_team(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((project_id, team_id)): Path<(String, String)>,
    uri: Uri,
) -> Result<StatusCode> {
    let pid = parse_id(&project_id, "projectId")?;
    let tid = parse_id(&team_id, "teamId")?;
    let query = expected_version_query(uri.query())?;
    rosters::unlink_team(&s.pool, &c, ContextKind::Project, pid, tid, query).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get,
    path = "/v1/products/{productId}/teams",
    params(("productId" = String, Path), TeamRosterQuery),
    responses((status = 200, body = Page<TeamRosterRow>))
)]
async fn list_product_teams(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(product_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<TeamRosterRow>>> {
    let id = parse_id(&product_id, "productId")?;
    let query = roster_query(uri.query())?;
    Ok(Json(
        rosters::list_team_links(&s.pool, &c, ContextKind::Product, id, query).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/products/{productId}/teams",
    params(("productId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = CreateTeamLink,
    responses((status = 201, body = TeamLink))
)]
async fn link_product_team(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(product_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<CreateTeamLink>,
) -> Result<(StatusCode, Json<TeamLink>)> {
    let id = parse_id(&product_id, "productId")?;
    let link = rosters::link_team(
        &s.pool,
        &c,
        ContextKind::Product,
        id,
        request_key(&headers)?,
        input,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(link)))
}

#[utoipa::path(
    patch,
    path = "/v1/products/{productId}/teams/{teamId}",
    params(("productId" = String, Path), ("teamId" = String, Path)),
    request_body = UpdateTeamLink,
    responses((status = 200, body = TeamLink))
)]
async fn update_product_team(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((product_id, team_id)): Path<(String, String)>,
    Json(input): Json<UpdateTeamLink>,
) -> Result<Json<TeamLink>> {
    let pid = parse_id(&product_id, "productId")?;
    let tid = parse_id(&team_id, "teamId")?;
    Ok(Json(
        rosters::update_team_link(&s.pool, &c, ContextKind::Product, pid, tid, input).await?,
    ))
}

#[utoipa::path(
    delete,
    path = "/v1/products/{productId}/teams/{teamId}",
    params(("productId" = String, Path), ("teamId" = String, Path), ExpectedVersionQuery),
    responses((status = 204))
)]
async fn unlink_product_team(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((product_id, team_id)): Path<(String, String)>,
    uri: Uri,
) -> Result<StatusCode> {
    let pid = parse_id(&product_id, "productId")?;
    let tid = parse_id(&team_id, "teamId")?;
    let query = expected_version_query(uri.query())?;
    rosters::unlink_team(&s.pool, &c, ContextKind::Product, pid, tid, query).await?;
    Ok(StatusCode::NO_CONTENT)
}
