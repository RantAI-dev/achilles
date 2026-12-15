//! Pure Rust document schema, validation, sanitization, Markdown codec, and extractors.
//!
//! Designed to compile cleanly for both native targets and `wasm32-unknown-unknown` with zero
//! `unsafe`, zero C dependencies, zero threads, zero filesystem I/O, and zero `yrs` dependency.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Maximum paste and import size in UTF-8 bytes (512 KiB).
pub const MAX_IMPORT_BYTES: usize = 512 * 1024;

/// Raw JSON text of the v1 document schema manifest owned by this crate.
pub const SCHEMA_JSON: &str = include_str!("../doc-schema.v1.json");

/// Parsed document schema manifest with compiled content-expression matchers.
#[derive(Debug, Clone)]
pub struct Schema {
    pub version: u32,
    pub root_fragment: String,
    pub top_node: String,
    pub mark_order: Vec<String>,
    pub limits: Limits,
    pub urls: UrlPolicy,
    pub blob_ref: BlobRefPolicy,
    pub yjs: YjsPolicy,
    pub nodes: BTreeMap<String, NodeSpec>,
    pub marks: BTreeMap<String, MarkSpec>,
}

/// Document size, depth, and table limits exported in `doc-schema.v1.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub max_import_bytes: usize,
    pub max_depth: usize,
    pub max_nodes: usize,
    pub max_nodes_local: usize,
    pub max_top_level_block_nodes: usize,
    pub max_top_level_block_nodes_local: usize,
    pub max_textblock_bytes: usize,
    pub max_textblock_bytes_local: usize,
    pub max_table_rows: usize,
    pub max_table_rows_local: usize,
    pub max_table_cols: usize,
    pub max_table_cols_local: usize,
}

/// URL allowlist rules from `doc-schema.v1.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UrlPolicy {
    pub schemes: Vec<String>,
    pub allow_relative_slash: bool,
    pub disallow_protocol_relative: bool,
    pub disallow_backslash_after_slash: bool,
    pub allow_fragment: bool,
    pub max_bytes: usize,
}

/// Internal blob reference policy from `doc-schema.v1.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobRefPolicy {
    pub prefix: String,
    pub uuid_format: String,
}

/// Yjs / `@tiptap/y-tiptap` wire rules from `doc-schema.v1.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YjsPolicy {
    pub library: String,
    pub root_fragment: String,
    pub element_name: String,
    pub attrs_as_element_attributes: bool,
    pub null_attrs_omitted: bool,
    pub text_runs_are: String,
    pub marks_as_format_attributes: bool,
    pub mark_value_is_attrs_object: bool,
    pub allow_hashed_mark_keys: bool,
    pub forbidden_format_keys: Vec<String>,
    pub embeds_in_text: String,
    pub inline_atoms_are: String,
    pub accept_integral_f64_for_int: bool,
}

/// Attribute value type in `doc-schema.v1.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AttrType {
    Int,
    String,
    Bool,
    IntArray,
}

/// Specification for one node or mark attribute.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttrSpec {
    pub origin: String,
    pub default: Value,
    #[serde(rename = "type")]
    pub attr_type: AttrType,
    pub nullable: bool,
    #[serde(default, rename = "enum")]
    pub allowed_values: Option<Vec<Value>>,
    #[serde(default)]
    pub min: Option<i64>,
    #[serde(default)]
    pub max: Option<i64>,
    #[serde(default)]
    pub max_len: Option<usize>,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub allow_zero: bool,
    #[serde(default)]
    pub local_max_float: Option<f64>,
    #[serde(default)]
    pub length_equals_attr: Option<String>,
    #[serde(default)]
    pub server_force: Option<String>,
}

/// Specification for one ProseMirror node type.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeSpec {
    pub content: Option<String>,
    pub group: Option<String>,
    pub is_inline: bool,
    pub is_leaf: bool,
    pub marks: Option<String>,
    pub attrs: BTreeMap<String, AttrSpec>,
}

/// Specification for one ProseMirror mark type.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkSpec {
    pub excludes: Option<String>,
    pub inclusive: bool,
    pub attrs: BTreeMap<String, AttrSpec>,
}

/// Validation strictness level.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Strictness {
    /// Incremental CRDT update validation (tolerates concurrent merge artifacts and 2x slack).
    Local,
    /// Full ProseMirror validation (strict content expressions, limits, and cross-attr rules).
    Full,
}

/// ProseMirror JSON node (`editor.getJSON()` / `insertContent` shape).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PmNode {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attrs: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub content: Vec<PmNode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub marks: Vec<PmMark>,
}

impl Drop for PmNode {
    fn drop(&mut self) {
        let mut stack = std::mem::take(&mut self.content);
        while let Some(mut node) = stack.pop() {
            stack.append(&mut node.content);
        }
    }
}

/// ProseMirror JSON mark attached to a `text` node.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PmMark {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attrs: BTreeMap<String, Value>,
}

