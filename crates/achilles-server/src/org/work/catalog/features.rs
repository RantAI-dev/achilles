//! Product feature, document reference, and decision endpoints.
use std::collections::HashMap;

use super::super::resources::source_access::SourceResolver;
use super::super::{OrgCaller, OrgState, request_key};
use super::{parse_bool, parse_page_query, parse_u32, query_pairs};
use achilles_contacts::Caller;
use achilles_tasks::{
    Page, PageQuery, Result,
    catalog::features::{
        self, FeatureDecision, FeatureDetail, FeatureDocument, FeatureSummary, ListFeaturesQuery,
        NewFeature, NewFeatureDecision, NewFeatureDocument, UpdateFeature,
    },
    invalid, missing, parse_id,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    routing::get,
};
use uuid::Uuid;

async fn filter_live_documents(
    s: &OrgState,
    c: &Caller,
    docs: Vec<FeatureDocument>,
) -> Vec<FeatureDocument> {
    let resolver = SourceResolver::new(s, c);
    let mut cache: HashMap<Uuid, Option<String>> = HashMap::new();
    let mut visible = Vec::with_capacity(docs.len());
    for mut doc in docs {
        let Ok(asset_id) = Uuid::parse_str(&doc.source_id) else {
            continue;
        };
        let title = if let Some(cached) = cache.get(&asset_id) {
            cached.clone()
        } else {
            let resolved = resolver.resolve_asset(asset_id).await.map(|r| r.title);
            cache.insert(asset_id, resolved.clone());
            resolved
        };
        if let Some(title) = title {
            doc.title = title;
            visible.push(doc);
        }
    }
    visible
}

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_features,
        create_feature,
        get_feature,
        update_feature,
        list_documents,
        add_document,
        list_decisions,
        add_decision
    ),
    components(schemas(
        NewFeature,
        UpdateFeature,
        NewFeatureDocument,
        NewFeatureDecision,
        FeatureSummary,
        FeatureDetail,
        FeatureDocument,
        FeatureDecision,
        Page<FeatureSummary>,
        Page<FeatureDocument>,
        Page<FeatureDecision>
    ))
)]
pub(super) struct FeatureDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/products/{productId}/features",
            get(list_features).post(create_feature),
        )
        .route(
            "/v1/features/{featureId}",
            get(get_feature).patch(update_feature),
        )
        .route(
            "/v1/features/{featureId}/documents",
            get(list_documents).post(add_document),
        )
        .route(
            "/v1/features/{featureId}/decisions",
            get(list_decisions).post(add_decision),
        )
}

#[utoipa::path(
    get,
    path = "/v1/products/{productId}/features",
    params(("productId" = String, Path), ListFeaturesQuery),
    responses((status = 200, body = Page<FeatureSummary>))
)]
async fn list_features(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<FeatureSummary>>> {
    let mut query = ListFeaturesQuery::default();
    for (k, v) in query_pairs(&uri)? {
        match k.as_str() {
            "q" => query.q = Some(v),
            "areaId" => query.area_id = Some(v),
            "stage" => query.stage = Some(v),
            "includeRetired" => query.include_retired = Some(parse_bool(&v, "includeRetired")?),
            "limit" => query.limit = Some(parse_u32(&v, "limit")?),
            "cursor" => query.cursor = Some(v),
            other => return Err(invalid(other)),
        }
    }
    Ok(Json(
        features::list_features(s.pool(), &c, parse_id(&id, "productId")?, query).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/products/{productId}/features",
    params(("productId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = NewFeature,
    responses((status = 201, body = FeatureDetail))
)]
async fn create_feature(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewFeature>,
) -> Result<(StatusCode, Json<FeatureDetail>)> {
    let mut feat = features::create_feature(
        s.pool(),
        &c,
        parse_id(&id, "productId")?,
        request_key(&headers)?,
        input,
    )
    .await?;
    feat.documents = filter_live_documents(&s, &c, feat.documents).await;
    Ok((StatusCode::CREATED, Json(feat)))
}

#[utoipa::path(
    get,
    path = "/v1/features/{featureId}",
    params(("featureId" = String, Path)),
    responses((status = 200, body = FeatureDetail))
)]
async fn get_feature(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
) -> Result<Json<FeatureDetail>> {
    let mut feat = features::get_feature(s.pool(), &c, parse_id(&id, "featureId")?).await?;
    feat.documents = filter_live_documents(&s, &c, feat.documents).await;
    Ok(Json(feat))
}

#[utoipa::path(
    patch,
    path = "/v1/features/{featureId}",
    params(("featureId" = String, Path)),
    request_body = UpdateFeature,
    responses((status = 200, body = FeatureDetail))
)]
async fn update_feature(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    Json(input): Json<UpdateFeature>,
) -> Result<Json<FeatureDetail>> {
    let mut feat =
        features::update_feature(s.pool(), &c, parse_id(&id, "featureId")?, input).await?;
    feat.documents = filter_live_documents(&s, &c, feat.documents).await;
    Ok(Json(feat))
}

