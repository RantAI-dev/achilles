//! HTTP handlers for work-item resource links and inverse resource lookup.
use super::source_access::{ResolvedSource, SourceResolver};
use super::{
    optional_request_key, paginate_owned, parse_expected_version, parse_filtered_query,
    parse_page_query,
};
use crate::middleware::ErrorEnvelope;
use crate::org::OrgCaller;
use crate::org::OrgState;
use achilles_tasks::{
    Page, Result, missing, parse_id,
    resources::{
        ResourceRef,
        links::{self as task_links, AttachResourceLink, BacklinkRow, ResourceLinkRecord},
    },
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    routing::{delete, get},
};
use serde::{Deserialize, Serialize};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_item_resource_links,
        attach_item_resource_link,
        unlink_item_resource_link,
        reverse_resource_links
    ),
    components(schemas(
        AttachResourceLink,
        ResourceRef,
        ResourceLinkCapabilities,
        ItemResourceLinkResponse,
        BacklinkRow,
        Page<BacklinkRow>,
    ))
)]
pub(super) struct LinksDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/work-items/{itemId}/resource-links",
            get(list_item_resource_links).post(attach_item_resource_link),
        )
        .route(
            "/v1/work-items/{itemId}/resource-links/{linkId}",
            delete(unlink_item_resource_link),
        )
        .route("/v1/work-resource-links", get(reverse_resource_links))
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResourceLinkCapabilities {
    pub has_open_access: bool,
    pub has_detach_access: bool,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ItemResourceLinkResponse {
    pub id: Option<String>,
    pub link_id: Option<String>,
    pub item_id: String,
    pub relation: String,
    pub source: Option<ResourceRef>,
    pub title: Option<String>,
    pub restricted: bool,
    pub has_open_access: bool,
    pub has_detach_access: bool,
    pub capabilities: ResourceLinkCapabilities,
    pub item_version: i64,
    pub created_at: String,
}

fn visible_link_response(
    link: ResourceLinkRecord,
    resolved: &ResolvedSource,
    can_detach: bool,
    item_version: i64,
) -> ItemResourceLinkResponse {
    ItemResourceLinkResponse {
        id: Some(link.id.clone()),
        link_id: Some(link.id),
        item_id: link.item_id,
        relation: link.relation,
        source: Some(link.source),
        title: Some(resolved.title.clone()),
        restricted: false,
        has_open_access: true,
        has_detach_access: can_detach,
        capabilities: ResourceLinkCapabilities {
            has_open_access: true,
            has_detach_access: can_detach,
        },
        item_version,
        created_at: link.created_at,
    }
}

fn restricted_origin_response(
    link: ResourceLinkRecord,
    item_version: i64,
) -> ItemResourceLinkResponse {
    ItemResourceLinkResponse {
        id: None,
        link_id: None,
        item_id: link.item_id,
        relation: link.relation,
        source: None,
        title: None,
        restricted: true,
        has_open_access: false,
        has_detach_access: false,
        capabilities: ResourceLinkCapabilities {
            has_open_access: false,
            has_detach_access: false,
        },
        item_version,
        created_at: link.created_at,
    }
}

/// Lists authorized resource links on a work item; hidden origins become restricted markers.
#[utoipa::path(
    get,
    path = "/v1/work-items/{itemId}/resource-links",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("limit" = Option<u32>, Query, description = "Page size"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor"),
    ),
    responses(
        (status = 200, description = "Authorized resource links", body = Page<ItemResourceLinkResponse>),
        (status = 400, description = "Invalid query", body = ErrorEnvelope),
        (status = 404, description = "Work item not found", body = ErrorEnvelope),
    )
)]
pub(super) async fn list_item_resource_links(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<ItemResourceLinkResponse>>> {
    let item_uuid = parse_id(&item_id, "itemId")?;
    let page = parse_page_query(&uri, &[])?;
    let links = task_links::list_item_resource_links(s.pool(), &c, item_uuid).await?;
    let meta = task_links::item_link_meta(s.pool(), &c, item_uuid).await?;
    let resolver = SourceResolver::new(&s, &c);
    let mut rows = Vec::new();
    for link in links {
        let resolved = resolver.resolve(&link.source).await;
        match resolved {
            Some(resolved) => {
                let can_detach = link.relation == "reference" && meta.can_detach_references;
                rows.push(visible_link_response(
                    link,
                    &resolved,
                    can_detach,
                    meta.version,
                ));
            }
            None if link.relation == "origin" => {
                rows.push(restricted_origin_response(link, meta.version));
            }
            None => {}
        }
    }
    let (data, next_cursor) = paginate_owned(rows, page)?;
    Ok(Json(Page { data, next_cursor }))
}

/// Attaches a reference link to an authorized work item with optimistic locking.
#[utoipa::path(
    post,
    path = "/v1/work-items/{itemId}/resource-links",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional command key"),
    ),
    request_body = AttachResourceLink,
    responses(
        (status = 201, description = "Link created", body = ItemResourceLinkResponse),
        (status = 200, description = "Active link already existed", body = ItemResourceLinkResponse),
        (status = 400, description = "Invalid link payload", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot edit the item", body = ErrorEnvelope),
        (status = 404, description = "Item or source not found/readable", body = ErrorEnvelope),
        (status = 409, description = "Stale item version or archived item", body = ErrorEnvelope),
    )
)]
pub(super) async fn attach_item_resource_link(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    headers: HeaderMap,
    Json(mut input): Json<AttachResourceLink>,
) -> Result<(StatusCode, Json<ItemResourceLinkResponse>)> {
    let item_uuid = parse_id(&item_id, "itemId")?;
    input.source = input.source.validate("/source")?;
    let resolved = SourceResolver::new(&s, &c)
        .resolve(&input.source)
        .await
        .ok_or_else(missing)?;
    let key = optional_request_key(&headers)?;
    let outcome = task_links::attach_resource_link(s.pool(), &c, item_uuid, key, input).await?;
    let status = if outcome.created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    let can_detach = !c.is_guest();
    Ok((
        status,
        Json(visible_link_response(
            outcome.link,
            &resolved,
            can_detach,
            outcome.version,
        )),
    ))
}