/// Neutral `yrs`-free representation of a Yjs XML node produced by `@tiptap/y-tiptap`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum YNode {
    Element {
        name: String,
        #[serde(default)]
        attrs: BTreeMap<String, YAny>,
        #[serde(default)]
        children: Vec<YNode>,
    },
    Text {
        #[serde(default)]
        runs: Vec<YRun>,
    },
    Embed,
}

impl Drop for YNode {
    fn drop(&mut self) {
        let mut stack = match self {
            YNode::Element { children, .. } => std::mem::take(children),
            YNode::Text { .. } | YNode::Embed => Vec::new(),
        };
        while let Some(mut node) = stack.pop() {
            if let YNode::Element { children, .. } = &mut node {
                stack.append(children);
            }
        }
    }
}

/// One formatted text delta run inside a `Y.XmlText`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YRun {
    pub text: String,
    #[serde(default)]
    pub format: BTreeMap<String, YAny>,
}

/// Neutral `yrs`-free dynamic value carried by Yjs element attributes and format maps.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum YAny {
    Null,
    Bool(bool),
    BigInt(i64),
    Number(f64),
    String(String),
    Array(Vec<YAny>),
    Map(BTreeMap<String, YAny>),
}

/// Document-level counters returned by `validate_y_fragment` and `y_stats`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YStats {
    pub nodes: usize,
    pub top_level_blocks: usize,
}

/// Counts of repairs performed by `y_to_pm`, `sanitize_pm`, and `sanitize_fragment`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Repairs {
    pub dropped_nodes: usize,
    pub dropped_marks: usize,
    pub repaired_attrs: usize,
    pub truncated_text: usize,
    pub truncated_nodes: usize,
    pub truncated_table_rows: usize,
    pub truncated_table_cols: usize,
    pub inserted_empty_paragraphs: usize,
}

/// How `pm_to_markdown_with_options` renders internal blob images.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ImageExportMode {
    /// Emit `![alt](/v1/blobs/<uuid>)` for lossless Achilles round-trip.
    #[default]
    BlobPath,
    /// Emit plain `alt` text for external Markdown consumers without Achilles blob access.
    AltText,
}

/// Options for Markdown export.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MarkdownExportOptions {
    pub image_mode: ImageExportMode,
}

/// One checklist item extracted from a `taskItem` node in preorder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistItem {
    pub id: Option<String>,
    pub checked: bool,
    pub text: String,
    pub depth: usize,
    pub duplicate_id: bool,
}

/// Maximum number of violations collected in a single validation pass.
pub const MAX_VIOLATIONS: usize = 32;

/// One schema or limit violation at a deterministic child-index path from root.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Violation {
    pub path: Vec<usize>,
    pub kind: ViolationKind,
}

/// Machine-readable classification of a validation failure (never embeds document content).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ViolationKind {
    UnknownNode,
    UnknownMark,
    UnknownAttr { attr: String },
    BadAttr { attr: String },
    MissingAttr { attr: String },
    ChildNotAllowed { parent: String },
    ContentMismatch { parent: String },
    MarkNotAllowed,
    MarkExcluded,
    TooDeep,
    TooManyNodes,
    TextTooLong,
    UrlNotAllowed,
    BadBlobRef,
    EmbedInText,
    ForbiddenFormatKey,
    TableTooLarge,
}

/// Non-empty list of violations capped at `MAX_VIOLATIONS`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Violations(pub Vec<Violation>);

impl fmt::Display for Violations {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "document failed validation ({} violation(s))",
            self.0.len()
        )
    }
}

/// Errors returned by codec entry points. Never embeds document content or attribute values.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CodecError {
    #[error("document payload exceeds limit of {limit} bytes (got {actual} bytes)")]
    TooLarge { limit: usize, actual: usize },
    #[error("document JSON is malformed")]
    Json,
    #[error("{0}")]
    Schema(Violations),
    #[error("document schema manifest is invalid")]
    Manifest,
}

impl CodecError {
    /// Maps a codec error to an existing row of `.agents/error-codes.tsv`.
    pub fn api_error_code(&self) -> &'static str {
        match self {
            Self::TooLarge { .. } => "payload_too_large",
            Self::Json | Self::Schema(_) => "invalid_request",
            Self::Manifest => "internal",
        }
    }
}

/// Loads and caches the v1 schema manifest with compiled content-expression matchers.
pub fn schema() -> Result<&'static Schema, CodecError> {
    Err(CodecError::Manifest)
}

/// Parses a schema manifest JSON string and compiles all content expressions.
pub fn parse_schema_manifest(_json: &str) -> Result<Schema, CodecError> {
    Err(CodecError::Manifest)
}

/// Parses a ProseMirror JSON payload up to `MAX_IMPORT_BYTES` (512 KiB).
pub fn parse_pm_json(bytes: &[u8]) -> Result<PmNode, CodecError> {
    parse_pm_json_with_limit(bytes, MAX_IMPORT_BYTES)
}