#[utoipa::path(
    get,
    path = "/v1/features/{featureId}/documents",
    params(("featureId" = String, Path), PageQuery),
    responses((status = 200, body = Page<FeatureDocument>))
)]
async fn list_documents(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<FeatureDocument>>> {
    let query = parse_page_query(&uri)?;
    let (mut after_id, limit) = query.bounds()?;
    let feature_id = parse_id(&id, "featureId")?;
    let wanted = usize::try_from(limit + 1).unwrap_or(usize::MAX);
    let batch_limit = (limit + 1).clamp(16, 100);
    let resolver = SourceResolver::new(&s, &c);
    let mut cache: HashMap<Uuid, Option<String>> = HashMap::new();
    let mut visible = Vec::with_capacity(wanted.min(101));

    loop {
        let batch =
            features::list_document_batch(s.pool(), &c, feature_id, after_id, batch_limit).await?;
        let batch_len = batch.len();
        let Some(last_raw_id) = batch.last().and_then(|d| Uuid::parse_str(&d.id).ok()) else {
            break;
        };
        for mut doc in batch {
            if let Ok(asset_id) = Uuid::parse_str(&doc.source_id) {
                let title = if let Some(cached) = cache.get(&asset_id) {
                    cached.clone()
                } else {
                    let resolved = resolver.resolve_asset(asset_id).await.map(|r| r.title);
                    cache.insert(asset_id, resolved.clone());
                    resolved
                };
                if let Some(title) = title {
                    doc.title = title;
                    visible.push(doc);
                    if visible.len() >= wanted {
                        return Ok(Json(Page::new(visible, limit, |d| d.id.clone())));
                    }
                }
            }
        }
        if i64::try_from(batch_len).unwrap_or(i64::MAX) < batch_limit {
            break;
        }
        after_id = last_raw_id;
    }

    Ok(Json(Page::new(visible, limit, |d| d.id.clone())))
}

#[utoipa::path(
    post,
    path = "/v1/features/{featureId}/documents",
    params(("featureId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = NewFeatureDocument,
    responses((status = 201, body = FeatureDocument))
)]
async fn add_document(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewFeatureDocument>,
) -> Result<(StatusCode, Json<FeatureDocument>)> {
    let feature_id = parse_id(&id, "featureId")?;
    features::check_feature_document_add(s.pool(), &c, feature_id).await?;
    let source_id = parse_id(&input.source_id, "/sourceId")?;
    let resolved = SourceResolver::new(&s, &c)
        .resolve_asset(source_id)
        .await
        .ok_or_else(missing)?;
    let mut doc = features::add_document(
        s.pool(),
        &c,
        feature_id,
        request_key(&headers)?,
        input,
        &resolved.title,
    )
    .await?;
    doc.title = resolved.title;
    Ok((StatusCode::CREATED, Json(doc)))
}

#[utoipa::path(
    get,
    path = "/v1/features/{featureId}/decisions",
    params(("featureId" = String, Path), PageQuery),
    responses((status = 200, body = Page<FeatureDecision>))
)]
async fn list_decisions(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<FeatureDecision>>> {
    let query = parse_page_query(&uri)?;
    Ok(Json(
        features::list_decisions(s.pool(), &c, parse_id(&id, "featureId")?, query).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/features/{featureId}/decisions",
    params(("featureId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = NewFeatureDecision,
    responses((status = 201, body = FeatureDecision))
)]
async fn add_decision(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewFeatureDecision>,
) -> Result<(StatusCode, Json<FeatureDecision>)> {
    let dec = features::add_decision(
        s.pool(),
        &c,
        parse_id(&id, "featureId")?,
        request_key(&headers)?,
        input,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(dec)))
}
