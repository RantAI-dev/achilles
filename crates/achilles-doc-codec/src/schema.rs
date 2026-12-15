//! Loading and compiling the embedded `doc-schema.v1.json` manifest.

use std::sync::OnceLock;

use serde::Deserialize;

use crate::content_expr::parse_content_expr;
use crate::{
    BlobRefPolicy, CodecError, Limits, MarkSpec, NodeSpec, SCHEMA_JSON, Schema, UrlPolicy,
    YjsPolicy,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawManifest {
    version: u32,
    root_fragment: String,
    top_node: String,
    mark_order: Vec<String>,
    limits: Limits,
    urls: UrlPolicy,
    blob_ref: BlobRefPolicy,
    yjs: YjsPolicy,
    nodes: std::collections::BTreeMap<String, NodeSpec>,
    marks: std::collections::BTreeMap<String, MarkSpec>,
}

/// Parses a schema manifest JSON string and compiles all content expressions.
pub fn parse_schema_manifest(json: &str) -> Result<Schema, CodecError> {
    let raw: RawManifest = serde_json::from_str(json).map_err(|_| CodecError::Manifest)?;
    for spec in raw.nodes.values() {
        if let Some(expr) = &spec.content {
            parse_content_expr(expr).map_err(|()| CodecError::Manifest)?;
        }
    }
    Ok(Schema {
        version: raw.version,
        root_fragment: raw.root_fragment,
        top_node: raw.top_node,
        mark_order: raw.mark_order,
        limits: raw.limits,
        urls: raw.urls,
        blob_ref: raw.blob_ref,
        yjs: raw.yjs,
        nodes: raw.nodes,
        marks: raw.marks,
    })
}

static SCHEMA: OnceLock<Result<Schema, CodecError>> = OnceLock::new();

/// Loads and caches the v1 schema manifest with compiled content expressions.
pub fn schema() -> Result<&'static Schema, CodecError> {
    let cached = SCHEMA.get_or_init(|| parse_schema_manifest(SCHEMA_JSON));
    match cached {
        Ok(s) => Ok(s),
        Err(e) => Err(e.clone()),
    }
}
