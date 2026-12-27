//! Work items, links, collaboration, checklist promotion, bulk edit, and saved views HTTP wiring.
mod approval_handlers;
mod collab_handlers;
mod essentials_handlers;
mod handlers;
mod image_handlers;

use super::{OrgState, request_key};
use crate::workspace::FileDownloadResponse;
use achilles_tasks::{
    Page, Result, invalid,
    items::{
        approvals::{CreateItemApprovalRequest, WorkItemApproval},
        facets::{WorkChoice, WorkFacets},
        images::{RegisterWorkItemImage, WorkItemImage},
        mentions::MentionCandidate,
        parse_sort,
        rank::RankWorkItem,
        types::{
            ArchiveFilter, BulkEditResult, BulkEditTarget, BulkEditWorkItems, ChecklistEntry,
            FocusFilter, MoveWorkItem, NewChecklistEntry, NewWorkComment, NewWorkItem, NewWorkView,
            PatchChecklistEntry, PatchWorkItem, PatchWorkView, ProductContribution,
            PromoteChecklistRequest, ReparentWorkItem, ReplaceWatchers, ReplaceWorkLinks,
            SavedWorkView, TransitionWorkItem, WorkComment, WorkHistoryEntry, WorkItemCapabilities,
            WorkItemChanges, WorkItemDetail, WorkItemSummary, WorkItemsFilter, WorkWatchers,
        },
        validate_category, validate_date, validate_priority, validate_type_key,
    },
    parse_id,
};
use axum::{
    Router,
    http::HeaderMap,
    routing::{get, patch, post, put},
};
use utoipa::OpenApi;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        handlers::list_work_items,
        handlers::create_work_item,
        handlers::bulk_edit_work_items,
        handlers::get_work_item,
        handlers::patch_work_item,
        handlers::move_work_item,
        handlers::reparent_work_item,
        handlers::transition_work_item,
        handlers::replace_work_item_links,
        essentials_handlers::rank_work_item,
        essentials_handlers::list_work_item_mention_candidates,
        image_handlers::register_work_item_image,
        image_handlers::download_work_item_image,
        approval_handlers::list_work_item_approval_requests,
        approval_handlers::create_work_item_approval_request,
        collab_handlers::list_work_item_comments,
        collab_handlers::create_work_item_comment,
        collab_handlers::replace_work_item_watchers,
        collab_handlers::list_work_item_history,
        collab_handlers::add_work_item_checklist_entry,
        collab_handlers::patch_work_item_checklist_entry,
        collab_handlers::delete_work_item_checklist_entry,
        collab_handlers::promote_work_item_checklist_entry,
        collab_handlers::list_work_views,
        collab_handlers::create_work_view,
        collab_handlers::get_work_view,
        collab_handlers::patch_work_view,
        collab_handlers::delete_work_view,
    ),
    components(schemas(
        NewWorkItem,
        PatchWorkItem,
        WorkItemChanges,
        MoveWorkItem,
        ReparentWorkItem,
        TransitionWorkItem,
        ReplaceWorkLinks,
        RankWorkItem,
        MentionCandidate,
        RegisterWorkItemImage,
        WorkItemImage,
        FileDownloadResponse,
        CreateItemApprovalRequest,
        WorkItemApproval,
        BulkEditTarget,
        BulkEditWorkItems,
        BulkEditResult,
        WorkItemSummary,
        WorkFacets,
        WorkChoice,
        WorkItemDetail,
        WorkItemCapabilities,
        ProductContribution,
        ChecklistEntry,
        NewChecklistEntry,
        PatchChecklistEntry,
        PromoteChecklistRequest,
        NewWorkComment,
        WorkComment,
        ReplaceWatchers,
        WorkWatchers,
        WorkHistoryEntry,
        NewWorkView,
        PatchWorkView,
        SavedWorkView,
        Page<WorkItemSummary>,
        Page<WorkItemApproval>,
        Page<WorkComment>,
        Page<WorkHistoryEntry>,
        Page<SavedWorkView>,
        Page<MentionCandidate>,
    ))
)]
pub(super) struct ItemsDoc;

