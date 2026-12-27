//! HTTP handlers for `/v1/work-items*` CRUD, structural actions, links, and bulk edit.
use super::super::{OrgCaller, OrgState, request_key};
use super::image_handlers::{StorageLimitErr, probe_create_images};
use super::{optional_request_key, parse_items_query};
use crate::middleware::ErrorEnvelope;
use achilles_tasks::{
    Page, Result,
    items::{
        links, mutations, query,
        types::{
            BulkEditResult, BulkEditWorkItems, MoveWorkItem, NewWorkItem, PatchWorkItem,
            ReparentWorkItem, ReplaceWorkLinks, TransitionWorkItem, WorkItemDetail,
            WorkItemSummary,
        },
    },
    parse_id,
};
use achilles_workspace::storage::retry_after_prune;
use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
};

/// Lists authorized work items with filters, focus, sorting, and opaque cursor pagination.
#[utoipa::path(
    get,
    path = "/v1/work-items",
    params(
        ("q" = Option<String>, Query, description = "Search query across key, title, description and labels"),
        ("focusKind" = Option<String>, Query, description = "Global focus kind: product or project"),
        ("focusId" = Option<String>, Query, description = "Global focus entity id"),
        ("projectId" = Option<String>, Query, description = "Filter by project id (repeatable OR)"),
        ("productId" = Option<String>, Query, description = "Filter by attributed product id (repeatable OR)"),
        ("featureId" = Option<String>, Query, description = "Filter by linked feature id (repeatable OR)"),
        ("teamId" = Option<String>, Query, description = "Filter by team id (repeatable OR)"),
        ("assigneeId" = Option<String>, Query, description = "Filter by assignee id (repeatable OR)"),
        ("typeId" = Option<String>, Query, description = "Filter by work item type key (repeatable OR)"),
        ("category" = Option<String>, Query, description = "Filter by workflow category (repeatable OR)"),
        ("priority" = Option<String>, Query, description = "Filter by priority (repeatable OR)"),
        ("sprintId" = Option<String>, Query, description = "Filter by sprint id (repeatable OR)"),
        ("source" = Option<String>, Query, description = "Filter by capture source (repeatable OR)"),
        ("label" = Option<String>, Query, description = "Filter by label (repeatable OR)"),
        ("dueFromOn" = Option<String>, Query, description = "Inclusive start of dueOn date range (YYYY-MM-DD)"),
        ("dueToOn" = Option<String>, Query, description = "Inclusive end of dueOn date range (YYYY-MM-DD)"),
        ("isBlocked" = Option<bool>, Query, description = "Filter by active blocker state"),
        ("isUnassigned" = Option<bool>, Query, description = "Filter items with or without an assignee"),
        ("isUnassignedToProject" = Option<bool>, Query, description = "Filter items with or without a project"),
        ("isUnassignedToTeam" = Option<bool>, Query, description = "Filter items with or without a team"),
        ("archive" = Option<String>, Query, description = "Archive filter: exclude (default), include, or only"),
        ("sort" = Option<String>, Query, description = "Sort field with optional leading '-' for descending (default dueOn)"),
        ("limit" = Option<u32>, Query, description = "Page size (1..=100, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor bound to query and user"),
    ),
    responses(
        (status = 200, description = "Authorized work items page", body = Page<WorkItemSummary>),
        (status = 400, description = "Invalid query parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Focus entity not found or unreadable", body = ErrorEnvelope),
    )
)]
pub(super) async fn list_work_items(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: Uri,
) -> Result<Json<Page<WorkItemSummary>>> {
    let filter = parse_items_query(uri.query())?;
    let resolver = &super::super::resources::source_access::SourceResolver::new(&s, &c);
    let page = query::list_items(s.pool(), &c, filter, |source| async move {
        resolver.resolve(&source).await.is_some()
    })
    .await?;
    Ok(Json(page))
}

