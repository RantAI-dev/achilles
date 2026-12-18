//! Project sprint planning, start snapshot, finish snapshot, and carry-over endpoints.
use crate::org::work::{OrgCaller, OrgState, request_key};
use achilles_tasks::{
    Page, PageQuery, Result,
    delivery::sprints::{
        self, FinishSprint, NewSprint, ReplaceSprintItems, SprintSnapshot, StartSprint, WorkSprint,
        WorkSprintDetail,
    },
    parse_id,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post, put},
};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_sprints,
        create_sprint,
        get_sprint,
        replace_sprint_items,
        start_sprint,
        finish_sprint,
    ),
    components(schemas(
        WorkSprint,
        WorkSprintDetail,
        SprintSnapshot,
        NewSprint,
        ReplaceSprintItems,
        StartSprint,
        FinishSprint,
        Page<WorkSprint>,
    ))
)]
pub(super) struct SprintsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/projects/{projectId}/sprints",
            get(list_sprints).post(create_sprint),
        )
        .route("/v1/sprints/{sprintId}", get(get_sprint))
        .route("/v1/sprints/{sprintId}/items", put(replace_sprint_items))
        .route("/v1/sprints/{sprintId}/start", post(start_sprint))
        .route("/v1/sprints/{sprintId}/finish", post(finish_sprint))
}

#[utoipa::path(get, path = "/v1/projects/{projectId}/sprints", params(("projectId" = String, Path), PageQuery), responses((status = 200, body = Page<WorkSprint>)))]
async fn list_sprints(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
    uri: axum::http::Uri,
) -> Result<Json<Page<WorkSprint>>> {
    Ok(Json(
        sprints::list_sprints(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            super::super::pagination(&uri)?,
        )
        .await?,
    ))
}

#[utoipa::path(post, path = "/v1/projects/{projectId}/sprints", params(("projectId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = NewSprint, responses((status = 201, body = WorkSprint)))]
async fn create_sprint(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(input): Json<NewSprint>,
) -> Result<(StatusCode, Json<WorkSprint>)> {
    Ok((
        StatusCode::CREATED,
        Json(
            sprints::create_sprint(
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

#[utoipa::path(get, path = "/v1/sprints/{sprintId}", params(("sprintId" = String, Path)), responses((status = 200, body = WorkSprintDetail)))]
async fn get_sprint(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(sprint_id): Path<String>,
) -> Result<Json<WorkSprintDetail>> {
    Ok(Json(
        sprints::get_sprint(&s.pool, &c, parse_id(&sprint_id, "sprintId")?).await?,
    ))
}

#[utoipa::path(put, path = "/v1/sprints/{sprintId}/items", params(("sprintId" = String, Path)), request_body = ReplaceSprintItems, responses((status = 200, body = WorkSprintDetail)))]
async fn replace_sprint_items(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(sprint_id): Path<String>,
    Json(input): Json<ReplaceSprintItems>,
) -> Result<Json<WorkSprintDetail>> {
    Ok(Json(
        sprints::replace_sprint_items(&s.pool, &c, parse_id(&sprint_id, "sprintId")?, input)
            .await?,
    ))
}

#[utoipa::path(post, path = "/v1/sprints/{sprintId}/start", params(("sprintId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = StartSprint, responses((status = 200, body = WorkSprintDetail)))]
async fn start_sprint(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(sprint_id): Path<String>,
    Json(input): Json<StartSprint>,
) -> Result<Json<WorkSprintDetail>> {
    Ok(Json(
        sprints::start_sprint(
            &s.pool,
            &c,
            parse_id(&sprint_id, "sprintId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}

#[utoipa::path(post, path = "/v1/sprints/{sprintId}/finish", params(("sprintId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = FinishSprint, responses((status = 200, body = WorkSprintDetail)))]
async fn finish_sprint(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(sprint_id): Path<String>,
    Json(input): Json<FinishSprint>,
) -> Result<Json<WorkSprintDetail>> {
    Ok(Json(
        sprints::finish_sprint(
            &s.pool,
            &c,
            parse_id(&sprint_id, "sprintId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}
