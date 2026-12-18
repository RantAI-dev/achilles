//! The Docs grammar (W4-3): what may sit in each place an item resolves
//! to. The wire decoder and the place resolution in achilles-crdt are generic; this module
//! is the Docs vocabulary on top of them. A format is checked by the codec's own rule, on a
//! one-run paragraph (or code block) holding just that mark, once per distinct mark value.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

use achilles_crdt::{
    ExactPlace, HandlerViolation, LivenessCache, NominalPlace, PlaceIndex, Resolution,
    ResolvedBlock, Wid, WireBlock, WireContent, WireItem, WireTypeRef, WireUpdate,
};
use achilles_doc_codec::{
    YAny, YNode, YRun, allowed_map_cached, schema, validate_y_element_with_allowed,
};
use yrs::branch::BranchID;
use yrs::types::TypeRef;
use yrs::{Doc, Transact};

use crate::ROOT;

/// The kind of branch a parent id names, as the grammar needs it.
#[derive(Debug, Clone, PartialEq)]
enum ParentKind {
    XmlElement(Arc<str>),
    XmlText,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Slot {
    Root,
    ElementChild { parent: Arc<str> },
    Text,
    CodeBlockText,
    Attribute { element: Arc<str>, key: Arc<str> },
    Gone { parent: GoneParent },
}

/// What a collected item nominally sits under, as far as the grammar can still tell.
#[derive(Debug, Clone, PartialEq, Eq)]
enum GoneParent {
    /// No single nominal parent (its neighbour claims disagree, so the place is only
    /// `Collected`), or one no longer known to the index or the update. Accepting an
    /// XmlText here is safe: yrs integrates an unknown parent as GC, and an item under a
    /// deleted parent is deleted at commit; conversion reads neither.
    Unknown,
    Element(Arc<str>),
    /// An XmlText or another non-element type: it never holds an XmlText child. Only the
    /// XmlText half is reachable: every other type is refused before it can be a parent.
    NotElement,
}

/// Whether the wire is a live update checked against the committed index, or the loaded
/// document's own encoded state checked while its index is being built. The mode decides
/// what "known" means for a multi-value attribute (see `multi_value_deleted`); it is
/// passed explicitly because the index alone cannot tell the two apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CheckMode {
    Live,
    Build,
}

#[cfg(any(test, feature = "test-support"))]
thread_local! {
    static CODEC_RUNS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Format verdicts this thread has run through the codec, for the cost tests: the
/// verdict cache must run it once per distinct parsed value, never once per spelling.
#[cfg(any(test, feature = "test-support"))]
pub fn codec_runs() -> usize {
    CODEC_RUNS.with(std::cell::Cell::get)
}

/// Zeroes this thread's codec run count. Test support only.
#[cfg(any(test, feature = "test-support"))]
pub fn reset_codec_runs() {
    CODEC_RUNS.with(|count| count.set(0));
}

fn count_codec_run() {
    #[cfg(any(test, feature = "test-support"))]
    CODEC_RUNS.with(|count| count.set(count.get() + 1));
}

/// The per-check caches: parent kinds and format verdicts.
struct Grammar<'a> {
    txn: yrs::Transaction<'a>,
    doc: &'a Doc,
    index: &'a PlaceIndex,
    wire: &'a WireUpdate,
    resolution: &'a Resolution,
    mode: CheckMode,
    parents: HashMap<Wid, Option<ParentKind>>,
    formats: HashMap<(String, String, bool), bool>,
    allowed: &'static HashMap<String, BTreeSet<String>>,
}

/// Checks every block of `wire` against the slot its resolved place gives it.
pub(crate) fn check_wire(
    doc: &Doc,
    index: &PlaceIndex,
    wire: &WireUpdate,
    resolution: &Resolution,
    mode: CheckMode,
) -> Result<(), HandlerViolation> {
    let schema = schema().map_err(|_| HandlerViolation::Structural)?;
    let mut grammar = Grammar {
        txn: doc.transact(),
        doc,
        index,
        wire,
        resolution,
        mode,
        parents: HashMap::new(),
        formats: HashMap::new(),
        // The codec's cached map: one per process, not one per check.
        allowed: allowed_map_cached(schema),
    };
    let mut cache = LivenessCache::new();
    for (block, resolved) in wire.iter_blocks().zip(resolution.blocks()) {
        if block.is_gc() {
            continue;
        }
        let item = block.item().ok_or(HandlerViolation::Structural)?;
        let slot = grammar.slot(&mut cache, item, resolved)?;
        grammar.check_content(schema, block, item, slot)?;
    }
    Ok(())
}