/// Creates a new work item with an immutable key and idempotency replay protection.
#[utoipa::path(
    post,
    path = "/v1/work-items",
    params(("Idempotency-Key" = String, Header, description = "Unique command key for safe retry")),
    request_body = NewWorkItem,
    responses(
        (status = 201, description = "Work item created", body = WorkItemDetail),
        (status = 400, description = "Invalid work item fields", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot create work items", body = ErrorEnvelope),
        (status = 404, description = "Referenced project, parent, product, feature, or team not found", body = ErrorEnvelope),
        (status = 409, description = "Depth, state, scope, or idempotency body conflict", body = ErrorEnvelope),
    )
)]
pub(super) async fn create_work_item(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(input): Json<NewWorkItem>,
) -> Result<(StatusCode, Json<WorkItemDetail>)> {
    let key = request_key(&headers)?;
    let detail = if input.image_blob_ids.is_empty() {
        mutations::create_item(s.pool(), &c, key, input).await?
    } else {
        if let Some(saved) = mutations::replay_create_item(s.pool(), &c, key, &input).await? {
            return Ok((StatusCode::CREATED, Json(saved)));
        }
        let (probed, max_size) = probe_create_images(&s, &c, &input.image_blob_ids).await?;
        let pool = s.pool();
        let caller = &c;
        let hooks = s.workspace_hooks();
        let quota_limit = hooks.storage_quota_bytes().unwrap_or(u64::MAX);
        let contributors = hooks.quota_contributors();
        let input_json = serde_json::to_value(&input).map_err(|_| achilles_tasks::invalid("/"))?;
        retry_after_prune(pool, caller.org_id, "work.item.create", || {
            let input_clone = input_json.clone();
            let probed = &probed;
            async move {
                let parsed: NewWorkItem = serde_json::from_value(input_clone)
                    .map_err(|_| StorageLimitErr(achilles_tasks::invalid("/")))?;
                mutations::create_item_with_images(
                    pool,
                    caller,
                    key,
                    parsed,
                    probed,
                    max_size,
                    quota_limit,
                    contributors,
                )
                .await
                .map_err(StorageLimitErr)
            }
        })
        .await
        .map_err(|StorageLimitErr(err)| err)?
    };
    if let Some(wake) = s.outbox_wake() {
        wake.notify_one();
    }
    Ok((StatusCode::CREATED, Json(detail)))
}

/// Returns full detail for one authorized work item.
#[utoipa::path(
    get,
    path = "/v1/work-items/{itemId}",
    params(("itemId" = String, Path, description = "Work item id")),
    responses(
        (status = 200, description = "Work item detail", body = WorkItemDetail),
        (status = 400, description = "Invalid item id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Work item not found or unreadable", body = ErrorEnvelope),
    )
)]
pub(super) async fn get_work_item(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
) -> Result<Json<WorkItemDetail>> {
    let id = parse_id(&item_id, "itemId")?;
    Ok(Json(query::get_item(s.pool(), &c, id).await?))
}

/// Updates allowed fields on a work item using optimistic locking (`expectedVersion`).
#[utoipa::path(
    patch,
    path = "/v1/work-items/{itemId}",
    params(("itemId" = String, Path, description = "Work item id")),
    request_body = PatchWorkItem,
    responses(
        (status = 200, description = "Updated work item", body = WorkItemDetail),
        (status = 400, description = "Invalid patch fields", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot edit this item", body = ErrorEnvelope),
        (status = 404, description = "Work item or referenced entity not found", body = ErrorEnvelope),
        (status = 409, description = "Stale version, archived item, or inactive project", body = ErrorEnvelope),
    )
)]
pub(super) async fn patch_work_item(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    Json(input): Json<PatchWorkItem>,
) -> Result<Json<WorkItemDetail>> {
    let id = parse_id(&item_id, "itemId")?;
    let detail = mutations::patch_item(s.pool(), &c, id, input).await?;
    if let Some(wake) = s.outbox_wake() {
        wake.notify_one();
    }
    Ok(Json(detail))
}

/// Moves a standalone work item to another project/team while preserving its immutable key.
#[utoipa::path(
    post,
    path = "/v1/work-items/{itemId}/move",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional command key for safe retry"),
    ),
    request_body = MoveWorkItem,
    responses(
        (status = 200, description = "Moved work item", body = WorkItemDetail),
        (status = 400, description = "Invalid move payload", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot move work items", body = ErrorEnvelope),
        (status = 404, description = "Work item or destination context not found", body = ErrorEnvelope),
        (status = 409, description = "Item has parent/children, stale version, or destination conflict", body = ErrorEnvelope),
    )
)]
pub(super) async fn move_work_item(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<MoveWorkItem>,
) -> Result<Json<WorkItemDetail>> {
    let id = parse_id(&item_id, "itemId")?;
    let key = optional_request_key(&headers)?;
    Ok(Json(
        mutations::move_item(s.pool(), &c, id, key, input).await?,
    ))
}

