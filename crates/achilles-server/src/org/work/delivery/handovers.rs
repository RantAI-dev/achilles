//! Handover review and project archive/restore/reopen endpoints.
use crate::org::work::{OrgCaller, OrgState, request_key};
use achilles_tasks::{
    Page, PageQuery, Result,
    contexts::WorkProject,
    delivery::handovers::{
        self, DecideHandover, NewHandover, ProjectHandover, ProjectVersionAction, ReopenProject,
    },
    parse_id,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_handovers,
        submit_handover,
        decide_handover,
        archive_project,
        restore_project,
        reopen_project,
    ),
    components(schemas(
        ProjectHandover,
        NewHandover,
        DecideHandover,
        ProjectVersionAction,
        ReopenProject,
        Page<ProjectHandover>,
    ))
)]
pub(super) struct HandoversDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/projects/{projectId}/handovers",
            get(list_handovers).post(submit_handover),
        )
        .route("/v1/handovers/{handoverId}/decide", post(decide_handover))
        .route("/v1/projects/{projectId}/archive", post(archive_project))
        .route("/v1/projects/{projectId}/restore", post(restore_project))
        .route("/v1/projects/{projectId}/reopen", post(reopen_project))
}

#[utoipa::path(get, path = "/v1/projects/{projectId}/handovers", params(("projectId" = String, Path), PageQuery), responses((status = 200, body = Page<ProjectHandover>)))]
async fn list_handovers(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
    uri: axum::http::Uri,
) -> Result<Json<Page<ProjectHandover>>> {
    Ok(Json(
        handovers::list_handovers(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            super::super::pagination(&uri)?,
        )
        .await?,
    ))
}

#[utoipa::path(post, path = "/v1/projects/{projectId}/handovers", params(("projectId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = NewHandover, responses((status = 201, body = ProjectHandover)))]
async fn submit_handover(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(input): Json<NewHandover>,
) -> Result<(StatusCode, Json<ProjectHandover>)> {
    Ok((
        StatusCode::CREATED,
        Json(
            handovers::submit_handover(
                &s.pool,
                &c,
                parse_id(&project_id, "projectId")?,
                request_key(&headers)?,
                input,
            )
            .await?,
        ),
    ))
}

#[utoipa::path(post, path = "/v1/handovers/{handoverId}/decide", params(("handoverId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = DecideHandover, responses((status = 200, body = ProjectHandover)))]
async fn decide_handover(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(handover_id): Path<String>,
    Json(input): Json<DecideHandover>,
) -> Result<Json<ProjectHandover>> {
    Ok(Json(
        handovers::decide_handover(
            &s.pool,
            &c,
            parse_id(&handover_id, "handoverId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}

#[utoipa::path(post, path = "/v1/projects/{projectId}/archive", params(("projectId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = ProjectVersionAction, responses((status = 200, body = WorkProject)))]
async fn archive_project(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(input): Json<ProjectVersionAction>,
) -> Result<Json<WorkProject>> {
    Ok(Json(
        handovers::archive_project(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}

#[utoipa::path(post, path = "/v1/projects/{projectId}/restore", params(("projectId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = ProjectVersionAction, responses((status = 200, body = WorkProject)))]
async fn restore_project(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(input): Json<ProjectVersionAction>,
) -> Result<Json<WorkProject>> {
    Ok(Json(
        handovers::restore_project(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}

#[utoipa::path(post, path = "/v1/projects/{projectId}/reopen", params(("projectId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = ReopenProject, responses((status = 200, body = WorkProject)))]
async fn reopen_project(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(input): Json<ReopenProject>,
) -> Result<Json<WorkProject>> {
    Ok(Json(
        handovers::reopen_project(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}
