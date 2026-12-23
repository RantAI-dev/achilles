//! What may sit in each place an item of an update resolves to, and what structure the update
//! creates. Everything refused here is refused before the apply. The same pass reads a stored
//! document, decoded as one update against an empty index.

use std::collections::{BTreeSet, HashMap, HashSet};

use achilles_crdt::{
    AnyValues, ExactPlace, HandlerViolation, PlaceIndex, Resolution, Wid, WireBlock, WireContent,
    WireTypeRef, WireUpdate, multi_value_deleted,
};
use achilles_doc_codec::parse_blob_ref;
use achilles_slide_codec::Value;
use achilles_slide_codec::ids::{is_id, split_cell_key};
use achilles_slide_codec::keys::{Kind, PageType, Rule, SETTINGS_KEYS, find};
use achilles_slide_codec::props::image_entry;
use achilles_slide_codec::text::{Inline, PARAGRAPH, Paragraph, mark};
use uuid::Uuid;

use crate::schema::{FRAGMENT_TYPE, IMAGES, Keys, MAP_TYPE, Node, PAGES, SETTINGS, Structure};
use crate::wire_value::{Json, Wire};

const REFUSED: HandlerViolation = HandlerViolation::Structural;
/// Parents followed to find what one block sits in: more than the deepest place the schema has.
const MAX_CHAIN: u8 = 16;

fn require(holds: bool) -> Result<(), HandlerViolation> {
    if holds { Ok(()) } else { Err(REFUSED) }
}

/// What one update creates.
#[derive(Debug, Default)]
pub(crate) struct Additions {
    pub(crate) structure: Structure,
    /// The blobs of its new `images` entries.
    pub(crate) blobs: BTreeSet<Uuid>,
}