pub(super) fn openapi() -> utoipa::openapi::OpenApi {
    ItemsDoc::openapi()
}

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/work-items",
            get(handlers::list_work_items).post(handlers::create_work_item),
        )
        .route(
            "/v1/work-items/bulk-edit",
            post(handlers::bulk_edit_work_items),
        )
        .route(
            "/v1/work-items/{itemId}",
            get(handlers::get_work_item).patch(handlers::patch_work_item),
        )
        .route(
            "/v1/work-items/{itemId}/move",
            post(handlers::move_work_item),
        )
        .route(
            "/v1/work-items/{itemId}/reparent",
            post(handlers::reparent_work_item),
        )
        .route(
            "/v1/work-items/{itemId}/transition",
            post(handlers::transition_work_item),
        )
        .route(
            "/v1/work-items/{itemId}/links",
            put(handlers::replace_work_item_links),
        )
        .route(
            "/v1/work-items/{itemId}/rank",
            post(essentials_handlers::rank_work_item),
        )
        .route(
            "/v1/work-items/{itemId}/mention-candidates",
            get(essentials_handlers::list_work_item_mention_candidates),
        )
        .route(
            "/v1/work-items/{itemId}/images",
            post(image_handlers::register_work_item_image),
        )
        .route(
            "/v1/work-items/{itemId}/images/{blobId}/download",
            get(image_handlers::download_work_item_image),
        )
        .merge(approval_handlers::router())
        .route(
            "/v1/work-items/{itemId}/comments",
            get(collab_handlers::list_work_item_comments)
                .post(collab_handlers::create_work_item_comment),
        )
        .route(
            "/v1/work-items/{itemId}/watchers",
            put(collab_handlers::replace_work_item_watchers),
        )
        .route(
            "/v1/work-items/{itemId}/history",
            get(collab_handlers::list_work_item_history),
        )
        .route(
            "/v1/work-items/{itemId}/checklist",
            post(collab_handlers::add_work_item_checklist_entry),
        )
        .route(
            "/v1/work-items/{itemId}/checklist/{entryId}",
            patch(collab_handlers::patch_work_item_checklist_entry)
                .delete(collab_handlers::delete_work_item_checklist_entry),
        )
        .route(
            "/v1/work-items/{itemId}/checklist/{entryId}/promote",
            post(collab_handlers::promote_work_item_checklist_entry),
        )
        .route(
            "/v1/work-views",
            get(collab_handlers::list_work_views).post(collab_handlers::create_work_view),
        )
        .route(
            "/v1/work-views/{viewId}",
            get(collab_handlers::get_work_view)
                .patch(collab_handlers::patch_work_view)
                .delete(collab_handlers::delete_work_view),
        )
}

/// Validates `Idempotency-Key` when supplied, returning `Ok(None)` when the header is absent.
pub(super) fn optional_request_key(headers: &HeaderMap) -> Result<Option<&str>> {
    if headers.contains_key("Idempotency-Key") {
        Ok(Some(request_key(headers)?))
    } else {
        Ok(None)
    }
}

