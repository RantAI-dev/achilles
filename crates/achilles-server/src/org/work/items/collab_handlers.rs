//! HTTP handlers for comments, watchers, history, checklists, promotion, and saved views.
use super::super::{OrgCaller, OrgState};
use super::{optional_request_key, parse_expected_version_query, parse_page_query};
use crate::middleware::ErrorEnvelope;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_perm::{ObjectRef, ObjectType, Relation};
use achilles_tasks::{
    Page, PageQuery, Result, invalid,
    items::{
        collab,
        types::{
            ChecklistEntry, NewChecklistEntry, NewWorkComment, NewWorkView, PatchChecklistEntry,
            PatchWorkView, PromoteChecklistRequest, ReplaceWatchers, SavedWorkView, WorkComment,
            WorkHistoryEntry, WorkItemDetail, WorkWatchers,
        },
        views,
    },
    missing, parse_id,
};
use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
};

/// Lists paginated comments on an authorized work item.
#[utoipa::path(
    get,
    path = "/v1/work-items/{itemId}/comments",
    params(("itemId" = String, Path, description = "Work item id"), PageQuery),
    responses(
        (status = 200, description = "Comments page", body = Page<WorkComment>),
        (status = 400, description = "Invalid parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Work item not found", body = ErrorEnvelope),
    )
)]
pub(super) async fn list_work_item_comments(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<WorkComment>>> {
    let id = parse_id(&item_id, "itemId")?;
    let page = parse_page_query(uri.query())?;
    Ok(Json(collab::list_comments(s.pool(), &c, id, page).await?))
}

/// Posts a threaded comment on an authorized work item.
#[utoipa::path(
    post,
    path = "/v1/work-items/{itemId}/comments",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional command key for safe retry"),
    ),
    request_body = NewWorkComment,
    responses(
        (status = 201, description = "Comment created", body = WorkComment),
        (status = 400, description = "Invalid comment payload", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot comment on this item", body = ErrorEnvelope),
        (status = 404, description = "Work item, reply target, or attachment not found", body = ErrorEnvelope),
        (status = 409, description = "Item archived, project inactive, or idempotency conflict", body = ErrorEnvelope),
    )
)]
pub(super) async fn create_work_item_comment(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewWorkComment>,
) -> Result<(StatusCode, Json<WorkComment>)> {
    let id = parse_id(&item_id, "itemId")?;
    if input.attachment_ids.len() > 20 {
        return Err(invalid("/attachmentIds"));
    }
    if !input.attachment_ids.is_empty() {
        // Check item read access before attachment permissions.
        collab::check_item_readable(s.pool(), &c, id).await?;
        check_comment_attachments(&s, &c, &input.attachment_ids).await?;
    }
    let key = optional_request_key(&headers)?;
    let comment = collab::create_comment(s.pool(), &c, id, key, input).await?;
    if let Some(wake) = s.outbox_wake() {
        wake.notify_one();
    }
    Ok((StatusCode::CREATED, Json(comment)))
}

async fn check_comment_attachments(
    s: &OrgState,
    c: &achilles_contacts::Caller,
    raw_ids: &[String],
) -> Result<()> {
    let org = c
        .org()
        .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err.to_string()))?;
    let subject = c
        .subject()
        .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err.to_string()))?;
    let blob_type = ObjectType::new("blob")
        .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err.to_string()))?;
    let viewer_rel = Relation::new("viewer")
        .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err.to_string()))?;

    let mut seen = Vec::with_capacity(raw_ids.len());
    for raw in raw_ids {
        let aid = parse_id(raw, "/attachmentIds")?;
        if seen.contains(&aid) {
            continue;
        }
        seen.push(aid);
        let obj = ObjectRef::new(blob_type.clone(), aid)
            .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err.to_string()))?;
        let allowed = s
            .perm()
            .check(org, &subject, &viewer_rel, &obj)
            .await
            .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err.to_string()))?;
        if !allowed {
            return Err(missing());
        }
    }
    Ok(())
}

/// Replaces the watcher set on an authorized work item.
#[utoipa::path(
    put,
    path = "/v1/work-items/{itemId}/watchers",
    params(("itemId" = String, Path, description = "Work item id")),
    request_body = ReplaceWatchers,
    responses(
        (status = 200, description = "Updated watchers", body = WorkWatchers),
        (status = 400, description = "Invalid watcher user id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot manage watchers", body = ErrorEnvelope),
        (status = 404, description = "Work item not found", body = ErrorEnvelope),
        (status = 409, description = "Item archived, project inactive, or private project watcher conflict", body = ErrorEnvelope),
    )
)]
pub(super) async fn replace_work_item_watchers(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    Json(input): Json<ReplaceWatchers>,
) -> Result<Json<WorkWatchers>> {
    let id = parse_id(&item_id, "itemId")?;
    Ok(Json(
        collab::replace_watchers(s.pool(), &c, id, input).await?,
    ))
}