#[derive(Debug, Clone, Copy)]
enum Place<'a> {
    Setting(&'a str),
    /// A key of `images`.
    Image(&'a str),
    /// A key of `pages`.
    Page(&'a str),
    /// A key of an `elements`, `rows`, `cols` or `cells` Map.
    Entry {
        map: Wid,
        node: Node,
        key: &'a str,
    },
    /// A key of a page, element, row, column or cell.
    Field {
        of: Wid,
        node: Node,
        key: &'a str,
    },
    Attribute(&'a str),
    InBody {
        body: Wid,
    },
    InParagraph {
        paragraph: Wid,
    },
    InText,
}

/// The type or kind a new Map of the update says it is.
#[derive(Debug, Clone, Copy, Default)]
struct Declared<'a> {
    page: Option<Wire<'a>>,
    kind: Option<Wire<'a>>,
    placeholder: bool,
}

struct Walk<'a> {
    index: &'a PlaceIndex,
    stored: &'a Structure,
    wire: &'a WireUpdate,
    resolution: &'a Resolution,
    added: Additions,
    declared: HashMap<Wid, Declared<'a>>,
    /// The keys of new things that have a live value or a nested type.
    given: HashSet<(Wid, &'a str)>,
}

/// Checks every new block of `wire` and its delete set. `index` and `stored` hold what the
/// document has; both are empty when `wire` is the document itself.
pub(crate) fn check_wire(
    index: &PlaceIndex,
    stored: &Structure,
    wire: &WireUpdate,
    resolution: &Resolution,
) -> Result<Additions, HandlerViolation> {
    let mut walk = Walk {
        index,
        stored,
        wire,
        resolution,
        added: Additions::default(),
        declared: HashMap::new(),
        given: HashSet::new(),
    };
    walk.declare();
    for (block, resolved) in wire.iter_blocks().zip(resolution.blocks()) {
        // yrs integrates nothing of a block it already holds.
        if block.end_clock() > index.known_clock(block.id.client) {
            walk.block(block, &resolved.exact)?;
        }
    }
    walk.complete()?;
    walk.deletes()?;
    Ok(walk.added)
}

impl<'a> Walk<'a> {
    /// The type and kind of a new thing stand among its entries in any order, so they are read
    /// before its other keys are checked.
    fn declare(&mut self) {
        for (block, resolved) in self.wire.iter_blocks().zip(self.resolution.blocks()) {
            if block.end_clock() <= self.index.known_clock(block.id.client) {
                continue;
            }
            let Some(WireContent::Any(any)) = block.item().map(|item| &item.content) else {
                continue;
            };
            let ExactPlace::Child {
                parent,
                key: Some(key),
            } = &resolved.exact
            else {
                continue;
            };
            let Some(bytes) = self.wire.any_bytes(any) else {
                continue;
            };
            if !matches!(&**key, "type" | "kind" | "ph") {
                continue;
            }
            let declared = self.declared.entry(*parent).or_default();
            match &**key {
                "type" => declared.page = Some(Wire(bytes)),
                "kind" => declared.kind = Some(Wire(bytes)),
                _ => declared.placeholder = true,
            }
        }
    }

    fn block(
        &mut self,
        block: &'a WireBlock,
        exact: &'a ExactPlace,
    ) -> Result<(), HandlerViolation> {
        let new_start = block.id.clock.max(self.index.known_clock(block.id.client));
        let Some(item) = block.item() else {
            // A collected block belongs only where its sender deleted it.
            return require(self.wire.range_wholly_deleted(
                block.id.client,
                new_start,
                block.end_clock(),
            ));
        };
        if let WireContent::Any(any) = &item.content {
            require(!any.has_buffer && !any.has_bigint)?;
        }
        if *exact == ExactPlace::Collected {
            return collected(&item.content);
        }
        if matches!(item.content, WireContent::Type(_)) {
            return self.node(block.id, MAX_CHAIN).map(drop);
        }
        let place = self.place(exact, MAX_CHAIN)?;
        self.content(place, block, &item.content)
    }

    fn content(
        &mut self,
        place: Place<'a>,
        block: &'a WireBlock,
        content: &'a WireContent,
    ) -> Result<(), HandlerViolation> {
        match (place, content) {
            (Place::Setting(key), content) => {
                let rule = find(SETTINGS_KEYS, key).ok_or(REFUSED)?;
                match content {
                    WireContent::Deleted => Ok(()),
                    WireContent::Any(any) => {
                        self.values(block, any, |value| rule.check(value).is_ok())
                    }
                    _ => Err(REFUSED),
                }
            }
            (Place::Image(key), WireContent::Any(any)) => self.image(key, block, any),
            (Place::Field { of, node, key }, content) => self.field(of, node, key, block, content),
            (Place::Attribute(name), WireContent::Deleted) => {
                require(Paragraph::default().set(name, &Value::Null).is_ok())
            }
            (Place::Attribute(name), WireContent::Any(any)) => self.values(block, any, |value| {
                Paragraph::default().set(name, value).is_ok()
            }),
            (Place::InBody { .. } | Place::InParagraph { .. }, WireContent::Deleted)
            | (Place::InText, WireContent::Deleted | WireContent::Text(_)) => Ok(()),
            (Place::InText, WireContent::Format { key, value_json }) => format(key, value_json),
            _ => Err(REFUSED),
        }
    }

    /// The values of one keyed item.
    fn values(
        &self,
        block: &WireBlock,
        any: &AnyValues,
        allowed: impl Fn(Wire<'_>) -> bool,
    ) -> Result<(), HandlerViolation> {
        require(any.count == 1 || multi_value_deleted(self.index, self.wire, block))?;
        let mut rest = self.wire.any_bytes(any).ok_or(REFUSED)?;
        for _ in 0..any.count {
            let value = Wire(rest);
            require(allowed(value))?;
            rest = value.after();
        }
        Ok(())
    }

    fn field(
        &mut self,
        of: Wid,
        node: Node,
        key: &'a str,
        block: &WireBlock,
        content: &WireContent,
    ) -> Result<(), HandlerViolation> {
        let rule = node.key(key).ok_or(REFUSED)?;
        let made = self.stored.node(of).is_none();
        if rule.fixed {
            // Written when the thing is made, once, and never deleted.
            require(made && block.len == 1 && self.given.insert((of, key)))?;
        }
        match content {
            WireContent::Deleted => require(!rule.fixed),
            WireContent::Any(any) => {
                self.values(block, any, |value| rule.check(value).is_ok())?;
                if rule.fixed {
                    self.added.structure.insert(block.id, Node::Fixed);
                } else if made
                    && !self.wire.range_wholly_deleted(
                        block.id.client,
                        block.id.clock,
                        block.end_clock(),
                    )
                {
                    self.given.insert((of, key));
                }
                Ok(())
            }
            _ => Err(REFUSED),
        }
    }

    fn image(
        &mut self,
        key: &str,
        block: &WireBlock,
        any: &AnyValues,
    ) -> Result<(), HandlerViolation> {
        require(any.count == 1)?;
        let bytes = self.wire.any_bytes(any).ok_or(REFUSED)?;
        let entry = image_entry(Wire(bytes)).map_err(|_| REFUSED)?;
        let blob = parse_blob_ref(&entry.src).ok_or(REFUSED)?;
        self.claim(Keys::Images, key)?;
        self.added
            .blobs
            .insert(Uuid::parse_str(blob).map_err(|_| REFUSED)?);
        self.added.structure.insert(block.id, Node::Image);
        Ok(())
    }

    /// A key of a map of things is used once: a shared type is never replaced.
    fn claim(&mut self, keys: Keys, key: &str) -> Result<(), HandlerViolation> {
        require(match keys {
            Keys::Of(_) => true,
            Keys::Pages | Keys::Images => is_id(key),
        })?;
        let entry = (keys, Box::from(key));
        require(!self.stored.keys.contains(&entry) && self.added.structure.keys.insert(entry))
    }

    /// The structure at `id`, stored or made by this update.
    fn node(&mut self, id: Wid, chain: u8) -> Result<Node, HandlerViolation> {
        if let Some(node) = self
            .stored
            .node(id)
            .or_else(|| self.added.structure.node(id))
        {
            return Ok(node);
        }
        // A known clock that is not stored structure holds something else.
        require(chain > 0 && id.clock >= self.index.known_clock(id.client))?;
        let block = self.wire.block_at(id).ok_or(REFUSED)?;
        let Some(WireContent::Type(type_ref)) = block.item().map(|item| &item.content) else {
            return Err(REFUSED);
        };
        let exact = &self
            .resolution
            .flat_loc(self.wire, id)
            .and_then(|flat| self.resolution.resolved_at(flat))
            .ok_or(REFUSED)?
            .exact;
        let place = self.place(exact, chain - 1)?;
        let node = self.create(id, place, type_ref)?;
        self.added.structure.insert(id, node);
        Ok(node)
    }

    fn place(&mut self, exact: &'a ExactPlace, chain: u8) -> Result<Place<'a>, HandlerViolation> {
        match exact {
            ExactPlace::Collected => Err(REFUSED),
            ExactPlace::Root { name, key } => match (&**name, key.as_deref()) {
                (SETTINGS, Some(key)) => Ok(Place::Setting(key)),
                (IMAGES, Some(key)) => Ok(Place::Image(key)),
                (PAGES, Some(key)) => Ok(Place::Page(key)),
                _ => Err(REFUSED),
            },
            ExactPlace::Child { parent, key } => {
                let of = *parent;
                let node = self.node(of, chain)?;
                Ok(match (node, key.as_deref()) {
                    (
                        Node::Page(_)
                        | Node::Element { .. }
                        | Node::Track { .. }
                        | Node::Cell { .. },
                        Some(key),
                    ) => Place::Field { of, node, key },
                    (
                        Node::Elements { .. }
                        | Node::Rows { .. }
                        | Node::Cols { .. }
                        | Node::Cells { .. },
                        Some(key),
                    ) => Place::Entry { map: of, node, key },
                    (Node::Paragraph { .. }, Some(key)) => Place::Attribute(key),
                    (Node::Body { .. }, None) => Place::InBody { body: of },
                    (Node::Paragraph { .. }, None) => Place::InParagraph { paragraph: of },
                    (Node::Text { .. }, None) => Place::InText,
                    _ => return Err(REFUSED),
                })
            }
        }
    }

    fn create(
        &mut self,
        id: Wid,
        place: Place<'a>,
        type_ref: &WireTypeRef,
    ) -> Result<Node, HandlerViolation> {
        let declared = self.declared.get(&id).copied().unwrap_or_default();
        match (place, type_ref) {
            (Place::Page(key), type_ref) if *type_ref == MAP_TYPE => {
                let page = PageType::parse(declared.page.ok_or(REFUSED)?).map_err(|_| REFUSED)?;
                self.claim(Keys::Pages, key)?;
                Ok(Node::Page(page))
            }
            (Place::Entry { map, node, key }, type_ref) if *type_ref == MAP_TYPE => {
                let thing = match node {
                    Node::Elements { page } => {
                        require(is_id(key))?;
                        let kind = declared.kind.ok_or(REFUSED)?;
                        Node::Element {
                            kind: Kind::parse(kind).map_err(|_| REFUSED)?,
                            placeholder: declared.placeholder,
                            page,
                        }
                    }
                    Node::Rows { .. } | Node::Cols { .. } => {
                        require(is_id(key))?;
                        Node::Track { axis: map }
                    }
                    Node::Cells { table } => {
                        require(split_cell_key(key).is_some())?;
                        Node::Cell { table }
                    }
                    _ => return Err(REFUSED),
                };
                self.claim(Keys::Of(map), key)?;
                Ok(thing)
            }
            (Place::Field { of, node, key }, type_ref) => self.nested(of, node, key, type_ref),
            (Place::InBody { body }, WireTypeRef::XmlElement(name)) if name == PARAGRAPH => {
                Ok(Node::Paragraph { body })
            }
            (Place::InParagraph { paragraph }, WireTypeRef::XmlText) => {
                Ok(Node::Text { paragraph })
            }
            (Place::InParagraph { paragraph }, WireTypeRef::XmlElement(name))
                if Inline::parse(name).is_some() =>
            {
                Ok(Node::Inline { paragraph })
            }
            _ => Err(REFUSED),
        }
    }

    /// Nested types come only with their thing, and each once.
    fn nested(
        &mut self,
        of: Wid,
        node: Node,
        key: &'a str,
        type_ref: &WireTypeRef,
    ) -> Result<Node, HandlerViolation> {
        let rule = node.key(key).ok_or(REFUSED)?.rule;
        require(self.stored.node(of).is_none() && self.given.insert((of, key)))?;
        match rule {
            Rule::TextBody if *type_ref == FRAGMENT_TYPE => Ok(Node::Body { owner: of }),
            Rule::SharedMap if *type_ref == MAP_TYPE => match key {
                "elements" => Ok(Node::Elements { page: of }),
                "rows" => Ok(Node::Rows { table: of }),
                "cols" => Ok(Node::Cols { table: of }),
                "cells" => Ok(Node::Cells { table: of }),
                _ => Err(REFUSED),
            },
            _ => Err(REFUSED),
        }
    }

    /// Every new thing has all it must have.
    fn complete(&self) -> Result<(), HandlerViolation> {
        for (&id, node) in &self.added.structure.kept {
            for key in node.required_keys() {
                require(self.given.contains(&(id, key)))?;
            }
        }
        Ok(())
    }

    /// No delete range holds what is never deleted, stored or made by this update.
    fn deletes(&self) -> Result<(), HandlerViolation> {
        for entry in &self.wire.delete_set {
            for range in &entry.ranges {
                let ids = Wid::new(entry.client, range.start)..Wid::new(entry.client, range.end);
                require(
                    self.stored.kept.range(ids.clone()).next().is_none()
                        && self.added.structure.kept.range(ids).next().is_none(),
                )?;
            }
        }
        Ok(())
    }
}

/// What lands under a deleted paragraph, which yrs collects: what another person wrote into it
/// before the delete reached them. Nothing else can sit there, for only paragraphs, texts and
/// inline elements are ever deleted with what they hold.
fn collected(content: &WireContent) -> Result<(), HandlerViolation> {
    match content {
        WireContent::Deleted | WireContent::Text(_) | WireContent::Any(_) => Ok(()),
        WireContent::Format { key, value_json } => format(key, value_json),
        WireContent::Type(WireTypeRef::XmlText) => Ok(()),
        WireContent::Type(WireTypeRef::XmlElement(name)) => require(Inline::parse(name).is_some()),
        WireContent::Type(WireTypeRef::Other(_)) => Err(REFUSED),
    }
}

/// A mark by its rules. `null` ends one.
fn format(key: &str, value_json: &str) -> Result<(), HandlerViolation> {
    let value: serde_json::Value = serde_json::from_str(value_json).map_err(|_| REFUSED)?;
    require(mark(key, Json(&value)).is_ok())
}
