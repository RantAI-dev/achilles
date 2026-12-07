//! Calendar settings, holidays and meeting rooms under `/v1/calendar/*`.
//!
//! HTTP wiring only: every rule lives in `achilles-calendar`, and handlers map `ContactsError`
//! through `ApiError::from`.

mod holidays;
mod rooms;
mod settings;

use axum::Router;
use serde::{Deserialize, Deserializer};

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
