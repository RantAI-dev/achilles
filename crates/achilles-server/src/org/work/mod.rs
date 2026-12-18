//! Work endpoints share the directory session and request transaction boundaries.
mod contexts;
use super::{OrgCaller, OrgState};
use achilles_tasks::{Result, invalid};
use axum::{Router, http::HeaderMap};
use utoipa::OpenApi;

pub(super) fn router() -> Router<OrgState> {
    contexts::router()
}

pub(super) fn openapi() -> utoipa::openapi::OpenApi {
    contexts::ContextDoc::openapi()
}

pub(super) fn request_key(headers: &HeaderMap) -> Result<&str> {
    headers
        .get("Idempotency-Key")
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.trim().is_empty() && v.len() <= 128)
        .ok_or_else(|| invalid("Idempotency-Key"))
}

fn pagination(uri: &axum::http::Uri) -> Result<achilles_tasks::PageQuery> {
    let (limit, cursor) = super::teams::page_query(uri.query());
    let limit = limit
        .map(|v| v.parse().map_err(|_| invalid("limit")))
        .transpose()?;
    Ok(achilles_tasks::PageQuery { limit, cursor })
}