/// Lists paginated append-only history entries for an authorized work item.
#[utoipa::path(
    get,
    path = "/v1/work-items/{itemId}/history",
    params(("itemId" = String, Path, description = "Work item id"), PageQuery),
    responses(
        (status = 200, description = "History page", body = Page<WorkHistoryEntry>),
        (status = 400, description = "Invalid parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Work item not found", body = ErrorEnvelope),
    )
)]
pub(super) async fn list_work_item_history(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<WorkHistoryEntry>>> {
    let id = parse_id(&item_id, "itemId")?;
    let page = parse_page_query(uri.query())?;
    Ok(Json(collab::list_history(s.pool(), &c, id, page).await?))
}

/// Appends a checklist entry to a work item.
#[utoipa::path(
    post,
    path = "/v1/work-items/{itemId}/checklist",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional command key for safe retry"),
    ),
    request_body = NewChecklistEntry,
    responses(
        (status = 201, description = "Checklist entry added", body = ChecklistEntry),
        (status = 400, description = "Invalid checklist text or version", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot edit item", body = ErrorEnvelope),
        (status = 404, description = "Work item not found", body = ErrorEnvelope),
        (status = 409, description = "Stale version, archived item, or limit reached", body = ErrorEnvelope),
    )
)]
pub(super) async fn add_work_item_checklist_entry(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewChecklistEntry>,
) -> Result<(StatusCode, Json<ChecklistEntry>)> {
    let id = parse_id(&item_id, "itemId")?;
    let key = optional_request_key(&headers)?;
    let entry = collab::add_checklist_entry(s.pool(), &c, id, key, input).await?;
    Ok((StatusCode::CREATED, Json(entry)))
}

/// Updates an unpromoted checklist entry.
#[utoipa::path(
    patch,
    path = "/v1/work-items/{itemId}/checklist/{entryId}",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("entryId" = String, Path, description = "Checklist entry id"),
    ),
    request_body = PatchChecklistEntry,
    responses(
        (status = 200, description = "Checklist entry updated", body = ChecklistEntry),
        (status = 400, description = "Invalid patch payload", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot edit item", body = ErrorEnvelope),
        (status = 404, description = "Work item or checklist entry not found", body = ErrorEnvelope),
        (status = 409, description = "Stale version or entry already promoted", body = ErrorEnvelope),
    )
)]
pub(super) async fn patch_work_item_checklist_entry(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((item_id, entry_id)): Path<(String, String)>,
    Json(input): Json<PatchChecklistEntry>,
) -> Result<Json<ChecklistEntry>> {
    let item_uuid = parse_id(&item_id, "itemId")?;
    let entry_uuid = parse_id(&entry_id, "entryId")?;
    Ok(Json(
        collab::patch_checklist_entry(s.pool(), &c, item_uuid, entry_uuid, input).await?,
    ))
}

/// Deletes an unpromoted checklist entry.
#[utoipa::path(
    delete,
    path = "/v1/work-items/{itemId}/checklist/{entryId}",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("entryId" = String, Path, description = "Checklist entry id"),
        ("expectedVersion" = i64, Query, description = "Expected parent item version"),
    ),
    responses(
        (status = 204, description = "Checklist entry deleted"),
        (status = 400, description = "Invalid parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot edit item", body = ErrorEnvelope),
        (status = 404, description = "Work item or checklist entry not found", body = ErrorEnvelope),
        (status = 409, description = "Stale version or entry already promoted", body = ErrorEnvelope),
    )
)]
pub(super) async fn delete_work_item_checklist_entry(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((item_id, entry_id)): Path<(String, String)>,
    uri: Uri,
) -> Result<StatusCode> {
    let item_uuid = parse_id(&item_id, "itemId")?;
    let entry_uuid = parse_id(&entry_id, "entryId")?;
    let version = parse_expected_version_query(uri.query(), true)?
        .ok_or_else(|| invalid("expectedVersion"))?;
    collab::delete_checklist_entry(s.pool(), &c, item_uuid, entry_uuid, version).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Atomically promotes an incomplete checklist entry to a child Task; retries return the same child.
#[utoipa::path(
    post,
    path = "/v1/work-items/{itemId}/checklist/{entryId}/promote",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("entryId" = String, Path, description = "Checklist entry id"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional command key for safe retry"),
    ),
    request_body(content = Option<PromoteChecklistRequest>, content_type = "application/json"),
    responses(
        (status = 201, description = "Checklist entry promoted to new child Task", body = WorkItemDetail),
        (status = 200, description = "Already promoted; returns the existing child Task", body = WorkItemDetail),
        (status = 400, description = "Invalid payload or id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Caller cannot promote checklist entries", body = ErrorEnvelope),
        (status = 404, description = "Work item or checklist entry not found", body = ErrorEnvelope),
        (status = 409, description = "Entry already done, depth limit exceeded, parent closed, or stale version", body = ErrorEnvelope),
    )
)]
pub(super) async fn promote_work_item_checklist_entry(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((item_id, entry_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<WorkItemDetail>)> {
    let item_uuid = parse_id(&item_id, "itemId")?;
    let entry_uuid = parse_id(&entry_id, "entryId")?;
    let key = optional_request_key(&headers)?;
    let input = if body.is_empty() {
        PromoteChecklistRequest::default()
    } else {
        serde_json::from_slice::<PromoteChecklistRequest>(&body).map_err(|_| invalid("/"))?
    };
    let (created, detail) =
        collab::promote_checklist_entry(s.pool(), &c, item_uuid, entry_uuid, key, input).await?;
    if created
        && let Some(wake) = s.outbox_wake()
    {
        wake.notify_one();
    }
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(detail)))
}

