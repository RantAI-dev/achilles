//! HTTP handlers for context document references on products, projects, and features.
use super::source_access::SourceResolver;
use super::{optional_request_key, paginate_owned, parse_page_query};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};
use achilles_tasks::{
    Page, Result, missing, parse_id,
    resources::context_docs::{
        ContextDocumentRecord, ContextKind, NewContextDocument, PatchContextDocument,
        can_manage_context_documents, get_context_document_for_write, link_context_document,
        list_context_documents, pin_context_document, unlink_context_document,
    },
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    routing::{get, patch},
};
use serde::Serialize;
use uuid::Uuid;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_work_context_documents,
        link_document,
        patch_document,
        delete_document
    ),
    components(schemas(
        NewContextDocument,
        PatchContextDocument,
        ContextDocumentRecord,
        ContextDocumentResponse,
        Page<ContextDocumentResponse>,
    ))
)]
pub(super) struct ContextDocsDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/work-contexts/{kind}/{id}/documents",
            get(list_work_context_documents).post(link_document),
        )
        .route(
            "/v1/work-contexts/{kind}/{id}/documents/{linkId}",
            patch(patch_document).delete(delete_document),
        )
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextDocumentResponse {
    pub id: String,
    pub context_kind: String,
    pub context_id: String,
    pub asset_id: String,
    pub revision_id: Option<String>,
    pub pinned: bool,
    pub source: String,
    pub via_feature: bool,
    pub is_direct: bool,
    pub feature_id: Option<String>,
    pub title: String,
    pub can_pin: bool,
    pub can_unlink: bool,
    pub context_version: Option<i64>,
    pub created_at: String,
}

impl ContextDocumentResponse {
    fn from_record(
        record: ContextDocumentRecord,
        title: String,
        context_version: Option<i64>,
        can_manage: bool,
    ) -> Self {
        let can_mutate = record.is_direct && can_manage;
        Self {
            id: record.id,
            context_kind: record.context_kind,
            context_id: record.context_id,
            asset_id: record.asset_id,
            revision_id: record.revision_id,
            pinned: record.pinned,
            source: record.source,
            via_feature: record.via_feature,
            is_direct: record.is_direct,
            feature_id: record.feature_id,
            title,
            can_pin: can_mutate,
            can_unlink: can_mutate,
            context_version,
            created_at: record.created_at,
        }
    }
}

/// Lists direct context documents and product feature specifications with live asset titles.
#[utoipa::path(
    get,
    path = "/v1/work-contexts/{kind}/{id}/documents",
    params(
        ("kind" = String, Path, description = "product, project, or feature"),
        ("id" = String, Path, description = "Context id"),
        ("limit" = Option<u32>, Query, description = "Page size"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor"),
    ),
    responses(
        (status = 200, description = "Context documents", body = Page<ContextDocumentResponse>),
        (status = 400, description = "Invalid context or query", body = ErrorEnvelope),
        (status = 404, description = "Context not found or unreadable", body = ErrorEnvelope),
    )
)]
pub(super) async fn list_work_context_documents(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((kind_raw, context_id)): Path<(String, String)>,
    uri: Uri,
) -> Result<Json<Page<ContextDocumentResponse>>> {
    let kind = ContextKind::parse(&kind_raw, "kind")?;
    let context_uuid = parse_id(&context_id, "contextId")?;
    let page = parse_page_query(&uri, &[])?;
    let records = list_context_documents(s.pool(), &c, kind, context_uuid).await?;
    let can_manage = can_manage_context_documents(s.pool(), &c, kind, context_uuid).await?;
    let resolver = SourceResolver::new(&s, &c);
    let mut rows = Vec::new();
    for record in records {
        let Ok(asset_uuid) = Uuid::parse_str(&record.asset_id) else {
            continue;
        };
        let Some(resolved) = resolver.resolve_asset(asset_uuid).await else {
            continue;
        };
        rows.push(ContextDocumentResponse::from_record(
            record,
            resolved.title,
            None,
            can_manage,
        ));
    }
    rows.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
    let (data, next_cursor) = paginate_owned(rows, page)?;
    Ok(Json(Page { data, next_cursor }))
}

