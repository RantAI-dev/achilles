//! Goals, initiatives, metrics, observations, and follow-up endpoints.
use super::super::{OrgCaller, OrgState, request_key};
use super::{parse_page_query, parse_u32, query_pairs};
use achilles_tasks::{
    Page, PageQuery, Result,
    catalog::outcomes::{
        self, GoalDetail, InitiativeDetail, KeyResultDetail, ListMetricsQuery, MetricDetail,
        MetricObservation, NewGoal, NewInitiative, NewKeyResultInput, NewMetric, NewObservation,
        NewObservationFollowup, ObservationFollowup, UpdateGoal,
    },
    invalid, parse_id,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    routing::{get, post},
};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_goals,
        create_goal,
        get_goal,
        update_goal,
        list_initiatives,
        create_initiative,
        get_initiative,
        list_metrics,
        create_metric,
        get_metric,
        list_observations,
        record_observation,
        create_followup
    ),
    components(schemas(
        NewKeyResultInput,
        NewGoal,
        UpdateGoal,
        KeyResultDetail,
        GoalDetail,
        NewInitiative,
        InitiativeDetail,
        NewMetric,
        NewObservation,
        MetricObservation,
        MetricDetail,
        NewObservationFollowup,
        ObservationFollowup,
        Page<GoalDetail>,
        Page<InitiativeDetail>,
        Page<MetricDetail>,
        Page<MetricObservation>
    ))
)]
pub(super) struct OutcomeDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route("/v1/goals", get(list_goals).post(create_goal))
        .route("/v1/goals/{goalId}", get(get_goal).patch(update_goal))
        .route(
            "/v1/initiatives",
            get(list_initiatives).post(create_initiative),
        )
        .route("/v1/initiatives/{initiativeId}", get(get_initiative))
        .route("/v1/metrics", get(list_metrics).post(create_metric))
        .route("/v1/metrics/{metricId}", get(get_metric))
        .route(
            "/v1/metrics/{metricId}/observations",
            get(list_observations).post(record_observation),
        )
        .route(
            "/v1/observations/{observationId}/follow-ups",
            post(create_followup),
        )
}

#[utoipa::path(
    get,
    path = "/v1/goals",
    params(PageQuery),
    responses((status = 200, body = Page<GoalDetail>))
)]
async fn list_goals(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: Uri,
) -> Result<Json<Page<GoalDetail>>> {
    let query = parse_page_query(&uri)?;
    Ok(Json(outcomes::list_goals(s.pool(), &c, query).await?))
}

#[utoipa::path(
    post,
    path = "/v1/goals",
    params(("Idempotency-Key" = String, Header)),
    request_body = NewGoal,
    responses((status = 201, body = GoalDetail))
)]
async fn create_goal(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(input): Json<NewGoal>,
) -> Result<(StatusCode, Json<GoalDetail>)> {
    let goal = outcomes::create_goal(s.pool(), &c, request_key(&headers)?, input).await?;
    Ok((StatusCode::CREATED, Json(goal)))
}

#[utoipa::path(
    get,
    path = "/v1/goals/{goalId}",
    params(("goalId" = String, Path)),
    responses((status = 200, body = GoalDetail))
)]
async fn get_goal(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
) -> Result<Json<GoalDetail>> {
    Ok(Json(
        outcomes::get_goal(s.pool(), &c, parse_id(&id, "goalId")?).await?,
    ))
}

#[utoipa::path(
    patch,
    path = "/v1/goals/{goalId}",
    params(("goalId" = String, Path)),
    request_body = UpdateGoal,
    responses((status = 200, body = GoalDetail))
)]
async fn update_goal(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    Json(input): Json<UpdateGoal>,
) -> Result<Json<GoalDetail>> {
    Ok(Json(
        outcomes::update_goal(s.pool(), &c, parse_id(&id, "goalId")?, input).await?,
    ))
}

#[utoipa::path(
    get,
    path = "/v1/initiatives",
    params(PageQuery),
    responses((status = 200, body = Page<InitiativeDetail>))
)]
async fn list_initiatives(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: Uri,
) -> Result<Json<Page<InitiativeDetail>>> {
    let query = parse_page_query(&uri)?;
    Ok(Json(outcomes::list_initiatives(s.pool(), &c, query).await?))
}