impl Grammar<'_> {
    fn slot(
        &mut self,
        cache: &mut LivenessCache,
        item: &WireItem,
        resolved: &achilles_crdt::ResolvedBlock,
    ) -> Result<Slot, HandlerViolation> {
        match &resolved.exact {
            ExactPlace::Root { name, key } => {
                // A key on the root place, written or inherited from a left neighbour
                // yrs seats under it, is not the Docs root slot.
                if key.is_some() || item.parent_sub.is_some() || &**name != ROOT {
                    return Err(HandlerViolation::Structural);
                }
                Ok(Slot::Root)
            }
            ExactPlace::Collected => Ok(Slot::Gone {
                parent: self.gone_parent(resolved),
            }),
            ExactPlace::Child { parent, key, .. } => {
                let parent = *parent;
                let kind = self.parent_kind(parent);
                if let Some(key_name) = key {
                    return match kind {
                        Some(ParentKind::XmlElement(name)) => Ok(Slot::Attribute {
                            element: name,
                            key: key_name.clone(),
                        }),
                        _ => Err(HandlerViolation::Structural),
                    };
                }
                match kind {
                    Some(ParentKind::XmlElement(name)) => Ok(Slot::ElementChild { parent: name }),
                    Some(ParentKind::XmlText) => {
                        let parent_place = self
                            .resolution
                            .exact_place_of_id(self.wire, self.index, self.doc, cache, parent)?;
                        let in_code_block = match &parent_place {
                            ExactPlace::Child { parent: grand, .. } => {
                                matches!(
                                    self.parent_kind(*grand),
                                    Some(ParentKind::XmlElement(ref name)) if &**name == "codeBlock"
                                )
                            }
                            _ => false,
                        };
                        Ok(if in_code_block {
                            Slot::CodeBlockText
                        } else {
                            Slot::Text
                        })
                    }
                    _ => Err(HandlerViolation::Structural),
                }
            }
        }
    }

    /// What a collected item nominally sits under: the XmlText rules must hold there
    /// too, because collected ground is never converted, so nothing downstream would
    /// refuse an XmlText under a leaf element, an XmlText or another type.
    fn gone_parent(&mut self, resolved: &ResolvedBlock) -> GoneParent {
        let NominalPlace::Child { parent, .. } = &resolved.nominal else {
            return GoneParent::Unknown;
        };
        match self.parent_kind(*parent) {
            Some(ParentKind::XmlElement(name)) => GoneParent::Element(name),
            Some(ParentKind::XmlText | ParentKind::Other) => GoneParent::NotElement,
            None => GoneParent::Unknown,
        }
    }

    /// Whether the schema lets `element` hold inline text directly.
    fn holds_text(&self, element: &str) -> bool {
        self.allowed
            .get(element)
            .is_some_and(|set| set.contains("text"))
    }

    fn parent_kind(&mut self, parent: Wid) -> Option<ParentKind> {
        if let Some(kind) = self.parents.get(&parent) {
            return kind.clone();
        }
        let kind = self.parent_kind_uncached(parent);
        self.parents.insert(parent, kind.clone());
        kind
    }

    fn parent_kind_uncached(&self, parent: Wid) -> Option<ParentKind> {
        if let Some(branch) = BranchID::get_nested(&self.txn, &parent.to_yrs_id()) {
            return Some(match branch.type_ref() {
                TypeRef::XmlElement(name) => ParentKind::XmlElement(name.clone()),
                TypeRef::XmlText => ParentKind::XmlText,
                _ => ParentKind::Other,
            });
        }
        let block = self.wire.block_at(parent)?;
        match &block.item()?.content {
            WireContent::Type(WireTypeRef::XmlElement(name)) => {
                Some(ParentKind::XmlElement(Arc::from(name.as_str())))
            }
            WireContent::Type(WireTypeRef::XmlText) => Some(ParentKind::XmlText),
            WireContent::Type(WireTypeRef::Other(_)) => Some(ParentKind::Other),
            _ => None,
        }
    }

    fn check_content(
        &mut self,
        schema: &achilles_doc_codec::Schema,
        block: &WireBlock,
        item: &WireItem,
        slot: Slot,
    ) -> Result<(), HandlerViolation> {
        match slot {
            Slot::Root => match &item.content {
                WireContent::Type(WireTypeRef::XmlElement(name))
                    if element_name_ok(schema, name) =>
                {
                    Ok(())
                }
                WireContent::Deleted => Ok(()),
                _ => Err(HandlerViolation::Structural),
            },
            Slot::ElementChild { parent } => match &item.content {
                WireContent::Type(WireTypeRef::XmlElement(name))
                    if element_name_ok(schema, name) =>
                {
                    Ok(())
                }
                // Empty or not, an XmlText sits only where the schema holds inline
                // text: under a leaf it would vanish in conversion and never validate.
                WireContent::Type(WireTypeRef::XmlText) if self.holds_text(&parent) => Ok(()),
                WireContent::Deleted => Ok(()),
                _ => Err(HandlerViolation::Structural),
            },
            Slot::Text => match &item.content {
                WireContent::Text(_) | WireContent::Deleted => Ok(()),
                WireContent::Format { key, value_json } => {
                    self.check_format(schema, key, value_json, false)
                }
                // An inline leaf embedded in the text, as editors write hardBreak and
                // mention: the codec reads these as inline nodes, so the grammar does.
                WireContent::Type(WireTypeRef::XmlElement(name))
                    if element_name_ok(schema, name)
                        && schema
                            .nodes
                            .get(name)
                            .is_some_and(|spec| spec.is_inline && spec.is_leaf) =>
                {
                    Ok(())
                }
                _ => Err(HandlerViolation::Structural),
            },
            Slot::CodeBlockText => match &item.content {
                WireContent::Text(_) | WireContent::Deleted => Ok(()),
                WireContent::Format { key, value_json } => {
                    self.check_format(schema, key, value_json, true)
                }
                _ => Err(HandlerViolation::Structural),
            },
            Slot::Attribute { element, key } => {
                // y-prosemirror writes only node.attrs as keys (marks travel as
                // formats), so a key the schema does not define for this element is
                // refused here, before its content is considered.
                let known = schema
                    .nodes
                    .get(element.as_ref())
                    .is_some_and(|spec| spec.attrs.contains_key(key.as_ref()));
                if !known {
                    return Err(HandlerViolation::Structural);
                }
                match &item.content {
                    WireContent::Deleted => Ok(()),
                    WireContent::Any(summary) => {
                        if summary.has_buffer || summary.has_bigint {
                            return Err(HandlerViolation::Structural);
                        }
                        if summary.count > 1 && !self.multi_value_deleted(block) {
                            return Err(HandlerViolation::Structural);
                        }
                        Ok(())
                    }
                    _ => Err(HandlerViolation::Structural),
                }
            }
            Slot::Gone { parent } => match &item.content {
                WireContent::Type(WireTypeRef::XmlElement(name))
                    if element_name_ok(schema, name) =>
                {
                    Ok(())
                }
                WireContent::Type(WireTypeRef::XmlText)
                    if match &parent {
                        GoneParent::Unknown => true,
                        GoneParent::Element(name) => self.holds_text(name),
                        GoneParent::NotElement => false,
                    } =>
                {
                    Ok(())
                }
                WireContent::Text(_) | WireContent::Deleted => Ok(()),
                WireContent::Format { key, value_json } => {
                    self.check_format(schema, key, value_json, false)
                }
                WireContent::Any(summary) => {
                    if summary.has_buffer || summary.has_bigint {
                        Err(HandlerViolation::Structural)
                    } else {
                        Ok(())
                    }
                }
                _ => Err(HandlerViolation::Structural),
            },
        }
    }

    /// A multi-value attribute `Any` is only sound when every newly integrated value is
    /// already deleted: a live one would leave a dangling branch pointer when its element
    /// is later split and deleted. Decided by ranges alone, never by scanning the
    /// document's delete set: on a live check a wholly known block integrates nothing and
    /// passes, otherwise its new part `[max(clock, known), end)` must lie in this update's
    /// delete set; in a build nothing counts as known, so the whole block must lie in the
    /// encoded state's own delete set.
    fn multi_value_deleted(&self, block: &WireBlock) -> bool {
        let start = match self.mode {
            CheckMode::Build => block.id.clock,
            CheckMode::Live => {
                let known = self.index.known_clock(block.id.client);
                if block.end_clock() <= known {
                    return true;
                }
                block.id.clock.max(known)
            }
        };
        self.wire
            .range_wholly_deleted(block.id.client, start, block.end_clock())
    }

    fn check_format(
        &mut self,
        schema: &achilles_doc_codec::Schema,
        key: &str,
        value_json: &str,
        code_block: bool,
    ) -> Result<(), HandlerViolation> {
        // The cache runs on the parsed value, in canonical form: whitespace and key
        // order spellings of one value share a verdict, so the codec runs at most once
        // per distinct value in the update, never once per spelling.
        let parsed: serde_json::Value =
            serde_json::from_str(value_json).map_err(|_| HandlerViolation::Structural)?;
        let cache_key = (key.to_owned(), canonical_json(&parsed), code_block);
        if let Some(verdict) = self.formats.get(&cache_key) {
            return if *verdict {
                Ok(())
            } else {
                Err(HandlerViolation::Structural)
            };
        }
        let value = json_to_yany(&parsed);
        let verdict = if matches!(value, YAny::Null) {
            // A null ends a mark and never becomes one in the converted document, so it
            // passes for a known mark key in a code block too: clearing a mark is written
            // as a null format by editors, and the codec skips nulls outright.
            schema.marks.contains_key(key)
        } else {
            let parent = if code_block { "codeBlock" } else { "paragraph" };
            let node = YNode::Element {
                name: parent.to_owned(),
                attrs: BTreeMap::new(),
                children: vec![YNode::Text {
                    runs: vec![YRun {
                        text: "x".to_owned(),
                        format: BTreeMap::from([(key.to_owned(), value)]),
                    }],
                }],
            };
            count_codec_run();
            validate_y_element_with_allowed(&node, Some("doc"), 1, self.allowed).is_ok()
        };
        self.formats.insert(cache_key, verdict);
        if verdict {
            Ok(())
        } else {
            Err(HandlerViolation::Structural)
        }
    }
}

