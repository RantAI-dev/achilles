//! Calendar settings, holidays and meeting rooms under `/v1/calendar/*`.
//!
//! HTTP wiring only: every rule lives in `achilles-calendar`, and handlers map `ContactsError`
//! through `ApiError::from`.

mod holidays;
mod rooms;
mod settings;

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::Router;
use axum::body::Bytes;
use axum::http::{HeaderMap, Uri, header};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer};
use serde_json::Value;

use crate::org::OrgState;

/// The same body limit as `/v1/auth/*` and `/v1/admin/*`.
const MAX_BODY_BYTES: usize = 16 * 1024;

/// All calendar routes, still carrying `OrgState`; `router.rs` supplies the state and layers.
pub(crate) fn router() -> Router<OrgState> {
    Router::new()
        .merge(settings::router())
        .merge(holidays::router())
        .merge(rooms::router())
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY_BYTES))
}

/// The OpenAPI paths and schemas of every calendar area, merged into the server's document.
pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    use utoipa::OpenApi as _;
    let mut doc = settings::SettingsDoc::openapi();
    doc.merge(holidays::HolidaysDoc::openapi());
    doc.merge(rooms::RoomsDoc::openapi());
    doc
}

pub(super) fn deserialize_present<'de, T, D>(deserializer: D) -> Result<Option<T>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

pub(super) fn parse_json_value(headers: &HeaderMap, bytes: &Bytes) -> Result<Value, ApiError> {
    if !has_json_content_type(headers) {
        return Err(ApiError::new(ErrorCode::UnsupportedMediaType));
    }
    serde_json::from_slice::<Value>(bytes).map_err(|_| {
        ApiError::new(ErrorCode::InvalidRequest).with_message("The request body is not valid JSON.")
    })
}

pub(super) fn deserialize_value<T: DeserializeOwned>(value: Value) -> Result<T, ApiError> {
    serde_json::from_value::<T>(value).map_err(|_| {
        ApiError::new(ErrorCode::InvalidRequest).with_message("The request body is not valid.")
    })
}

fn has_json_content_type(headers: &HeaderMap) -> bool {
    let Some(raw) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let mime = raw.split(';').next().unwrap_or("").trim();
    mime.eq_ignore_ascii_case("application/json")
        || (mime.starts_with("application/") && mime.ends_with("+json"))
}

pub(super) fn query_param(uri: &Uri, name: &str) -> Option<String> {
    let query = uri.query()?;
    let mut found = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == name {
            found = Some(decode_query_value(v));
        }
    }
    found
}

fn decode_query_value(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while let Some(&b) = bytes.get(i) {
        match b {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(&hi), Some(&lo)) = (bytes.get(i + 1), bytes.get(i + 2))
                    && let (Some(h), Some(l)) = (hex_val(hi), hex_val(lo))
                {
                    out.push((h << 4) | l);
                    i += 3;
                    continue;
                }
                out.push(b);
                i += 1;
            }
            _ => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