/// Parses a ProseMirror JSON payload up to `max_bytes`.
pub fn parse_pm_json_with_limit(_bytes: &[u8], _max_bytes: usize) -> Result<PmNode, CodecError> {
    Err(CodecError::Manifest)
}

/// Fills schema defaults, forces `link.rel`, merges adjacent equal-mark text nodes, and sorts marks.
pub fn normalize_doc(_doc: &mut PmNode) {}

/// Full validation of a ProseMirror document against `doc-schema.v1.json`.
pub fn validate_doc(_doc: &PmNode) -> Result<(), Violations> {
    Err(Violations(vec![Violation {
        path: vec![],
        kind: ViolationKind::UnknownNode,
    }]))
}

/// Validates a fragment of ProseMirror nodes for insertion under `parent` at `depth`.
pub fn validate_fragment(
    _parent: &str,
    _depth: usize,
    _nodes: &[PmNode],
) -> Result<(), Violations> {
    Err(Violations(vec![Violation {
        path: vec![],
        kind: ViolationKind::UnknownNode,
    }]))
}

/// Sanitizes and normalizes an untrusted ProseMirror document so it passes `validate_doc`.
pub fn sanitize_pm(_doc: &mut PmNode) -> Repairs {
    Repairs::default()
}

/// Sanitizes an untrusted ProseMirror fragment for insertion under `parent` at `depth`.
pub fn sanitize_fragment(_parent: &str, _depth: usize, _nodes: &mut Vec<PmNode>) -> Repairs {
    Repairs::default()
}

/// Validates a link URL against the WHATWG-aligned allowlist in `doc-schema.v1.json`.
pub fn validate_url(_raw: &str) -> Result<(), ViolationKind> {
    Err(ViolationKind::UrlNotAllowed)
}

/// Parses an internal blob reference `/v1/blobs/<lowercase-uuid>` and returns the UUID slice.
pub fn parse_blob_ref(_src: &str) -> Option<&str> {
    None
}

/// Incremental `Local` validation of one Yjs node subtree at `depth` under optional `parent`.
pub fn validate_y_element(
    _el: &YNode,
    _parent: Option<&str>,
    _depth: usize,
) -> Result<(), Violations> {
    Err(Violations(vec![Violation {
        path: vec![],
        kind: ViolationKind::UnknownNode,
    }]))
}

/// Document-level `Local` validation of root fragment children, returning `YStats`.
pub fn validate_y_fragment(_root_children: &[YNode]) -> Result<YStats, Violations> {
    Err(Violations(vec![Violation {
        path: vec![],
        kind: ViolationKind::UnknownNode,
    }]))
}

/// Computes node and top-level block counters for a Yjs root fragment.
pub fn y_stats(_root_children: &[YNode]) -> YStats {
    YStats::default()
}

/// Read-only projection from neutral Yjs root fragment children to a validated, normalized `PmNode`.
pub fn y_to_pm(_root_children: &[YNode]) -> Result<(PmNode, Repairs), CodecError> {
    Err(CodecError::Manifest)
}

/// Parses Markdown (up to 512 KiB) into a validated, normalized ProseMirror document.
pub fn markdown_to_pm(_md: &str) -> Result<PmNode, CodecError> {
    Err(CodecError::Manifest)
}

/// Exports a validated ProseMirror document to canonical CommonMark + GFM.
pub fn pm_to_markdown(doc: &PmNode) -> Result<String, CodecError> {
    pm_to_markdown_with_options(doc, MarkdownExportOptions::default())
}

/// Exports a validated ProseMirror document to canonical CommonMark + GFM with options.
pub fn pm_to_markdown_with_options(
    _doc: &PmNode,
    _opts: MarkdownExportOptions,
) -> Result<String, CodecError> {
    Err(CodecError::Manifest)
}

/// Extracts searchable plain text truncated to at most `max_bytes` UTF-8 bytes on a char boundary.
pub fn plain_text(_doc: &PmNode, _max_bytes: usize) -> String {
    String::new()
}

/// Extracts every `taskItem` in preorder with text, nesting depth, and duplicate-id flags.
pub fn checklist(_doc: &PmNode) -> Vec<ChecklistItem> {
    Vec::new()
}

/// Extracts the deduplicated set of lowercase blob UUIDs referenced by `image` nodes.
pub fn blob_refs(_doc: &PmNode) -> BTreeSet<String> {
    BTreeSet::new()
}

/// Extracts the deduplicated set of lowercase blob UUIDs referenced by `image` elements in Y nodes.
pub fn blob_refs_y(_nodes: &[YNode]) -> BTreeSet<String> {
    BTreeSet::new()
}

/// Extracts the deduplicated set of lowercase user UUIDs referenced by `mention` nodes.
pub fn mentions(_doc: &PmNode) -> BTreeSet<String> {
    BTreeSet::new()
}
