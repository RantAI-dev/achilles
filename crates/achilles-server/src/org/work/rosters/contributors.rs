//! Direct individual contributor routes (`/v1/{projects|products}/{id}/contributors*`).
use achilles_tasks::{
    Page, PageQuery, Result, parse_id,
    rosters::{
        self, ContextKind, ContributorRow, CreateContributor, ExpectedVersionQuery,
        UpdateContributor,
    },
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    routing::{get, patch},
};

use super::super::{OrgCaller, OrgState, request_key};
use super::query::{expected_version_query, page_query};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_project_contributors,
        add_project_contributor,
        update_project_contributor,
        remove_project_contributor,
        list_product_contributors,
        add_product_contributor,
        update_product_contributor,
        remove_product_contributor,
    ),
    components(schemas(
        CreateContributor,
        UpdateContributor,
        ContributorRow,
        Page<ContributorRow>,
    ))
)]
pub(super) struct ContributorsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/projects/{projectId}/contributors",
            get(list_project_contributors).post(add_project_contributor),
        )
        .route(
            "/v1/projects/{projectId}/contributors/{userId}",
            patch(update_project_contributor).delete(remove_project_contributor),
        )
        .route(
            "/v1/products/{productId}/contributors",
            get(list_product_contributors).post(add_product_contributor),
        )
        .route(
            "/v1/products/{productId}/contributors/{userId}",
            patch(update_product_contributor).delete(remove_product_contributor),
        )
}

#[utoipa::path(
    get,
    path = "/v1/projects/{projectId}/contributors",
    params(("projectId" = String, Path), PageQuery),
    responses((status = 200, body = Page<ContributorRow>))
)]
async fn list_project_contributors(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<ContributorRow>>> {
    let id = parse_id(&project_id, "projectId")?;
    let page = page_query(uri.query())?;
    Ok(Json(
        rosters::list_contributors(&s.pool, &c, ContextKind::Project, id, page).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/projects/{projectId}/contributors",
    params(("projectId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = CreateContributor,
    responses((status = 201, body = ContributorRow))
)]
async fn add_project_contributor(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<CreateContributor>,
) -> Result<(StatusCode, Json<ContributorRow>)> {
    let id = parse_id(&project_id, "projectId")?;
    let row = rosters::add_contributor(
        &s.pool,
        &c,
        ContextKind::Project,
        id,
        request_key(&headers)?,
        input,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(row)))
}

#[utoipa::path(
    patch,
    path = "/v1/projects/{projectId}/contributors/{userId}",
    params(("projectId" = String, Path), ("userId" = String, Path)),
    request_body = UpdateContributor,
    responses((status = 200, body = ContributorRow))
)]
async fn update_project_contributor(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((project_id, user_id)): Path<(String, String)>,
    Json(input): Json<UpdateContributor>,
) -> Result<Json<ContributorRow>> {
    let pid = parse_id(&project_id, "projectId")?;
    let uid = parse_id(&user_id, "userId")?;
    Ok(Json(
        rosters::update_contributor(&s.pool, &c, ContextKind::Project, pid, uid, input).await?,
    ))
}

#[utoipa::path(
    delete,
    path = "/v1/projects/{projectId}/contributors/{userId}",
    params(("projectId" = String, Path), ("userId" = String, Path), ExpectedVersionQuery),
    responses((status = 204))
)]
async fn remove_project_contributor(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((project_id, user_id)): Path<(String, String)>,
    uri: Uri,
) -> Result<StatusCode> {
    let pid = parse_id(&project_id, "projectId")?;
    let uid = parse_id(&user_id, "userId")?;
    let query = expected_version_query(uri.query())?;
    rosters::remove_contributor(&s.pool, &c, ContextKind::Project, pid, uid, query).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get,
    path = "/v1/products/{productId}/contributors",
    params(("productId" = String, Path), PageQuery),
    responses((status = 200, body = Page<ContributorRow>))
)]
async fn list_product_contributors(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(product_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<ContributorRow>>> {
    let id = parse_id(&product_id, "productId")?;
    let page = page_query(uri.query())?;
    Ok(Json(
        rosters::list_contributors(&s.pool, &c, ContextKind::Product, id, page).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/products/{productId}/contributors",
    params(("productId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = CreateContributor,
    responses((status = 201, body = ContributorRow))
)]
async fn add_product_contributor(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(product_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<CreateContributor>,
) -> Result<(StatusCode, Json<ContributorRow>)> {
    let id = parse_id(&product_id, "productId")?;
    let row = rosters::add_contributor(
        &s.pool,
        &c,
        ContextKind::Product,
        id,
        request_key(&headers)?,
        input,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(row)))
}

#[utoipa::path(
    patch,
    path = "/v1/products/{productId}/contributors/{userId}",
    params(("productId" = String, Path), ("userId" = String, Path)),
    request_body = UpdateContributor,
    responses((status = 200, body = ContributorRow))
)]
async fn update_product_contributor(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((product_id, user_id)): Path<(String, String)>,
    Json(input): Json<UpdateContributor>,
) -> Result<Json<ContributorRow>> {
    let pid = parse_id(&product_id, "productId")?;
    let uid = parse_id(&user_id, "userId")?;
    Ok(Json(
        rosters::update_contributor(&s.pool, &c, ContextKind::Product, pid, uid, input).await?,
    ))
}

#[utoipa::path(
    delete,
    path = "/v1/products/{productId}/contributors/{userId}",
    params(("productId" = String, Path), ("userId" = String, Path), ExpectedVersionQuery),
    responses((status = 204))
)]
async fn remove_product_contributor(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((product_id, user_id)): Path<(String, String)>,
    uri: Uri,
) -> Result<StatusCode> {
    let pid = parse_id(&product_id, "productId")?;
    let uid = parse_id(&user_id, "userId")?;
    let query = expected_version_query(uri.query())?;
    rosters::remove_contributor(&s.pool, &c, ContextKind::Product, pid, uid, query).await?;
    Ok(StatusCode::NO_CONTENT)
}
