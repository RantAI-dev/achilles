//! Requests, approval decisions, resubmission, and fulfillment endpoints.
use crate::org::work::{OrgCaller, OrgState, request_key};
use achilles_tasks::{
    Page, Result,
    delivery::requests::{
        self, DecideServiceRequest, DecideWorkRequest, FulfillRequest, NewApprovalStep,
        NewServiceRequest, NewWorkRequest, RequestListQuery, RequestStep, ResolveRequest,
        ResubmitRequest, WorkRequest,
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
        list_work_requests,
        create_work_request,
        get_work_request,
        decide_work_request,
        list_requests,
        create_request,
        get_request,
        decide_request,
        resubmit_request,
        fulfill_request,
        resolve_request,
    ),
    components(schemas(
        WorkRequest,
        RequestStep,
        NewApprovalStep,
        NewWorkRequest,
        NewServiceRequest,
        DecideWorkRequest,
        DecideServiceRequest,
        ResubmitRequest,
        FulfillRequest,
        ResolveRequest,
        Page<WorkRequest>,
    ))
)]
pub(super) struct RequestsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/work-requests",
            get(list_work_requests).post(create_work_request),
        )
        .route("/v1/work-requests/{requestId}", get(get_work_request))
        .route(
            "/v1/work-requests/{requestId}/decide",
            post(decide_work_request),
        )
        .route("/v1/requests", get(list_requests).post(create_request))
        .route("/v1/requests/{requestId}", get(get_request))
        .route("/v1/requests/{requestId}/decisions", post(decide_request))
        .route("/v1/requests/{requestId}/resubmit", post(resubmit_request))
        .route("/v1/requests/{requestId}/fulfill", post(fulfill_request))
        .route("/v1/requests/{requestId}/resolve", post(resolve_request))
}

#[utoipa::path(get, path = "/v1/work-requests", params(RequestListQuery), responses((status = 200, body = Page<WorkRequest>)))]
async fn list_work_requests(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: axum::http::Uri,
) -> Result<Json<Page<WorkRequest>>> {
    Ok(Json(
        requests::list_requests(&s.pool, &c, request_filters(&uri)?, true).await?,
    ))
}

#[utoipa::path(post, path = "/v1/work-requests", params(("Idempotency-Key" = String, Header)), request_body = NewWorkRequest, responses((status = 201, body = WorkRequest)))]
async fn create_work_request(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(input): Json<NewWorkRequest>,
) -> Result<(StatusCode, Json<WorkRequest>)> {
    Ok((
        StatusCode::CREATED,
        Json(requests::create_work_request(&s.pool, &c, request_key(&headers)?, input).await?),
    ))
}

#[utoipa::path(get, path = "/v1/work-requests/{requestId}", params(("requestId" = String, Path)), responses((status = 200, body = WorkRequest)))]
async fn get_work_request(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
) -> Result<Json<WorkRequest>> {
    Ok(Json(
        requests::get_request(&s.pool, &c, parse_id(&id, "requestId")?).await?,
    ))
}

#[utoipa::path(post, path = "/v1/work-requests/{requestId}/decide", params(("requestId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = DecideWorkRequest, responses((status = 200, body = WorkRequest)))]
async fn decide_work_request(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<DecideWorkRequest>,
) -> Result<Json<WorkRequest>> {
    let decided = requests::decide_work_request(
        &s.pool,
        &c,
        parse_id(&id, "requestId")?,
        request_key(&headers)?,
        input,
    )
    .await?;
    if let Some(wake) = s.outbox_wake() {
        wake.notify_one();
    }
    Ok(Json(decided))
}

#[utoipa::path(get, path = "/v1/requests", params(RequestListQuery), responses((status = 200, body = Page<WorkRequest>)))]
async fn list_requests(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: axum::http::Uri,
) -> Result<Json<Page<WorkRequest>>> {
    Ok(Json(
        requests::list_requests(&s.pool, &c, request_filters(&uri)?, false).await?,
    ))
}

#[utoipa::path(post, path = "/v1/requests", params(("Idempotency-Key" = String, Header)), request_body = NewServiceRequest, responses((status = 201, body = WorkRequest)))]
async fn create_request(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(input): Json<NewServiceRequest>,
) -> Result<(StatusCode, Json<WorkRequest>)> {
    Ok((
        StatusCode::CREATED,
        Json(requests::create_service_request(&s.pool, &c, request_key(&headers)?, input).await?),
    ))
}

#[utoipa::path(get, path = "/v1/requests/{requestId}", params(("requestId" = String, Path)), responses((status = 200, body = WorkRequest)))]
async fn get_request(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
) -> Result<Json<WorkRequest>> {
    Ok(Json(
        requests::get_request(&s.pool, &c, parse_id(&id, "requestId")?).await?,
    ))
}

#[utoipa::path(post, path = "/v1/requests/{requestId}/decisions", params(("requestId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = DecideServiceRequest, responses((status = 200, body = WorkRequest)))]
async fn decide_request(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<DecideServiceRequest>,
) -> Result<Json<WorkRequest>> {
    Ok(Json(
        requests::decide_service_request(
            &s.pool,
            &c,
            parse_id(&id, "requestId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}

#[utoipa::path(post, path = "/v1/requests/{requestId}/resubmit", params(("requestId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = ResubmitRequest, responses((status = 200, body = WorkRequest)))]
async fn resubmit_request(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<ResubmitRequest>,
) -> Result<Json<WorkRequest>> {
    Ok(Json(
        requests::resubmit_request(
            &s.pool,
            &c,
            parse_id(&id, "requestId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}

#[utoipa::path(post, path = "/v1/requests/{requestId}/fulfill", params(("requestId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = FulfillRequest, responses((status = 200, body = WorkRequest)))]
async fn fulfill_request(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<FulfillRequest>,
) -> Result<Json<WorkRequest>> {
    let fulfilled = requests::fulfill_request(
        &s.pool,
        &c,
        parse_id(&id, "requestId")?,
        request_key(&headers)?,
        input,
    )
    .await?;
    if let Some(wake) = s.outbox_wake() {
        wake.notify_one();
    }
    Ok(Json(fulfilled))
}

#[utoipa::path(post, path = "/v1/requests/{requestId}/resolve", params(("requestId" = String, Path), ("Idempotency-Key" = String, Header)), request_body = ResolveRequest, responses((status = 200, body = WorkRequest)))]
async fn resolve_request(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<ResolveRequest>,
) -> Result<Json<WorkRequest>> {
    Ok(Json(
        requests::resolve_request(
            &s.pool,
            &c,
            parse_id(&id, "requestId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}

fn request_filters(uri: &axum::http::Uri) -> Result<RequestListQuery> {
    use crate::chat::query_param;
    let page = super::super::filtered_page(uri, &["queue", "serviceId", "projectId", "teamId"])?;
    Ok(RequestListQuery {
        queue: query_param(uri, "queue"),
        service_id: query_param(uri, "serviceId"),
        project_id: query_param(uri, "projectId"),
        team_id: query_param(uri, "teamId"),
        limit: page.limit,
        cursor: page.cursor,
    })
}
