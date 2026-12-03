use utoipa::OpenApi;

use crate::middleware::{ErrorBody, ErrorEnvelope};
use crate::ready::{HealthBody, ReadyBody, ReadyChecks};

#[derive(OpenApi)]
#[openapi(
    info(title = "Achilles API", version = env!("CARGO_PKG_VERSION")),
    paths(crate::ready::health, crate::ready::ready),
    components(schemas(
        HealthBody,
        ReadyBody,
        ReadyChecks,
        ErrorEnvelope,
        ErrorBody,
        achilles_core::error::FieldError,
    ))
)]
struct ApiDoc;

/// Serializes the OpenAPI document as pretty JSON followed by a single newline.
pub fn spec_json() -> Result<String, serde_json::Error> {
    let mut json = serde_json::to_string_pretty(&ApiDoc::openapi())?;
    json.push('\n');
    Ok(json)
}