fn decode_query_component(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while let Some(&b) = bytes.get(i) {
        if b == b'+' {
            out.push(b' ');
            i += 1;
        } else if b == b'%'
            && let (Some(&hi), Some(&lo)) = (bytes.get(i + 1), bytes.get(i + 2))
            && let (Some(hi), Some(lo)) = (hex_val(hi), hex_val(lo))
        {
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(b);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn parse_bool(raw: &str, field: &str) -> Result<bool> {
    match raw {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(invalid(field)),
    }
}

fn set_once<T>(slot: &mut Option<T>, value: T, field: &str) -> Result<()> {
    if slot.is_some() {
        return Err(invalid(field));
    }
    *slot = Some(value);
    Ok(())
}

/// Parses `GET /v1/work-items` query parameters, supporting repeated OR params and rejecting unknown keys.
pub(super) fn parse_items_query(raw: Option<&str>) -> Result<WorkItemsFilter> {
    let mut filter = WorkItemsFilter {
        limit: 50,
        ..WorkItemsFilter::default()
    };
    let mut focus_kind: Option<String> = None;
    let mut focus_id: Option<String> = None;
    let mut has_sort = false;
    let mut has_archive = false;
    let mut has_limit = false;

    let Some(qs) = raw.filter(|s| !s.is_empty()) else {
        return Ok(filter);
    };

    for pair in qs.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k_raw, v_raw) = pair.split_once('=').unwrap_or((pair, ""));
        let key = decode_query_component(k_raw);
        let val = decode_query_component(v_raw);
        match key.as_str() {
            "q" => {
                let trimmed = val.trim();
                if trimmed.len() > 200 {
                    return Err(invalid("q"));
                }
                let q_val = if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_owned())
                };
                if let Some(s) = q_val {
                    set_once(&mut filter.q, s, "q")?;
                }
            }
            "focusKind" => set_once(&mut focus_kind, val, "focusKind")?,
            "focusId" => set_once(&mut focus_id, val, "focusId")?,
            "projectId" => filter.project_ids.push(parse_id(&val, "projectId")?),
            "productId" => filter.product_ids.push(parse_id(&val, "productId")?),
            "featureId" => filter.feature_ids.push(parse_id(&val, "featureId")?),
            "teamId" => filter.team_ids.push(parse_id(&val, "teamId")?),
            "assigneeId" => filter.assignee_ids.push(parse_id(&val, "assigneeId")?),
            "typeId" | "typeKey" => filter.type_keys.push(validate_type_key(&val, &key)?),
            "category" => {
                validate_category(&val, "category")?;
                filter.categories.push(val);
            }
            "priority" => {
                validate_priority(&val, "priority")?;
                filter.priorities.push(val);
            }
            "sprintId" => filter.sprint_ids.push(parse_id(&val, "sprintId")?),
            "source" => {
                let t = val.trim();
                if t.is_empty() || t.len() > 60 {
                    return Err(invalid("source"));
                }
                filter.sources.push(t.to_owned());
            }
            "label" => {
                let t = val.trim();
                if t.is_empty() || t.len() > 60 {
                    return Err(invalid("label"));
                }
                filter.labels.push(t.to_owned());
            }
            "dueFromOn" => {
                validate_date(&val, "dueFromOn")?;
                set_once(&mut filter.due_from_on, val, "dueFromOn")?;
            }
            "dueToOn" => {
                validate_date(&val, "dueToOn")?;
                set_once(&mut filter.due_to_on, val, "dueToOn")?;
            }
            "isBlocked" => {
                let parsed = parse_bool(&val, "isBlocked")?;
                set_once(&mut filter.is_blocked, parsed, "isBlocked")?;
            }
            "isUnassigned" => {
                let parsed = parse_bool(&val, "isUnassigned")?;
                set_once(&mut filter.is_unassigned, parsed, "isUnassigned")?;
            }
            "isUnassignedToProject" => {
                let parsed = parse_bool(&val, "isUnassignedToProject")?;
                set_once(
                    &mut filter.is_unassigned_to_project,
                    parsed,
                    "isUnassignedToProject",
                )?;
            }
            "isUnassignedToTeam" => {
                let parsed = parse_bool(&val, "isUnassignedToTeam")?;
                set_once(
                    &mut filter.is_unassigned_to_team,
                    parsed,
                    "isUnassignedToTeam",
                )?;
            }
            "archive" => {
                if has_archive {
                    return Err(invalid("archive"));
                }
                has_archive = true;
                filter.archive = match val.as_str() {
                    "exclude" => ArchiveFilter::Exclude,
                    "include" => ArchiveFilter::Include,
                    "only" => ArchiveFilter::Only,
                    _ => return Err(invalid("archive")),
                };
            }
            "sort" => {
                if has_sort {
                    return Err(invalid("sort"));
                }
                has_sort = true;
                filter.sort = parse_sort(&val, "sort")?;
            }
            "limit" => {
                if has_limit {
                    return Err(invalid("limit"));
                }
                has_limit = true;
                let parsed: i64 = val.parse().map_err(|_| invalid("limit"))?;
                if parsed <= 0 {
                    return Err(invalid("limit"));
                }
                filter.limit = parsed.min(100);
            }
            "cursor" => set_once(&mut filter.cursor, val, "cursor")?,
            _ => return Err(invalid(&key)),
        }
    }

    match (focus_kind, focus_id) {
        (Some(kind), Some(id_raw)) => {
            let id = parse_id(&id_raw, "focusId")?;
            filter.focus = Some(match kind.as_str() {
                "product" => FocusFilter::Product(id),
                "project" => FocusFilter::Project(id),
                _ => return Err(invalid("focusKind")),
            });
        }
        (None, None) => {}
        (Some(_), None) => return Err(invalid("focusId")),
        (None, Some(_)) => return Err(invalid("focusKind")),
    }

    // Canonicalize repeated sets so cursor fingerprints are order-independent.
    filter.project_ids.sort();
    filter.project_ids.dedup();
    filter.product_ids.sort();
    filter.product_ids.dedup();
    filter.feature_ids.sort();
    filter.feature_ids.dedup();
    filter.team_ids.sort();
    filter.team_ids.dedup();
    filter.assignee_ids.sort();
    filter.assignee_ids.dedup();
    filter.type_keys.sort();
    filter.type_keys.dedup();
    filter.categories.sort();
    filter.categories.dedup();
    filter.priorities.sort();
    filter.priorities.dedup();
    filter.sprint_ids.sort();
    filter.sprint_ids.dedup();
    filter.sources.sort();
    filter.sources.dedup();
    filter.labels.sort();
    filter.labels.dedup();

    Ok(filter)
}