/// Soft-unlinks a reference after rechecking item edit access and source readability.
#[utoipa::path(
    delete,
    path = "/v1/work-items/{itemId}/resource-links/{linkId}",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("linkId" = String, Path, description = "Resource link id"),
        ("expectedVersion" = i64, Query, description = "Expected work item version"),
    ),
    responses(
        (status = 204, description = "Reference link removed"),
        (status = 400, description = "Invalid parameter", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot edit the item", body = ErrorEnvelope),
        (status = 404, description = "Item, link, or source not found/readable", body = ErrorEnvelope),
        (status = 409, description = "Origin link cannot be removed, or stale version", body = ErrorEnvelope),
    )
)]
pub(super) async fn unlink_item_resource_link(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((item_id, link_id)): Path<(String, String)>,
    uri: Uri,
) -> Result<StatusCode> {
    let item_uuid = parse_id(&item_id, "itemId")?;
    let link_uuid = parse_id(&link_id, "linkId")?;
    let version = parse_expected_version(&uri, true)?
        .ok_or_else(|| achilles_tasks::invalid("expectedVersion"))?;
    let link = task_links::get_resource_link(s.pool(), &c, item_uuid, link_uuid).await?;
    let _ = SourceResolver::new(&s, &c)
        .resolve(&link.source)
        .await
        .ok_or_else(missing)?;
    task_links::unlink_resource_link(s.pool(), &c, item_uuid, link_uuid, version).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Reverse lookup from one authorized source resource to readable work items.
#[utoipa::path(
    get,
    path = "/v1/work-resource-links",
    params(
        ("sourceModule" = String, Query, description = "Source module"),
        ("resourceType" = String, Query, description = "Source resource type"),
        ("resourceId" = String, Query, description = "Source resource id"),
        ("partType" = Option<String>, Query, description = "Optional source part type"),
        ("partId" = Option<String>, Query, description = "Optional source part id"),
        ("includeParts" = Option<bool>, Query, description = "When true without part filters, return every (part, item) pair paginated by link id"),
        ("limit" = Option<u32>, Query, description = "Page size"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor"),
    ),
    responses(
        (status = 200, description = "Authorized backlinks", body = Page<BacklinkRow>),
        (status = 400, description = "Invalid query", body = ErrorEnvelope),
    )
)]
pub(super) async fn reverse_resource_links(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: Uri,
) -> Result<Json<Page<BacklinkRow>>> {
    let (filters, page) = parse_filtered_query(
        &uri,
        &[
            "sourceModule",
            "resourceType",
            "resourceId",
            "partType",
            "partId",
            "includeParts",
        ],
    )?;
    let mut source_module = None;
    let mut resource_type = None;
    let mut resource_id = None;
    let mut part_type = None;
    let mut part_id = None;
    let mut include_parts = false;
    for (key, value) in filters {
        match key.as_str() {
            "sourceModule" => source_module = Some(value),
            "resourceType" => resource_type = Some(value),
            "resourceId" => resource_id = Some(value),
            "partType" => part_type = Some(value),
            "partId" => part_id = Some(value),
            "includeParts" => {
                include_parts = match value.as_str() {
                    "true" => true,
                    "false" => false,
                    _ => return Err(achilles_tasks::invalid("includeParts")),
                };
            }
            _ => return Err(achilles_tasks::invalid(&key)),
        }
    }
    let source = ResourceRef {
        source_module: source_module.ok_or_else(|| achilles_tasks::invalid("sourceModule"))?,
        resource_type: resource_type.ok_or_else(|| achilles_tasks::invalid("resourceType"))?,
        resource_id: resource_id.ok_or_else(|| achilles_tasks::invalid("resourceId"))?,
        part_type,
        part_id,
        revision_id: None,
    }
    .validate("")?;
    let resolved = SourceResolver::new(&s, &c).resolve(&source).await;
    if resolved.is_none() {
        let tx = achilles_tasks::begin(s.pool(), &c, false).await?;
        drop(tx);
        return Ok(Json(Page {
            data: Vec::new(),
            next_cursor: None,
        }));
    }
    Ok(Json(
        task_links::reverse_lookup(s.pool(), &c, source, page, include_parts).await?,
    ))
}
