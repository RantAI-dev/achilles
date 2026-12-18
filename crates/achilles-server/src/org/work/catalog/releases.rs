//! Release draft, review, confirmation, and immutable snapshot endpoints.
use super::super::{OrgCaller, OrgState, request_key};
use super::{parse_u32, query_pairs};
use achilles_tasks::{
    Page, Result,
    catalog::releases::{
        self, ConfirmReleaseRequest, ListReleasesQuery, NewRelease, ReleaseBlocker, ReleaseDetail,
        ReleaseReview, ReleaseSnapshot, ReleaseSnapshotDecision, ReleaseSnapshotFeature,
        ReleaseSnapshotItem, ReleaseSnapshotOpportunity, ReviewReleaseRequest, UpdateRelease,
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
        list_releases,
        create_release,
        get_release,
        update_release,
        review_release,
        confirm_release
    ),
    components(schemas(
        NewRelease,
        UpdateRelease,
        ReviewReleaseRequest,
        ConfirmReleaseRequest,
        ReleaseBlocker,
        ReleaseReview,
        ReleaseSnapshotItem,
        ReleaseSnapshotFeature,
        ReleaseSnapshotDecision,
        ReleaseSnapshotOpportunity,
        ReleaseSnapshot,
        ReleaseDetail,
        Page<ReleaseDetail>
    ))
)]
pub(super) struct ReleaseDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/products/{productId}/releases",
            get(list_releases).post(create_release),
        )
        .route(
            "/v1/releases/{releaseId}",
            get(get_release).patch(update_release),
        )
        .route("/v1/releases/{releaseId}/review", post(review_release))
        .route("/v1/releases/{releaseId}/confirm", post(confirm_release))
}

#[utoipa::path(
    get,
    path = "/v1/products/{productId}/releases",
    params(("productId" = String, Path), ListReleasesQuery),
    responses((status = 200, body = Page<ReleaseDetail>))
)]
async fn list_releases(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<ReleaseDetail>>> {
    let mut query = ListReleasesQuery::default();
    for (k, v) in query_pairs(&uri)? {
        match k.as_str() {
            "status" => query.status = Some(v),
            "limit" => query.limit = Some(parse_u32(&v, "limit")?),
            "cursor" => query.cursor = Some(v),
            other => return Err(invalid(other)),
        }
    }
    Ok(Json(
        releases::list_releases(s.pool(), &c, parse_id(&id, "productId")?, query).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/products/{productId}/releases",
    params(("productId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = NewRelease,
    responses((status = 201, body = ReleaseDetail))
)]
async fn create_release(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewRelease>,
) -> Result<(StatusCode, Json<ReleaseDetail>)> {
    let rel = releases::create_release(
        s.pool(),
        &c,
        parse_id(&id, "productId")?,
        request_key(&headers)?,
        input,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(rel)))
}

#[utoipa::path(
    get,
    path = "/v1/releases/{releaseId}",
    params(("releaseId" = String, Path)),
    responses((status = 200, body = ReleaseDetail))
)]
async fn get_release(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
) -> Result<Json<ReleaseDetail>> {
    Ok(Json(
        releases::get_release(s.pool(), &c, parse_id(&id, "releaseId")?).await?,
    ))
}

#[utoipa::path(
    patch,
    path = "/v1/releases/{releaseId}",
    params(("releaseId" = String, Path)),
    request_body = UpdateRelease,
    responses((status = 200, body = ReleaseDetail))
)]
async fn update_release(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    Json(input): Json<UpdateRelease>,
) -> Result<Json<ReleaseDetail>> {
    Ok(Json(
        releases::update_release(s.pool(), &c, parse_id(&id, "releaseId")?, input).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/releases/{releaseId}/review",
    params(("releaseId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = ReviewReleaseRequest,
    responses((status = 200, body = ReleaseReview))
)]
async fn review_release(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<ReviewReleaseRequest>,
) -> Result<Json<ReleaseReview>> {
    Ok(Json(
        releases::review_release(
            s.pool(),
            &c,
            parse_id(&id, "releaseId")?,
            request_key(&headers)?,
            input,
        )
        .await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/releases/{releaseId}/confirm",
    params(("releaseId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = ConfirmReleaseRequest,
    responses((status = 200, body = ReleaseDetail))
)]
async fn confirm_release(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<ConfirmReleaseRequest>,
) -> Result<Json<ReleaseDetail>> {
    let rel = releases::confirm_release(
        s.pool(),
        &c,
        parse_id(&id, "releaseId")?,
        request_key(&headers)?,
        input,
    )
    .await?;
    if let Some(wake) = s.outbox_wake() {
        wake.notify_one();
    }
    Ok(Json(rel))
}
