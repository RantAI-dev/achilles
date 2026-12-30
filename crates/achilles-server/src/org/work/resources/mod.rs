//! HTTP wiring for connected Work resources: links, captures, context Docs, and projections.
mod base;
mod calendar;
mod captures;
mod context_docs;
mod links;
pub(in crate::org::work) mod source_access;
mod time_blocks;

use crate::org::OrgState;
use crate::web_guard::percent_decode_lossy;
use achilles_tasks::{PageQuery, Result, invalid};
use axum::Router;
use axum::http::{HeaderMap, Uri};
use utoipa::OpenApi as _;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .merge(links::router())
        .merge(captures::router())
        .merge(context_docs::router())
        .merge(base::router())
        .merge(calendar::router())
        .merge(time_blocks::router())
}

pub(super) fn openapi() -> utoipa::openapi::OpenApi {
    let mut doc = links::LinksDoc::openapi();
    doc.merge(captures::CapturesDoc::openapi());
    doc.merge(context_docs::ContextDocsDoc::openapi());
    doc.merge(base::BaseDoc::openapi());
    doc.merge(calendar::CalendarDoc::openapi());
    doc.merge(time_blocks::TimeBlocksDoc::openapi());
    doc
}

/// Parses an optional `Idempotency-Key` header, failing closed on an empty or overlong value.
pub(super) fn optional_request_key(headers: &HeaderMap) -> Result<Option<&str>> {
    if !headers.contains_key("Idempotency-Key") {
        return Ok(None);
    }
    headers
        .get("Idempotency-Key")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.trim().is_empty() && value.len() <= 128)
        .map(Some)
        .ok_or_else(|| invalid("Idempotency-Key"))
}

/// Parses the required `Idempotency-Key` header for capture commands.
pub(super) fn required_request_key(headers: &HeaderMap) -> Result<&str> {
    optional_request_key(headers)?.ok_or_else(|| invalid("Idempotency-Key"))
}

/// Percent-decodes a query string into ordered key/value pairs.
pub(super) fn query_pairs(uri: &Uri) -> Result<Vec<(String, String)>> {
    let Some(raw) = uri.query().filter(|query| !query.is_empty()) else {
        return Ok(Vec::new());
    };
    let mut pairs = Vec::new();
    for segment in raw.split('&').filter(|segment| !segment.is_empty()) {
        let (key_raw, value_raw) = segment.split_once('=').unwrap_or((segment, ""));
        let key = percent_decode_lossy(key_raw);
        let value = percent_decode_lossy(value_raw);
        pairs.push((key, value));
    }
    Ok(pairs)
}

/// Parses `limit` and `cursor` query values (rejecting unknown keys) into a [`PageQuery`].
pub(super) fn parse_page_query(uri: &Uri, allowed: &[&str]) -> Result<PageQuery> {
    let mut limit = None;
    let mut cursor = None;
    for (key, value) in query_pairs(uri)? {
        if key == "limit" {
            if limit.is_some() {
                return Err(invalid("limit"));
            }
            let parsed: u32 = value.parse().map_err(|_| invalid("limit"))?;
            if parsed == 0 {
                return Err(invalid("limit"));
            }
            limit = Some(parsed.min(100));
        } else if key == "cursor" {
            if cursor.is_some() {
                return Err(invalid("cursor"));
            }
            cursor = Some(value);
        } else if !allowed.contains(&key.as_str()) {
            return Err(invalid(&key));
        }
    }
    Ok(PageQuery { limit, cursor })
}

/// Parses only the non-page query keys in `allowed`, returning them alongside the page query.
pub(super) fn parse_filtered_query(
    uri: &Uri,
    allowed: &[&str],
) -> Result<(Vec<(String, String)>, PageQuery)> {
    let page = parse_page_query(uri, allowed)?;
    let mut filters = Vec::new();
    for (key, value) in query_pairs(uri)? {
        if key == "limit" || key == "cursor" {
            continue;
        }
        filters.push((key, value));
    }
    Ok((filters, page))
}

pub(super) fn parse_expected_version(uri: &Uri, required: bool) -> Result<Option<i64>> {
    let mut version = None;
    for (key, value) in query_pairs(uri)? {
        if key != "expectedVersion" {
            return Err(invalid(&key));
        }
        if version.is_some() {
            return Err(invalid("expectedVersion"));
        }
        let parsed: i64 = value.parse().map_err(|_| invalid("expectedVersion"))?;
        if parsed <= 0 {
            return Err(invalid("expectedVersion"));
        }
        version = Some(parsed);
    }
    if required && version.is_none() {
        return Err(invalid("expectedVersion"));
    }
    Ok(version)
}

pub(super) fn encode_offset_cursor(offset: usize) -> String {
    hex::encode(format!("offset:{offset}").as_bytes())
}

pub(super) fn decode_offset_cursor(raw: &str) -> Result<usize> {
    let bytes = hex::decode(raw).map_err(|_| invalid("cursor"))?;
    let text = String::from_utf8(bytes).map_err(|_| invalid("cursor"))?;
    let Some(rest) = text.strip_prefix("offset:") else {
        return Err(invalid("cursor"));
    };
    rest.parse::<usize>().map_err(|_| invalid("cursor"))
}

pub(super) fn paginate_owned<T>(rows: Vec<T>, page: PageQuery) -> Result<(Vec<T>, Option<String>)> {
    let limit = page.limit.map_or(50, |limit| limit.clamp(1, 100));
    let offset = page
        .cursor
        .as_deref()
        .map(decode_offset_cursor)
        .transpose()?
        .unwrap_or(0);
    let limit_usize = usize::try_from(limit).unwrap_or(usize::MAX);
    let mut data: Vec<T> = rows
        .into_iter()
        .skip(offset)
        .take(limit_usize + 1)
        .collect();
    let has_more = data.len() > limit_usize;
    if has_more {
        data.truncate(limit_usize);
    }
    let next_cursor = if has_more && !data.is_empty() {
        let next_offset = offset.saturating_add(data.len());
        Some(encode_offset_cursor(next_offset))
    } else {
        None
    };
    Ok((data, next_cursor))
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "unit tests"
)]
mod tests {
    use super::*;

    #[test]
    fn openapi_publishes_work_resource_paths() {
        let doc = serde_json::to_value(openapi()).unwrap();
        let paths = doc["paths"].as_object().expect("paths");
        for path in [
            "/v1/work-items/{itemId}/resource-links",
            "/v1/work-items/{itemId}/resource-links/{linkId}",
            "/v1/work-resource-links",
            "/v1/work-captures",
            "/v1/work-contexts/{kind}/{id}/documents",
            "/v1/work-contexts/{kind}/{id}/documents/{linkId}",
            "/v1/base/sources/work/items",
            "/v1/work-calendar-markers",
        ] {
            assert!(paths.contains_key(path), "missing OpenAPI path: {path}");
        }
    }
}
