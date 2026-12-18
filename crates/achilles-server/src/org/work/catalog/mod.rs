//! Product catalog, discovery, release snapshots, and outcome endpoints.
mod areas;
mod features;
mod opportunities;
mod outcomes;
mod releases;

use super::OrgState;
use achilles_tasks::{PageQuery, Result, invalid};
use axum::{Router, http::Uri};
use utoipa::OpenApi;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .merge(areas::router())
        .merge(features::router())
        .merge(opportunities::router())
        .merge(releases::router())
        .merge(outcomes::router())
}

pub(super) fn openapi() -> utoipa::openapi::OpenApi {
    let mut doc = areas::AreaDoc::openapi();
    doc.merge(features::FeatureDoc::openapi());
    doc.merge(opportunities::OpportunityDoc::openapi());
    doc.merge(releases::ReleaseDoc::openapi());
    doc.merge(outcomes::OutcomeDoc::openapi());
    doc
}

fn decode_component(raw: &str, field: &str) -> Result<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes.get(i) {
            Some(b'+') => {
                out.push(b' ');
                i += 1;
            }
            Some(b'%') => {
                let hi = bytes.get(i + 1).copied().ok_or_else(|| invalid(field))?;
                let lo = bytes.get(i + 2).copied().ok_or_else(|| invalid(field))?;
                let pair = [hi, lo];
                let hex_str = std::str::from_utf8(&pair).map_err(|_| invalid(field))?;
                let val = u8::from_str_radix(hex_str, 16).map_err(|_| invalid(field))?;
                out.push(val);
                i += 3;
            }
            Some(&b) => {
                out.push(b);
                i += 1;
            }
            None => break,
        }
    }
    String::from_utf8(out).map_err(|_| invalid(field))
}

pub(super) fn query_pairs(uri: &Uri) -> Result<Vec<(String, String)>> {
    let Some(raw) = uri.query() else {
        return Ok(Vec::new());
    };
    let mut pairs = Vec::new();
    for segment in raw.split('&') {
        if segment.is_empty() {
            continue;
        }
        let (k, v) = segment.split_once('=').unwrap_or((segment, ""));
        let key = decode_component(k, "query")?;
        let val = decode_component(v, &key)?;
        pairs.push((key, val));
    }
    Ok(pairs)
}

pub(super) fn parse_u32(value: &str, field: &str) -> Result<u32> {
    value.parse::<u32>().map_err(|_| invalid(field))
}

pub(super) fn parse_i64(value: &str, field: &str) -> Result<i64> {
    value.parse::<i64>().map_err(|_| invalid(field))
}

pub(super) fn parse_bool(value: &str, field: &str) -> Result<bool> {
    match value {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(invalid(field)),
    }
}

pub(super) fn parse_page_query(uri: &Uri) -> Result<PageQuery> {
    let mut query = PageQuery::default();
    for (k, v) in query_pairs(uri)? {
        match k.as_str() {
            "limit" => query.limit = Some(parse_u32(&v, "limit")?),
            "cursor" => query.cursor = Some(v),
            other => return Err(invalid(other)),
        }
    }
    Ok(query)
}
