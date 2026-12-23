//! Read-only Base data source projection for Work items; write attempts are refused.
use super::parse_filtered_query;
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};
use achilles_tasks::{
    Result, denied, invalid,
    items::types::FocusFilter,
    parse_id,
    resources::projections::{
        BaseProjectionPage, BaseWorkItemsQuery, base_work_items, parse_base_fields,
        validate_base_group_by,
    },
};
use axum::{
    Router,
    extract::State,
    http::Uri,
    routing::{get, post},
};

#[derive(utoipa::OpenApi)]
#[openapi(paths(list_work_items_source), components(schemas(BaseProjectionPage)))]
pub(super) struct BaseDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/base/sources/work/items",
            get(list_work_items_source)
                .post(forbidden_write)
                .put(forbidden_write)
                .patch(forbidden_write)
                .delete(forbidden_write),
        )
        .route(
            "/v1/base/sources/work/items/{itemId}",
            post(forbidden_write)
                .put(forbidden_write)
                .patch(forbidden_write)
                .delete(forbidden_write),
        )
}

/// Rejects every Base write path with `403 permission_denied`, even for Work editors.
async fn forbidden_write() -> Result<axum::http::StatusCode> {
    Err(denied())
}

/// Returns authorized live Work items or grouped counts for one Base query.
#[utoipa::path(
    get,
    path = "/v1/base/sources/work/items",
    params(
        ("focusKind" = Option<String>, Query, description = "Optional product or project focus"),
        ("focusId" = Option<String>, Query, description = "Focus entity id"),
        ("fields" = Option<String>, Query, description = "Comma-separated allowed fields"),
        ("groupBy" = Option<String>, Query, description = "status, team, project, assignee, type, or priority"),
        ("query" = Option<String>, Query, description = "Search text"),
        ("limit" = Option<u32>, Query, description = "Page size"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor"),
    ),
    responses(
        (status = 200, description = "Authorized read-only projection", body = BaseProjectionPage),
        (status = 400, description = "Invalid query, field, or grouping", body = ErrorEnvelope),
        (status = 404, description = "Focus entity not found or unreadable", body = ErrorEnvelope),
    )
)]
pub(super) async fn list_work_items_source(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    uri: Uri,
) -> Result<axum::Json<BaseProjectionPage>> {
    let (filters, page) = parse_filtered_query(
        &uri,
        &["focusKind", "focusId", "fields", "groupBy", "query"],
    )?;
    let mut focus_kind = None;
    let mut focus_id = None;
    let mut fields_raw = None;
    let mut group_by_raw = None;
    let mut search = None;
    for (key, value) in filters {
        match key.as_str() {
            "focusKind" => {
                if focus_kind.replace(value).is_some() {
                    return Err(invalid("focusKind"));
                }
            }
            "focusId" => {
                if focus_id.replace(value).is_some() {
                    return Err(invalid("focusId"));
                }
            }
            "fields" => {
                if fields_raw.replace(value).is_some() {
                    return Err(invalid("fields"));
                }
            }
            "groupBy" => {
                if group_by_raw.replace(value).is_some() {
                    return Err(invalid("groupBy"));
                }
            }
            "query" => {
                if search.replace(value).is_some() {
                    return Err(invalid("query"));
                }
            }
            _ => return Err(invalid(&key)),
        }
    }
    let focus = match (focus_kind, focus_id) {
        (Some(kind), Some(id)) => {
            let id = parse_id(&id, "focusId")?;
            Some(match kind.as_str() {
                "product" => FocusFilter::Product(id),
                "project" => FocusFilter::Project(id),
                _ => return Err(invalid("focusKind")),
            })
        }
        (None, None) => None,
        (Some(_), None) => return Err(invalid("focusId")),
        (None, Some(_)) => return Err(invalid("focusKind")),
    };
    let fields = parse_base_fields(fields_raw.as_deref())?;
    let group_by = validate_base_group_by(group_by_raw.as_deref())?;
    Ok(axum::Json(
        base_work_items(
            s.pool(),
            &c,
            BaseWorkItemsQuery {
                focus,
                fields,
                group_by,
                search,
                limit: page.limit,
                cursor: page.cursor,
            },
        )
        .await?,
    ))
}