fn element_name_ok(schema: &achilles_doc_codec::Schema, name: &str) -> bool {
    // "text" and "doc" are schema node names for ProseMirror text and the root, never
    // element names: the codec refuses both as elements, so the grammar does too.
    name != "text" && name != "doc" && schema.nodes.contains_key(name)
}

/// The parsed format value in one canonical spelling: object keys sorted at every
/// depth, so two spellings of the same value map to one cache key.
fn canonical_json(value: &serde_json::Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &serde_json::Value, out: &mut String) {
    match value {
        serde_json::Value::Null => out.push_str("null"),
        serde_json::Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        serde_json::Value::Number(number) => out.push_str(&number.to_string()),
        serde_json::Value::String(text) => push_json_string(text, out),
        serde_json::Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        serde_json::Value::Object(entries) => {
            let mut keys: Vec<&String> = entries.keys().collect();
            keys.sort();
            out.push('{');
            for (index, key) in keys.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                push_json_string(key, out);
                out.push(':');
                write_canonical(&entries[*key], out);
            }
            out.push('}');
        }
    }
}

fn push_json_string(text: &str, out: &mut String) {
    if let Ok(encoded) = serde_json::to_string(text) {
        out.push_str(&encoded);
    }
}

fn json_to_yany(value: &serde_json::Value) -> YAny {
    match value {
        serde_json::Value::Null => YAny::Null,
        serde_json::Value::Bool(flag) => YAny::Bool(*flag),
        serde_json::Value::Number(number) => match number.as_i64() {
            Some(int) => YAny::BigInt(int),
            None => YAny::Number(number.as_f64().unwrap_or(0.0)),
        },
        serde_json::Value::String(text) => YAny::String(text.clone()),
        serde_json::Value::Array(items) => YAny::Array(items.iter().map(json_to_yany).collect()),
        serde_json::Value::Object(entries) => YAny::Map(
            entries
                .iter()
                .map(|(key, item)| (key.clone(), json_to_yany(item)))
                .collect(),
        ),
    }
}
