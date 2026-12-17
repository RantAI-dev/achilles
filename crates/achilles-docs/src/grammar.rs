//! The Docs grammar (W4-3): what may sit in each place an item resolves
//! to. The wire decoder and the place resolution in achilles-crdt are generic; this module
//! is the Docs vocabulary on top of them. A format is checked by the codec's own rule, on a
//! one-run paragraph (or code block) holding just that mark, once per distinct mark value.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use achilles_crdt::{
    ExactPlace, HandlerViolation, LivenessCache, PlaceIndex, Resolution, Wid, WireBlock,
    WireContent, WireItem, WireTypeRef, WireUpdate,
};
use achilles_doc_codec::{YAny, YNode, YRun, schema, validate_y_element};
use yrs::branch::BranchID;
use yrs::types::TypeRef;
use yrs::{Doc, IdSet, ReadTxn, Transact};

use crate::ROOT;

/// The kind of branch a parent id names, as the grammar needs it.
#[derive(Debug, Clone, PartialEq)]
enum ParentKind {
    XmlElement(Arc<str>),
    XmlText,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Slot {
    Root,
    ElementChild,
    Text,
    CodeBlockText,
    Attribute,
    Gone,
}

/// The per-check caches: parent kinds, format verdicts, and the document delete set, which
/// is only read when a multi-value attribute actually needs it.
struct Grammar<'a> {
    txn: yrs::Transaction<'a>,
    doc: &'a Doc,
    index: &'a PlaceIndex,
    wire: &'a WireUpdate,
    resolution: &'a Resolution,
    parents: HashMap<Wid, Option<ParentKind>>,
    formats: HashMap<(String, String, bool), bool>,
    doc_deletes: Option<IdSet>,
}

/// Checks every block of `wire` against the slot its resolved place gives it.
pub(crate) fn check_wire(
    doc: &Doc,
    index: &PlaceIndex,
    wire: &WireUpdate,
    resolution: &Resolution,
) -> Result<(), HandlerViolation> {
    let schema = schema().map_err(|_| HandlerViolation::Structural)?;
    let mut grammar = Grammar {
        txn: doc.transact(),
        doc,
        index,
        wire,
        resolution,
        parents: HashMap::new(),
        formats: HashMap::new(),
        doc_deletes: None,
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
            ExactPlace::Root(name) => {
                if item.parent_sub.is_some() || &**name != ROOT {
                    return Err(HandlerViolation::Structural);
                }
                Ok(Slot::Root)
            }
            ExactPlace::Collected => Ok(Slot::Gone),
            ExactPlace::Child { parent, keyed } => {
                let parent = *parent;
                let keyed = *keyed;
                let kind = self.parent_kind(parent);
                if keyed {
                    return match kind {
                        Some(ParentKind::XmlElement(_)) => Ok(Slot::Attribute),
                        _ => Err(HandlerViolation::Structural),
                    };
                }
                match kind {
                    Some(ParentKind::XmlElement(_)) => Ok(Slot::ElementChild),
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
            Slot::ElementChild => match &item.content {
                WireContent::Type(WireTypeRef::XmlElement(name))
                    if element_name_ok(schema, name) =>
                {
                    Ok(())
                }
                WireContent::Type(WireTypeRef::XmlText) => Ok(()),
                WireContent::Deleted => Ok(()),
                _ => Err(HandlerViolation::Structural),
            },
            Slot::Text | Slot::CodeBlockText => match &item.content {
                WireContent::Text(_) | WireContent::Deleted => Ok(()),
                WireContent::Format { key, value_json } => {
                    self.check_format(schema, key, value_json, slot == Slot::CodeBlockText)
                }
                _ => Err(HandlerViolation::Structural),
            },
            Slot::Attribute => match &item.content {
                WireContent::Deleted => Ok(()),
                WireContent::Any(summary) => {
                    if summary.has_buffer {
                        return Err(HandlerViolation::Structural);
                    }
                    if summary.count > 1 && !self.multi_value_deleted(block) {
                        return Err(HandlerViolation::Structural);
                    }
                    Ok(())
                }
                _ => Err(HandlerViolation::Structural),
            },
            Slot::Gone => match &item.content {
                WireContent::Type(WireTypeRef::XmlElement(name))
                    if element_name_ok(schema, name) =>
                {
                    Ok(())
                }
                WireContent::Type(WireTypeRef::XmlText) => Ok(()),
                WireContent::Text(_) | WireContent::Deleted => Ok(()),
                WireContent::Format { key, value_json } => {
                    self.check_format(schema, key, value_json, false)
                }
                WireContent::Any(summary) => {
                    if summary.has_buffer {
                        Err(HandlerViolation::Structural)
                    } else {
                        Ok(())
                    }
                }
                _ => Err(HandlerViolation::Structural),
            },
        }
    }

    /// A multi-value attribute `Any` is only sound when every value is already deleted:
    /// wholly inside this update's delete set, or known and deleted in the document. A live
    /// one would leave a dangling branch pointer when its element is later split and
    /// deleted. In a build the index already covers every clock, so the document delete
    /// set alone decides the second clause there.
    fn multi_value_deleted(&mut self, block: &WireBlock) -> bool {
        if self
            .wire
            .range_wholly_deleted(block.id.client, block.id.clock, block.end_clock())
        {
            return true;
        }
        if block.id.clock >= self.index.known_clock(block.id.client) {
            return false;
        }
        let deletes = self
            .doc_deletes
            .get_or_insert_with(|| self.txn.snapshot().delete_set);
        (block.id.clock..block.end_clock())
            .all(|clock| deletes.contains(&Wid::new(block.id.client, clock).to_yrs_id()))
    }

    fn check_format(
        &mut self,
        schema: &achilles_doc_codec::Schema,
        key: &str,
        value_json: &str,
        code_block: bool,
    ) -> Result<(), HandlerViolation> {
        let cache_key = (key.to_owned(), value_json.to_owned(), code_block);
        if let Some(verdict) = self.formats.get(&cache_key) {
            return if *verdict {
                Ok(())
            } else {
                Err(HandlerViolation::Structural)
            };
        }
        let value = parse_format_value(value_json).ok_or(HandlerViolation::Structural)?;
        let verdict = if matches!(value, YAny::Null) {
            // A null ends a mark. It passes only for a key the schema knows as a mark;
            // the codec skips nulls outright, so this rule is the grammar's own.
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
            validate_y_element(&node, Some("doc"), 1).is_ok()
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
    // "text" is a schema node name for ProseMirror text, never an element name: the codec
    // refuses it as one, so the grammar does too, in every slot.
    name != "text" && schema.nodes.contains_key(name)
}

/// A format value as the codec reads marks: JSON null, scalar, array or object.
fn parse_format_value(value_json: &str) -> Option<YAny> {
    let value: serde_json::Value = serde_json::from_str(value_json).ok()?;
    Some(json_to_yany(&value))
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
