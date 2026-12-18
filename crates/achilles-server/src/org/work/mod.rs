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
