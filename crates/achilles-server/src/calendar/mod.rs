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
use axum::body::Body;
use axum::http::Uri;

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

/// The raw, still percent-encoded first path segment after `prefix` in `uri`. Axum's
/// `Path<String>` would reject a non-UTF-8 id before the handler ran, so ids are read here
/// instead and go through `parse_path_uuid` after the role checks.
pub(super) fn raw_segment<'a>(uri: &'a Uri, prefix: &str) -> &'a str {
    uri.path()
        .strip_prefix(prefix)
        .unwrap_or("")
        .split('/')
        .next()
        .unwrap_or("")
}

/// Reads the request body under the area's 16 KiB limit. Handlers take the raw `Body` so role
/// checks run before the body is read; over-limit non-guests still get `413`.
pub(super) async fn read_body(body: Body) -> Result<axum::body::Bytes, ApiError> {
    axum::body::to_bytes(body, MAX_BODY_BYTES)
        .await
        .map_err(|_| ApiError::new(ErrorCode::PayloadTooLarge))
}
