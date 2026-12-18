//! Work endpoints share the directory session and request transaction boundaries.
mod catalog;
mod contexts;
mod delivery;
mod items;
mod resources;
mod rosters;
use super::{OrgCaller, OrgState};
use achilles_tasks::{Result, invalid};
use axum::{Router, http::HeaderMap};
use utoipa::OpenApi;

pub(super) fn router() -> Router<OrgState> {
    contexts::router()
        .merge(delivery::router())
        .merge(items::router())
        .merge(catalog::router())
        .merge(rosters::router())
        .merge(resources::router())
}

pub(super) fn openapi() -> utoipa::openapi::OpenApi {
    let mut doc = contexts::ContextDoc::openapi();
    doc.merge(delivery::openapi());
    doc.merge(items::openapi());
    doc.merge(catalog::openapi());
    doc.merge(rosters::openapi());
    doc.merge(resources::openapi());
    doc
}

pub(super) fn request_key(headers: &HeaderMap) -> Result<&str> {
    headers
        .get("Idempotency-Key")
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.trim().is_empty() && v.len() <= 128)
        .ok_or_else(|| invalid("Idempotency-Key"))
}

fn pagination(uri: &axum::http::Uri) -> Result<achilles_tasks::PageQuery> {
    filtered_page(uri, &[])
}

fn filtered_page(uri: &axum::http::Uri, filters: &[&str]) -> Result<achilles_tasks::PageQuery> {
    for pair in uri
        .query()
        .unwrap_or_default()
        .split('&')
        .filter(|s| !s.is_empty())
    {
        let key = pair.split('=').next().unwrap_or_default();
        if !matches!(key, "limit" | "cursor") && !filters.contains(&key) {
            return Err(invalid("query"));
        }
    }
    let (limit, cursor) = super::teams::page_query(uri.query());
    let limit = limit
        .map(|v| v.parse().map_err(|_| invalid("limit")))
        .transpose()?;
    Ok(achilles_tasks::PageQuery { limit, cursor })
}
