//! Product and project endpoints.
use super::{OrgCaller, OrgState, request_key};
use achilles_tasks::{
    Page, PageQuery, Result, begin,
    contexts::{self, NewProduct, NewProject, ReplaceProjectLinks, WorkProduct, WorkProject},
    parse_id,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    routing::{get, put},
};

#[derive(utoipa::OpenApi)]
#[openapi(paths(list_projects, get_project, create_project, list_products, get_product, create_product, replace_links),
 components(schemas(NewProduct,NewProject,WorkProject,WorkProduct,ReplaceProjectLinks,contexts::ProjectProductLink,Page<WorkProduct>,Page<WorkProject>)))]
pub(super) struct ContextDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route("/v1/projects", get(list_projects).post(create_project))
        .route("/v1/projects/{projectId}", get(get_project))
        .route("/v1/projects/{projectId}/product-links", put(replace_links))
        .route("/v1/products", get(list_products).post(create_product))
        .route("/v1/products/{productId}", get(get_product))
}

#[utoipa::path(get,path="/v1/projects",params(PageQuery),responses((status=200,body=Page<WorkProject>)))]
async fn list_projects(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: Uri,
) -> Result<Json<Page<WorkProject>>> {
    Ok(Json(
        contexts::projects(&s.pool, &c, super::pagination(&uri)?).await?,
    ))
}

#[utoipa::path(get,path="/v1/products",params(PageQuery),responses((status=200,body=Page<WorkProduct>)))]
async fn list_products(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: Uri,
) -> Result<Json<Page<WorkProduct>>> {
    Ok(Json(
        contexts::products(&s.pool, &c, super::pagination(&uri)?).await?,
    ))
}

#[utoipa::path(get,path="/v1/projects/{projectId}",params(("projectId"=String,Path)),responses((status=200,body=WorkProject)))]
async fn get_project(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
) -> Result<Json<WorkProject>> {
    let mut tx = begin(&s.pool, &c, false).await?;
    Ok(Json(
        contexts::project(&mut tx, &c, parse_id(&id, "projectId")?).await?,
    ))
}

#[utoipa::path(get,path="/v1/products/{productId}",params(("productId"=String,Path)),responses((status=200,body=WorkProduct)))]
async fn get_product(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
) -> Result<Json<WorkProduct>> {
    let mut tx = begin(&s.pool, &c, false).await?;
    Ok(Json(
        contexts::product(&mut tx, &c, parse_id(&id, "productId")?).await?,
    ))
}

#[utoipa::path(post,path="/v1/projects",params(("Idempotency-Key"=String,Header)),request_body=NewProject,responses((status=201,body=WorkProject)))]
async fn create_project(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(input): Json<NewProject>,
) -> Result<(StatusCode, Json<WorkProject>)> {
    Ok((
        StatusCode::CREATED,
        Json(contexts::create_project(&s.pool, &c, request_key(&headers)?, input).await?),
    ))
}

#[utoipa::path(post,path="/v1/products",params(("Idempotency-Key"=String,Header)),request_body=NewProduct,responses((status=201,body=WorkProduct)))]
async fn create_product(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(input): Json<NewProduct>,
) -> Result<(StatusCode, Json<WorkProduct>)> {
    Ok((
        StatusCode::CREATED,
        Json(contexts::create_product(&s.pool, &c, request_key(&headers)?, input).await?),
    ))
}

#[utoipa::path(put,path="/v1/projects/{projectId}/product-links",params(("projectId"=String,Path)),request_body=ReplaceProjectLinks,responses((status=200,body=WorkProject)))]
async fn replace_links(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    Json(body): Json<ReplaceProjectLinks>,
) -> Result<Json<WorkProject>> {
    Ok(Json(
        contexts::replace_links(&s.pool, &c, parse_id(&id, "projectId")?, body).await?,
    ))
}