/// Reparents a work item within the same project scope, checking max depth and unified wait-graph cycles.
#[utoipa::path(
    post,
    path = "/v1/work-items/{itemId}/reparent",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional command key for safe retry"),
    ),
    request_body = ReparentWorkItem,
    responses(
        (status = 200, description = "Reparented work item", body = WorkItemDetail),
        (status = 400, description = "Invalid reparent payload", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot reparent work items", body = ErrorEnvelope),
        (status = 404, description = "Work item or parent not found", body = ErrorEnvelope),
        (status = 409, description = "Depth exceeded, cycle detected, scope mismatch, or stale version", body = ErrorEnvelope),
    )
)]
pub(super) async fn reparent_work_item(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<ReparentWorkItem>,
) -> Result<Json<WorkItemDetail>> {
    let id = parse_id(&item_id, "itemId")?;
    let key = optional_request_key(&headers)?;
    Ok(Json(
        mutations::reparent_item(s.pool(), &c, id, key, input).await?,
    ))
}

/// Transitions a work item's workflow category, enforcing active blocker guards.
#[utoipa::path(
    post,
    path = "/v1/work-items/{itemId}/transition",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional command key for safe retry"),
    ),
    request_body = TransitionWorkItem,
    responses(
        (status = 200, description = "Transitioned work item", body = WorkItemDetail),
        (status = 400, description = "Invalid category or reason", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot transition this item", body = ErrorEnvelope),
        (status = 404, description = "Work item not found", body = ErrorEnvelope),
        (status = 409, description = "Active blocker, Epic derived status, archived item, or stale version", body = ErrorEnvelope),
    )
)]
pub(super) async fn transition_work_item(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<TransitionWorkItem>,
) -> Result<Json<WorkItemDetail>> {
    let id = parse_id(&item_id, "itemId")?;
    let key = optional_request_key(&headers)?;
    let detail = mutations::transition_item(s.pool(), &c, id, key, input).await?;
    if let Some(wake) = s.outbox_wake() {
        wake.notify_one();
    }
    Ok(Json(detail))
}

/// Atomically replaces direct product, feature, blocker, related, and duplicate links.
#[utoipa::path(
    put,
    path = "/v1/work-items/{itemId}/links",
    params(("itemId" = String, Path, description = "Work item id")),
    request_body = ReplaceWorkLinks,
    responses(
        (status = 200, description = "Updated work item with replaced links", body = WorkItemDetail),
        (status = 400, description = "Invalid link payload", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot manage links", body = ErrorEnvelope),
        (status = 404, description = "Work item or link target not found", body = ErrorEnvelope),
        (status = 409, description = "Cycle, hidden link protection, duplicate chain, Epic blocker, or stale version", body = ErrorEnvelope),
    )
)]
pub(super) async fn replace_work_item_links(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    Json(input): Json<ReplaceWorkLinks>,
) -> Result<Json<WorkItemDetail>> {
    let id = parse_id(&item_id, "itemId")?;
    Ok(Json(links::replace_links(s.pool(), &c, id, input).await?))
}

/// Atomically applies a shared patch across multiple targets; any stale version aborts all writes.
#[utoipa::path(
    post,
    path = "/v1/work-items/bulk-edit",
    params(("Idempotency-Key" = Option<String>, Header, description = "Optional command key for safe retry")),
    request_body = BulkEditWorkItems,
    responses(
        (status = 200, description = "Updated work items", body = BulkEditResult),
        (status = 400, description = "Invalid batch payload", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot bulk edit work items", body = ErrorEnvelope),
        (status = 404, description = "One or more targets not found", body = ErrorEnvelope),
        (status = 409, description = "One or more targets had stale version or conflict; no writes applied", body = ErrorEnvelope),
    )
)]
pub(super) async fn bulk_edit_work_items(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(input): Json<BulkEditWorkItems>,
) -> Result<Json<BulkEditResult>> {
    let key = optional_request_key(&headers)?;
    let result = mutations::bulk_edit_items(s.pool(), &c, key, input).await?;
    if let Some(wake) = s.outbox_wake() {
        wake.notify_one();
    }
    Ok(Json(result))
}