#[utoipa::path(
    post,
    path = "/v1/initiatives",
    params(("Idempotency-Key" = String, Header)),
    request_body = NewInitiative,
    responses((status = 201, body = InitiativeDetail))
)]
async fn create_initiative(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(input): Json<NewInitiative>,
) -> Result<(StatusCode, Json<InitiativeDetail>)> {
    let init = outcomes::create_initiative(s.pool(), &c, request_key(&headers)?, input).await?;
    Ok((StatusCode::CREATED, Json(init)))
}

#[utoipa::path(
    get,
    path = "/v1/initiatives/{initiativeId}",
    params(("initiativeId" = String, Path)),
    responses((status = 200, body = InitiativeDetail))
)]
async fn get_initiative(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
) -> Result<Json<InitiativeDetail>> {
    Ok(Json(
        outcomes::get_initiative(s.pool(), &c, parse_id(&id, "initiativeId")?).await?,
    ))
}

#[utoipa::path(
    get,
    path = "/v1/metrics",
    params(ListMetricsQuery),
    responses((status = 200, body = Page<MetricDetail>))
)]
async fn list_metrics(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: Uri,
) -> Result<Json<Page<MetricDetail>>> {
    let mut query = ListMetricsQuery::default();
    for (k, v) in query_pairs(&uri)? {
        match k.as_str() {
            "featureId" => query.feature_id = Some(v),
            "projectId" => query.project_id = Some(v),
            "keyResultId" => query.key_result_id = Some(v),
            "limit" => query.limit = Some(parse_u32(&v, "limit")?),
            "cursor" => query.cursor = Some(v),
            other => return Err(invalid(other)),
        }
    }
    Ok(Json(outcomes::list_metrics(s.pool(), &c, query).await?))
}

#[utoipa::path(
    post,
    path = "/v1/metrics",
    params(("Idempotency-Key" = String, Header)),
    request_body = NewMetric,
    responses((status = 201, body = MetricDetail))
)]
async fn create_metric(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(input): Json<NewMetric>,
) -> Result<(StatusCode, Json<MetricDetail>)> {
    let metric = outcomes::create_metric(s.pool(), &c, request_key(&headers)?, input).await?;
    Ok((StatusCode::CREATED, Json(metric)))
}

#[utoipa::path(
    get,
    path = "/v1/metrics/{metricId}",
    params(("metricId" = String, Path)),
    responses((status = 200, body = MetricDetail))
)]
async fn get_metric(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
) -> Result<Json<MetricDetail>> {
    Ok(Json(
        outcomes::get_metric(s.pool(), &c, parse_id(&id, "metricId")?).await?,
    ))
}

#[utoipa::path(
    get,
    path = "/v1/metrics/{metricId}/observations",
    params(("metricId" = String, Path), PageQuery),
    responses((status = 200, body = Page<MetricObservation>))
)]
async fn list_observations(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<MetricObservation>>> {
    let query = parse_page_query(&uri)?;
    Ok(Json(
        outcomes::list_observations(s.pool(), &c, parse_id(&id, "metricId")?, query).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/metrics/{metricId}/observations",
    params(("metricId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = NewObservation,
    responses((status = 201, body = MetricObservation))
)]
async fn record_observation(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewObservation>,
) -> Result<(StatusCode, Json<MetricObservation>)> {
    let obs = outcomes::record_observation(
        s.pool(),
        &c,
        parse_id(&id, "metricId")?,
        request_key(&headers)?,
        input,
    )
    .await?;
    if let Some(wake) = s.outbox_wake() {
        wake.notify_one();
    }
    Ok((StatusCode::CREATED, Json(obs)))
}

#[utoipa::path(
    post,
    path = "/v1/observations/{observationId}/follow-ups",
    params(("observationId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = NewObservationFollowup,
    responses((status = 201, body = ObservationFollowup))
)]
async fn create_followup(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewObservationFollowup>,
) -> Result<(StatusCode, Json<ObservationFollowup>)> {
    let fu = outcomes::create_followup(
        s.pool(),
        &c,
        parse_id(&id, "observationId")?,
        request_key(&headers)?,
        input,
    )
    .await?;
    if fu.work_item_id.is_some()
        && let Some(wake) = s.outbox_wake()
    {
        wake.notify_one();
    }
    Ok((StatusCode::CREATED, Json(fu)))
}
