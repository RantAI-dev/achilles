//! Product area endpoints.
use super::super::{OrgCaller, OrgState, request_key};
use super::{parse_bool, parse_i64, parse_u32, query_pairs};
use achilles_tasks::{
    Page, Result,
    catalog::areas::{
        self, ListAreasQuery, MergeProductArea, NewProductArea, ProductArea, UpdateProductArea,
    },
    invalid, parse_id,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    routing::{get, patch, post},
};

#[derive(serde::Deserialize, utoipa::IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[into_params(parameter_in = Query)]
struct DeleteAreaQuery {
    #[allow(dead_code, reason = "Used for OpenAPI IntoParams documentation")]
    expected_version: i64,
}

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(list_areas, create_area, update_area, merge_area, delete_area),
    components(schemas(
        NewProductArea,
        UpdateProductArea,
        MergeProductArea,
        ProductArea,
        Page<ProductArea>
    ))
)]
pub(super) struct AreaDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/products/{productId}/areas",
            get(list_areas).post(create_area),
        )
        .route(
            "/v1/product-areas/{areaId}",
            patch(update_area).delete(delete_area),
        )
        .route("/v1/product-areas/{areaId}/merge", post(merge_area))
}

#[utoipa::path(
    get,
    path = "/v1/products/{productId}/areas",
    params(("productId" = String, Path), ListAreasQuery),
    responses((status = 200, body = Page<ProductArea>))
)]
async fn list_areas(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<ProductArea>>> {
    let mut query = ListAreasQuery::default();
    for (k, v) in query_pairs(&uri)? {
        match k.as_str() {
            "limit" => query.limit = Some(parse_u32(&v, "limit")?),
            "cursor" => query.cursor = Some(v),
            "includeArchived" => query.include_archived = Some(parse_bool(&v, "includeArchived")?),
            other => return Err(invalid(other)),
        }
    }
    Ok(Json(
        areas::list_areas(s.pool(), &c, parse_id(&id, "productId")?, query).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/products/{productId}/areas",
    params(("productId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = NewProductArea,
    responses((status = 201, body = ProductArea))
)]
async fn create_area(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewProductArea>,
) -> Result<(StatusCode, Json<ProductArea>)> {
    let area = areas::create_area(
        s.pool(),
        &c,
        parse_id(&id, "productId")?,
        request_key(&headers)?,
        input,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(area)))
}

#[utoipa::path(
    patch,
    path = "/v1/product-areas/{areaId}",
    params(("areaId" = String, Path)),
    request_body = UpdateProductArea,
    responses((status = 200, body = ProductArea))
)]
async fn update_area(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    Json(input): Json<UpdateProductArea>,
) -> Result<Json<ProductArea>> {
    Ok(Json(
        areas::update_area(s.pool(), &c, parse_id(&id, "areaId")?, input).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/product-areas/{areaId}/merge",
    params(("areaId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = MergeProductArea,
    responses((status = 200, body = ProductArea))
)]
async fn merge_area(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<MergeProductArea>,
) -> Result<Json<ProductArea>> {
    Ok(Json(
        areas::merge_area(
            s.pool(),
            &c,
            parse_id(&id, "areaId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}

#[utoipa::path(
    delete,
    path = "/v1/product-areas/{areaId}",
    params(("areaId" = String, Path), DeleteAreaQuery),
    responses((status = 204))
)]
async fn delete_area(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    uri: Uri,
) -> Result<StatusCode> {
    let mut expected_version: Option<i64> = None;
    for (k, v) in query_pairs(&uri)? {
        match k.as_str() {
            "expectedVersion" => expected_version = Some(parse_i64(&v, "expectedVersion")?),
            other => return Err(invalid(other)),
        }
    }
    let version = expected_version.ok_or_else(|| invalid("expectedVersion"))?;
    areas::delete_area(s.pool(), &c, parse_id(&id, "areaId")?, version).await?;
    Ok(StatusCode::NO_CONTENT)
}
