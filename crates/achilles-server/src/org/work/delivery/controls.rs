//! Project controls endpoints: health summary, milestones, baseline target changes, budgets, risks.
use crate::org::work::{OrgCaller, OrgState, request_key};
use achilles_tasks::{
    Page, PageQuery, Result,
    delivery::{
        Money,
        controls::{
            self, NewMilestone, NewRisk, NewTargetChange, PatchMilestone, PatchRisk, ProjectBudget,
            ProjectControls, ProjectMilestone, ProjectRisk, ProjectTargetChange,
            RecordBudgetPayment, UpsertBudget,
        },
    },
    parse_id,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, patch, post},
};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        get_controls,
        list_milestones,
        create_milestone,
        update_milestone,
        list_target_changes,
        record_target_change,
        get_budget,
        upsert_budget,
        record_budget_payment,
        list_risks,
        create_risk,
        update_risk,
    ),
    components(schemas(
        Money,
        ProjectControls,
        ProjectMilestone,
        NewMilestone,
        PatchMilestone,
        ProjectTargetChange,
        NewTargetChange,
        ProjectBudget,
        UpsertBudget,
        RecordBudgetPayment,
        ProjectRisk,
        NewRisk,
        PatchRisk,
        Page<ProjectMilestone>,
        Page<ProjectTargetChange>,
        Page<ProjectRisk>,
    ))
)]
pub(super) struct ControlsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route("/v1/projects/{projectId}/controls", get(get_controls))
        .route(
            "/v1/projects/{projectId}/milestones",
            get(list_milestones).post(create_milestone),
        )
        .route(
            "/v1/projects/{projectId}/milestones/{milestoneId}",
            patch(update_milestone),
        )
        .route(
            "/v1/projects/{projectId}/target-changes",
            get(list_target_changes).post(record_target_change),
        )
        .route(
            "/v1/projects/{projectId}/budget",
            get(get_budget).put(upsert_budget),
        )
        .route(
            "/v1/projects/{projectId}/budget/payments",
            post(record_budget_payment),
        )
        .route(
            "/v1/projects/{projectId}/risks",
            get(list_risks).post(create_risk),
        )
        .route(
            "/v1/projects/{projectId}/risks/{riskId}",
            patch(update_risk),
        )
}

#[utoipa::path(get, path = "/v1/projects/{projectId}/controls", params(("projectId" = String, Path)), responses((status = 200, body = ProjectControls)))]
async fn get_controls(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
) -> Result<Json<ProjectControls>> {
    Ok(Json(
        controls::get_controls(&s.pool, &c, parse_id(&project_id, "projectId")?).await?,
    ))
}

#[utoipa::path(get, path = "/v1/projects/{projectId}/milestones", params(("projectId" = String, Path), PageQuery), responses((status = 200, body = Page<ProjectMilestone>)))]
async fn list_milestones(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
    uri: axum::http::Uri,
) -> Result<Json<Page<ProjectMilestone>>> {
    Ok(Json(
        controls::list_milestones(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            super::super::pagination(&uri)?,
        )
        .await?,
    ))
}

#[utoipa::path(post, path = "/v1/projects/{projectId}/milestones", params(("projectId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = NewMilestone, responses((status = 201, body = ProjectMilestone)))]
async fn create_milestone(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(input): Json<NewMilestone>,
) -> Result<(StatusCode, Json<ProjectMilestone>)> {
    Ok((
        StatusCode::CREATED,
        Json(
            controls::create_milestone(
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

#[utoipa::path(patch, path = "/v1/projects/{projectId}/milestones/{milestoneId}", params(("projectId" = String, Path), ("milestoneId" = String, Path)), request_body = PatchMilestone, responses((status = 200, body = ProjectMilestone)))]
async fn update_milestone(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((project_id, milestone_id)): Path<(String, String)>,
    Json(input): Json<PatchMilestone>,
) -> Result<Json<ProjectMilestone>> {
    Ok(Json(
        controls::update_milestone(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            parse_id(&milestone_id, "milestoneId")?,
            input,
        )
        .await?,
    ))
}

#[utoipa::path(get, path = "/v1/projects/{projectId}/target-changes", params(("projectId" = String, Path), PageQuery), responses((status = 200, body = Page<ProjectTargetChange>)))]
async fn list_target_changes(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
    uri: axum::http::Uri,
) -> Result<Json<Page<ProjectTargetChange>>> {
    Ok(Json(
        controls::list_target_changes(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            super::super::pagination(&uri)?,
        )
        .await?,
    ))
}

#[utoipa::path(post, path = "/v1/projects/{projectId}/target-changes", params(("projectId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = NewTargetChange, responses((status = 201, body = ProjectTargetChange)))]
async fn record_target_change(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(input): Json<NewTargetChange>,
) -> Result<(StatusCode, Json<ProjectTargetChange>)> {
    Ok((
        StatusCode::CREATED,
        Json(
            controls::record_target_change(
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

#[utoipa::path(get, path = "/v1/projects/{projectId}/budget", params(("projectId" = String, Path)), responses((status = 200, body = ProjectBudget)))]
async fn get_budget(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
) -> Result<Json<ProjectBudget>> {
    Ok(Json(
        controls::get_budget(&s.pool, &c, parse_id(&project_id, "projectId")?).await?,
    ))
}

#[utoipa::path(put, path = "/v1/projects/{projectId}/budget", params(("projectId" = String, Path)), request_body = UpsertBudget, responses((status = 200, body = ProjectBudget)))]
async fn upsert_budget(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
    Json(input): Json<UpsertBudget>,
) -> Result<Json<ProjectBudget>> {
    Ok(Json(
        controls::upsert_budget(&s.pool, &c, parse_id(&project_id, "projectId")?, input).await?,
    ))
}

#[utoipa::path(post, path = "/v1/projects/{projectId}/budget/payments", params(("projectId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = RecordBudgetPayment, responses((status = 200, body = ProjectBudget)))]
async fn record_budget_payment(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(input): Json<RecordBudgetPayment>,
) -> Result<Json<ProjectBudget>> {
    Ok(Json(
        controls::record_budget_payment(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}

#[utoipa::path(get, path = "/v1/projects/{projectId}/risks", params(("projectId" = String, Path), PageQuery), responses((status = 200, body = Page<ProjectRisk>)))]
async fn list_risks(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
    uri: axum::http::Uri,
) -> Result<Json<Page<ProjectRisk>>> {
    Ok(Json(
        controls::list_risks(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            super::super::pagination(&uri)?,
        )
        .await?,
    ))
}

#[utoipa::path(post, path = "/v1/projects/{projectId}/risks", params(("projectId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = NewRisk, responses((status = 201, body = ProjectRisk)))]
async fn create_risk(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(project_id): Path<String>,
    Json(input): Json<NewRisk>,
) -> Result<(StatusCode, Json<ProjectRisk>)> {
    Ok((
        StatusCode::CREATED,
        Json(
            controls::create_risk(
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

#[utoipa::path(patch, path = "/v1/projects/{projectId}/risks/{riskId}", params(("projectId" = String, Path), ("riskId" = String, Path)), request_body = PatchRisk, responses((status = 200, body = ProjectRisk)))]
async fn update_risk(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((project_id, risk_id)): Path<(String, String)>,
    Json(input): Json<PatchRisk>,
) -> Result<Json<ProjectRisk>> {
    Ok(Json(
        controls::update_risk(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            parse_id(&risk_id, "riskId")?,
            input,
        )
        .await?,
    ))
}
