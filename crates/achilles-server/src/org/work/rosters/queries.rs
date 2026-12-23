//! Work team directory, team contexts, person role profiles, personal pins, and workflow settings.
use achilles_tasks::{
    Page, PageQuery, Result, parse_id,
    rosters::{
        self, PersonRoleRow, TeamContextRow, TeamSettings, TeamStageLabels, UpdateTeamSettings,
        WorkTeamSummary, WorkTeamsQuery,
    },
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{StatusCode, Uri},
    routing::{get, put},
};

use super::super::{OrgCaller, OrgState};
use super::query::{page_query, work_teams_query};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_work_teams,
        list_team_contexts,
        list_person_roles,
        pin_team,
        unpin_team,
        get_team_settings,
        update_team_settings,
    ),
    components(schemas(
        TeamStageLabels,
        TeamSettings,
        UpdateTeamSettings,
        WorkTeamSummary,
        TeamContextRow,
        PersonRoleRow,
        Page<WorkTeamSummary>,
        Page<TeamContextRow>,
        Page<PersonRoleRow>,
    ))
)]
pub(super) struct QueriesDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route("/v1/work-teams", get(list_work_teams))
        .route("/v1/work-teams/{teamId}/contexts", get(list_team_contexts))
        .route(
            "/v1/work-teams/{teamId}/settings",
            get(get_team_settings).patch(update_team_settings),
        )
        .route("/v1/work-people/{userId}/roles", get(list_person_roles))
        .route(
            "/v1/me/work-team-pins/{teamId}",
            put(pin_team).delete(unpin_team),
        )
}

#[utoipa::path(
    get,
    path = "/v1/work-teams",
    params(WorkTeamsQuery),
    responses((status = 200, body = Page<WorkTeamSummary>))
)]
async fn list_work_teams(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: Uri,
) -> Result<Json<Page<WorkTeamSummary>>> {
    let query = work_teams_query(uri.query())?;
    Ok(Json(rosters::list_work_teams(&s.pool, &c, query).await?))
}

#[utoipa::path(
    get,
    path = "/v1/work-teams/{teamId}/contexts",
    params(("teamId" = String, Path), PageQuery),
    responses((status = 200, body = Page<TeamContextRow>))
)]
async fn list_team_contexts(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(team_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<TeamContextRow>>> {
    let tid = parse_id(&team_id, "teamId")?;
    let page = page_query(uri.query())?;
    Ok(Json(
        rosters::list_team_contexts(&s.pool, &c, tid, page).await?,
    ))
}

#[utoipa::path(
    get,
    path = "/v1/work-people/{userId}/roles",
    params(("userId" = String, Path), PageQuery),
    responses((status = 200, body = Page<PersonRoleRow>))
)]
async fn list_person_roles(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(user_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<PersonRoleRow>>> {
    let uid = parse_id(&user_id, "userId")?;
    let page = page_query(uri.query())?;
    Ok(Json(
        rosters::list_person_roles(&s.pool, &c, uid, page).await?,
    ))
}

#[utoipa::path(
    put,
    path = "/v1/me/work-team-pins/{teamId}",
    params(("teamId" = String, Path)),
    responses((status = 204))
)]
async fn pin_team(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(team_id): Path<String>,
) -> Result<StatusCode> {
    let tid = parse_id(&team_id, "teamId")?;
    rosters::pin_team(&s.pool, &c, tid).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    delete,
    path = "/v1/me/work-team-pins/{teamId}",
    params(("teamId" = String, Path)),
    responses((status = 204))
)]
async fn unpin_team(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(team_id): Path<String>,
) -> Result<StatusCode> {
    let tid = parse_id(&team_id, "teamId")?;
    rosters::unpin_team(&s.pool, &c, tid).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get,
    path = "/v1/work-teams/{teamId}/settings",
    params(("teamId" = String, Path)),
    responses((status = 200, body = TeamSettings))
)]
async fn get_team_settings(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(team_id): Path<String>,
) -> Result<Json<TeamSettings>> {
    let tid = parse_id(&team_id, "teamId")?;
    Ok(Json(rosters::get_settings(&s.pool, &c, tid).await?))
}

#[utoipa::path(
    patch,
    path = "/v1/work-teams/{teamId}/settings",
    params(("teamId" = String, Path)),
    request_body = UpdateTeamSettings,
    responses((status = 200, body = TeamSettings))
)]
async fn update_team_settings(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(team_id): Path<String>,
    Json(input): Json<UpdateTeamSettings>,
) -> Result<Json<TeamSettings>> {
    let tid = parse_id(&team_id, "teamId")?;
    Ok(Json(
        rosters::update_settings(&s.pool, &c, tid, input).await?,
    ))
}