/// Parses `limit` and `cursor` into `PageQuery` without needing axum's `query` feature.
pub(super) fn parse_page_query(raw: Option<&str>) -> Result<achilles_tasks::PageQuery> {
    let mut limit = None;
    let mut cursor = None;
    if let Some(qs) = raw.filter(|s| !s.is_empty()) {
        for pair in qs.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k_raw, v_raw) = pair.split_once('=').unwrap_or((pair, ""));
            let key = decode_query_component(k_raw);
            let val = decode_query_component(v_raw);
            match key.as_str() {
                "limit" => {
                    let parsed: u32 = val.parse().map_err(|_| invalid("limit"))?;
                    set_once(&mut limit, parsed, "limit")?;
                }
                "cursor" => set_once(&mut cursor, val, "cursor")?,
                _ => return Err(invalid(&key)),
            }
        }
    }
    Ok(achilles_tasks::PageQuery { limit, cursor })
}

/// Parses `expectedVersion` from a DELETE query string, rejecting unknown query parameters.
pub(super) fn parse_expected_version_query(
    raw: Option<&str>,
    required: bool,
) -> Result<Option<i64>> {
    let mut version = None;
    if let Some(qs) = raw.filter(|s| !s.is_empty()) {
        for pair in qs.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k_raw, v_raw) = pair.split_once('=').unwrap_or((pair, ""));
            let key = decode_query_component(k_raw);
            let val = decode_query_component(v_raw);
            if key == "expectedVersion" {
                let parsed: i64 = val.parse().map_err(|_| invalid("expectedVersion"))?;
                if parsed <= 0 {
                    return Err(invalid("expectedVersion"));
                }
                set_once(&mut version, parsed, "expectedVersion")?;
            } else {
                return Err(invalid(&key));
            }
        }
    }
    if required && version.is_none() {
        return Err(invalid("expectedVersion"));
    }
    Ok(version)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing, reason = "unit tests")]
mod tests {
    use super::*;

    #[test]
    fn openapi_publishes_work_item_and_view_paths() {
        let doc = serde_json::to_value(openapi()).unwrap();
        let paths = doc["paths"].as_object().unwrap();
        for path in [
            "/v1/work-items",
            "/v1/work-items/bulk-edit",
            "/v1/work-items/{itemId}",
            "/v1/work-items/{itemId}/move",
            "/v1/work-items/{itemId}/reparent",
            "/v1/work-items/{itemId}/transition",
            "/v1/work-items/{itemId}/links",
            "/v1/work-items/{itemId}/comments",
            "/v1/work-items/{itemId}/watchers",
            "/v1/work-items/{itemId}/history",
            "/v1/work-items/{itemId}/checklist",
            "/v1/work-items/{itemId}/checklist/{entryId}",
            "/v1/work-items/{itemId}/checklist/{entryId}/promote",
            "/v1/work-views",
            "/v1/work-views/{viewId}",
        ] {
            assert!(paths.contains_key(path), "missing OpenAPI path {path}");
        }
        let schemas = doc["components"]["schemas"].as_object().unwrap();
        for name in [
            "NewWorkItem",
            "PatchWorkItem",
            "WorkItemDetail",
            "WorkItemSummary",
            "BulkEditWorkItems",
            "SavedWorkView",
        ] {
            assert!(schemas.contains_key(name), "missing schema {name}");
        }
        assert_eq!(schemas["NewWorkItem"]["additionalProperties"], false);
        assert_eq!(schemas["PatchWorkItem"]["additionalProperties"], false);
    }

    #[test]
    fn items_query_parses_repeated_or_params_and_rejects_half_focus() {
        let f = parse_items_query(Some(
            "category=todo&category=in_progress&priority=high&archive=include&sort=-dueOn&limit=250",
        ))
        .unwrap();
        assert_eq!(f.categories, vec!["in_progress", "todo"]);
        assert_eq!(f.priorities, vec!["high"]);
        assert_eq!(f.archive, ArchiveFilter::Include);
        assert!(f.sort.descending);
        assert_eq!(f.limit, 100);

        assert!(parse_items_query(Some("focusKind=product")).is_err());
        assert!(parse_items_query(Some("unknown=1")).is_err());
        assert!(parse_items_query(Some("limit=0")).is_err());
    }
}