/// Links a visible Workspace asset to a product, project, or feature context.
#[utoipa::path(
    post,
    path = "/v1/work-contexts/{kind}/{id}/documents",
    params(
        ("kind" = String, Path, description = "product, project, or feature"),
        ("id" = String, Path, description = "Context id"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional command key"),
    ),
    request_body = NewContextDocument,
    responses(
        (status = 201, description = "Document linked", body = ContextDocumentResponse),
        (status = 200, description = "Document already linked at this version", body = ContextDocumentResponse),
        (status = 400, description = "Invalid link payload", body = ErrorEnvelope),
        (status = 403, description = "Context is read-only for this caller", body = ErrorEnvelope),
        (status = 404, description = "Context or asset not found/readable", body = ErrorEnvelope),
        (status = 409, description = "Stale context version or archived context", body = ErrorEnvelope),
    )
)]
pub(super) async fn link_document(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((kind_raw, context_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(input): Json<NewContextDocument>,
) -> Result<(StatusCode, Json<ContextDocumentResponse>)> {
    let kind = ContextKind::parse(&kind_raw, "kind")?;
    let context_uuid = parse_id(&context_id, "contextId")?;
    let asset_uuid = parse_id(&input.asset_id, "assetId")?;
    let resolved = SourceResolver::new(&s, &c)
        .resolve_asset(asset_uuid)
        .await
        .ok_or_else(missing)?;
    let key = optional_request_key(&headers)?;
    let outcome = link_context_document(s.pool(), &c, kind, context_uuid, key, input).await?;
    let status = if outcome.created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((
        status,
        Json(ContextDocumentResponse::from_record(
            outcome.document,
            resolved.title,
            Some(outcome.context_version),
            true,
        )),
    ))
}

/// Pins or unpins a direct context document link for one context.
#[utoipa::path(
    patch,
    path = "/v1/work-contexts/{kind}/{id}/documents/{linkId}",
    params(
        ("kind" = String, Path, description = "product, project, or feature"),
        ("id" = String, Path, description = "Context id"),
        ("linkId" = String, Path, description = "Context document link id"),
    ),
    request_body = PatchContextDocument,
    responses(
        (status = 200, description = "Document link updated", body = ContextDocumentResponse),
        (status = 400, description = "Invalid payload", body = ErrorEnvelope),
        (status = 403, description = "Context is read-only for this caller", body = ErrorEnvelope),
        (status = 404, description = "Context, link, or asset not found/readable", body = ErrorEnvelope),
        (status = 409, description = "Archived context", body = ErrorEnvelope),
    )
)]
pub(super) async fn patch_document(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((kind_raw, context_id, link_id)): Path<(String, String, String)>,
    Json(input): Json<PatchContextDocument>,
) -> Result<Json<ContextDocumentResponse>> {
    let kind = ContextKind::parse(&kind_raw, "kind")?;
    let context_uuid = parse_id(&context_id, "contextId")?;
    let link_uuid = parse_id(&link_id, "linkId")?;
    let existing =
        get_context_document_for_write(s.pool(), &c, kind, context_uuid, link_uuid).await?;
    let asset_uuid = Uuid::parse_str(&existing.asset_id).map_err(|_| missing())?;
    let resolved = SourceResolver::new(&s, &c)
        .resolve_asset(asset_uuid)
        .await
        .ok_or_else(missing)?;
    let record =
        pin_context_document(s.pool(), &c, kind, context_uuid, link_uuid, input.pinned).await?;
    Ok(Json(ContextDocumentResponse::from_record(
        record,
        resolved.title,
        None,
        true,
    )))
}

/// Removes a direct context document link without deleting or moving the asset.
#[utoipa::path(
    delete,
    path = "/v1/work-contexts/{kind}/{id}/documents/{linkId}",
    params(
        ("kind" = String, Path, description = "product, project, or feature"),
        ("id" = String, Path, description = "Context id"),
        ("linkId" = String, Path, description = "Context document link id"),
    ),
    responses(
        (status = 204, description = "Document link removed"),
        (status = 400, description = "Invalid path", body = ErrorEnvelope),
        (status = 403, description = "Context is read-only for this caller", body = ErrorEnvelope),
        (status = 404, description = "Context, link, or asset not found/readable", body = ErrorEnvelope),
        (status = 409, description = "Archived context", body = ErrorEnvelope),
    )
)]
pub(super) async fn delete_document(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((kind_raw, context_id, link_id)): Path<(String, String, String)>,
) -> Result<StatusCode> {
    let kind = ContextKind::parse(&kind_raw, "kind")?;
    let context_uuid = parse_id(&context_id, "contextId")?;
    let link_uuid = parse_id(&link_id, "linkId")?;
    let existing =
        get_context_document_for_write(s.pool(), &c, kind, context_uuid, link_uuid).await?;
    let asset_uuid = Uuid::parse_str(&existing.asset_id).map_err(|_| missing())?;
    let has_asset_access = SourceResolver::new(&s, &c)
        .resolve_asset(asset_uuid)
        .await
        .is_some();
    unlink_context_document(
        s.pool(),
        &c,
        kind,
        context_uuid,
        link_uuid,
        has_asset_access,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}
