//! Work item approval request endpoints backed by Requests.
use super::super::{OrgCaller, OrgState, request_key};
use super::parse_page_query;
use achilles_tasks::{
    Page, Result,
    items::approvals::{self, CreateItemApprovalRequest, WorkItemApproval},
    parse_id,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    routing::get,
};

pub(super) fn router() -> Router<OrgState> {
    Router::new().route(
        "/v1/work-items/{itemId}/approval-requests",
        get(list_work_item_approval_requests).post(create_work_item_approval_request),
    )
}

#[utoipa::path(
    get,
    path = "/v1/work-items/{itemId}/approval-requests",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("limit" = Option<u32>, Query, description = "Page size (1..=100, default 50)"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor"),
    ),
    responses(
        (status = 200, description = "Approval gates for this work item", body = Page<WorkItemApproval>),
        (status = 400, description = "Invalid item id or query", body = crate::middleware::ErrorEnvelope),
        (status = 401, description = "No live session", body = crate::middleware::ErrorEnvelope),
        (status = 404, description = "Work item not found or unreadable", body = crate::middleware::ErrorEnvelope),
    )
)]
pub(super) async fn list_work_item_approval_requests(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<WorkItemApproval>>> {
    let id = parse_id(&item_id, "itemId")?;
    let page = parse_page_query(uri.query())?;
    Ok(Json(
        approvals::list_item_approvals(s.pool(), &c, id, page).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/work-items/{itemId}/approval-requests",
    params(
        ("itemId" = String, Path, description = "Work item id"),
        ("Idempotency-Key" = String, Header, description = "Unique command key for safe retry"),
    ),
    request_body = CreateItemApprovalRequest,
    responses(
        (status = 201, description = "Approval request linked to the work item", body = WorkItemApproval),
        (status = 400, description = "Invalid approval request", body = crate::middleware::ErrorEnvelope),
        (status = 401, description = "No live session", body = crate::middleware::ErrorEnvelope),
        (status = 403, description = "Caller cannot request approval", body = crate::middleware::ErrorEnvelope),
        (status = 404, description = "Work item not found or unreadable", body = crate::middleware::ErrorEnvelope),
        (status = 409, description = "Stale version, archived item, or key reuse", body = crate::middleware::ErrorEnvelope),
    )
)]
pub(super) async fn create_work_item_approval_request(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(item_id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<CreateItemApprovalRequest>,
) -> Result<(StatusCode, Json<WorkItemApproval>)> {
    let id = parse_id(&item_id, "itemId")?;
    let key = request_key(&headers)?;
    let result = approvals::create_item_approval(s.pool(), &c, id, key, input).await?;
    Ok((StatusCode::CREATED, Json(result)))
}