/// Lists saved work views owned by the caller.
#[utoipa::path(
    get,
    path = "/v1/work-views",
    params(PageQuery),
    responses(
        (status = 200, description = "Saved work views page", body = Page<SavedWorkView>),
        (status = 400, description = "Invalid pagination parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
    )
)]
pub(super) async fn list_work_views(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: Uri,
) -> Result<Json<Page<SavedWorkView>>> {
    let page = parse_page_query(uri.query())?;
    Ok(Json(views::list_views(s.pool(), &c, page).await?))
}

/// Creates a saved work view for the caller.
#[utoipa::path(
    post,
    path = "/v1/work-views",
    params(("Idempotency-Key" = Option<String>, Header, description = "Optional command key for safe retry")),
    request_body = NewWorkView,
    responses(
        (status = 201, description = "Saved work view created", body = SavedWorkView),
        (status = 400, description = "Invalid view fields or filters", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot save work views", body = ErrorEnvelope),
        (status = 409, description = "Idempotency body conflict", body = ErrorEnvelope),
    )
)]
pub(super) async fn create_work_view(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(input): Json<NewWorkView>,
) -> Result<(StatusCode, Json<SavedWorkView>)> {
    let key = optional_request_key(&headers)?;
    let view = views::create_view(s.pool(), &c, key, input).await?;
    Ok((StatusCode::CREATED, Json(view)))
}

/// Returns one saved work view owned by the caller.
#[utoipa::path(
    get,
    path = "/v1/work-views/{viewId}",
    params(("viewId" = String, Path, description = "Saved work view id")),
    responses(
        (status = 200, description = "Saved work view", body = SavedWorkView),
        (status = 400, description = "Invalid view id", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Saved work view not found", body = ErrorEnvelope),
    )
)]
pub(super) async fn get_work_view(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(view_id): Path<String>,
) -> Result<Json<SavedWorkView>> {
    let id = parse_id(&view_id, "viewId")?;
    Ok(Json(views::get_view(s.pool(), &c, id).await?))
}

/// Updates a saved work view owned by the caller.
#[utoipa::path(
    patch,
    path = "/v1/work-views/{viewId}",
    params(("viewId" = String, Path, description = "Saved work view id")),
    request_body = PatchWorkView,
    responses(
        (status = 200, description = "Updated saved work view", body = SavedWorkView),
        (status = 400, description = "Invalid patch payload", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot edit work views", body = ErrorEnvelope),
        (status = 404, description = "Saved work view not found", body = ErrorEnvelope),
        (status = 409, description = "Stale version", body = ErrorEnvelope),
    )
)]
pub(super) async fn patch_work_view(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(view_id): Path<String>,
    Json(input): Json<PatchWorkView>,
) -> Result<Json<SavedWorkView>> {
    let id = parse_id(&view_id, "viewId")?;
    Ok(Json(views::patch_view(s.pool(), &c, id, input).await?))
}

/// Deletes a saved work view owned by the caller.
#[utoipa::path(
    delete,
    path = "/v1/work-views/{viewId}",
    params(
        ("viewId" = String, Path, description = "Saved work view id"),
        ("expectedVersion" = Option<i64>, Query, description = "Optional expected version guard"),
    ),
    responses(
        (status = 204, description = "Saved work view deleted"),
        (status = 400, description = "Invalid parameter", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guests cannot delete work views", body = ErrorEnvelope),
        (status = 404, description = "Saved work view not found", body = ErrorEnvelope),
        (status = 409, description = "Stale version", body = ErrorEnvelope),
    )
)]
pub(super) async fn delete_work_view(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(view_id): Path<String>,
    uri: Uri,
) -> Result<StatusCode> {
    let id = parse_id(&view_id, "viewId")?;
    let expected = parse_expected_version_query(uri.query(), false)?;
    views::delete_view(s.pool(), &c, id, expected).await?;
    Ok(StatusCode::NO_CONTENT)
}
