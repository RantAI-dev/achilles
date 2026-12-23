//! What may sit in each place an item of an update resolves to, and what structure the update
//! creates. Everything refused here is refused before the apply. The same pass reads a stored
//! document, decoded as one update against an empty index.

use std::collections::{BTreeMap, HashMap, HashSet};

use achilles_crdt::{
    ExactPlace, HandlerViolation, PlaceIndex, Resolution, Wid, WireBlock, WireContent, WireTypeRef,
    WireUpdate,
};
use achilles_sheet_codec::limits::MAX_NESTED_BATCH_LEVELS;

use crate::room_state::Slot;
use crate::schema::{
    ALL_NESTED, ListKind, MERGES_BIT, NAMES, Node, ORDER, SETTINGS, SHEETS, STYLES, SheetKey,
    sheet_key,
};
use crate::value_reader::ValueReader;
use crate::values::{self, ValueRule};

const REFUSED: HandlerViolation = HandlerViolation::Structural;
/// Parents followed to find what one block sits in: more than the deepest place the schema has.
const MAX_CHAIN: u8 = 40;
const ARRAY_TYPE: WireTypeRef = WireTypeRef::Other(0);
const MAP_TYPE: WireTypeRef = WireTypeRef::Other(1);

/// The structure one update creates.
#[derive(Debug, Default)]
pub(crate) struct Additions {
    pub(crate) nodes: BTreeMap<Wid, Node>,
    /// The keys of `sheets` the update fills.
    pub(crate) sheets: HashMap<Box<str>, Wid>,
}

#[derive(Debug, Clone, Copy)]
enum Place<'a> {
    Order,
    /// A key of `sheets`.
    Sheets(&'a str),
    /// A map entry that holds a value.
    Keyed(ValueRule),
    SheetList {
        sheet: Wid,
        kind: ListKind,
    },
    SheetMerges {
        sheet: Wid,
    },
    ListItem {
        list: Wid,
        sheet: Wid,
        kind: ListKind,
    },
    BatchItem {
        batch: Wid,
        sheet: Wid,
        kind: ListKind,
        level: u8,
    },
}

struct Walk<'a> {
    index: &'a PlaceIndex,
    stored: &'a BTreeMap<Wid, Slot>,
    sheet_ids: &'a HashSet<Box<str>>,
    wire: &'a WireUpdate,
    resolution: &'a Resolution,
    added: Additions,
    /// The nested types each new sheet has so far, one bit each.
    nested: HashMap<Wid, u16>,
}

/// Checks every new block of `wire` and its delete set. `index`, `stored` and `sheet_ids` hold
/// what the document has; all three are empty when `wire` is the document itself.
pub(crate) fn check_wire(
    index: &PlaceIndex,
    stored: &BTreeMap<Wid, Slot>,
    sheet_ids: &HashSet<Box<str>>,
    wire: &WireUpdate,
    resolution: &Resolution,
) -> Result<Additions, HandlerViolation> {
    let mut walk = Walk {
        index,
        stored,
        sheet_ids,
        wire,
        resolution,
        added: Additions::default(),
        nested: HashMap::new(),
    };
    for (block, resolved) in wire.iter_blocks().zip(resolution.blocks()) {
        // yrs integrates nothing of a block it already holds.
        if block.end_clock() > index.known_clock(block.id.client) {
            walk.block(block, &resolved.exact)?;
        }
    }
    for sheet in walk.added.sheets.values() {
        if walk.nested.get(sheet) != Some(&ALL_NESTED) {
            return Err(REFUSED);
        }
    }
    walk.deletes()?;
    Ok(walk.added)
}

impl<'a> Walk<'a> {
    fn block(
        &mut self,
        block: &'a WireBlock,
        exact: &'a ExactPlace,
    ) -> Result<(), HandlerViolation> {
        // A collected block: a correct client never deletes structure, so it never has one.
        let item = block.item().ok_or(REFUSED)?;
        if matches!(item.content, WireContent::Type(_)) {
            return self.node(block.id, MAX_CHAIN).map(drop);
        }
        let place = self.place(exact, MAX_CHAIN)?;
        match (place, &item.content) {
            (Place::Order | Place::Keyed(_) | Place::BatchItem { .. }, WireContent::Deleted) => {
                Ok(())
            }
            (Place::Order, WireContent::Any(any)) => self.values(any, ValueRule::SheetId),
            (Place::Keyed(rule), WireContent::Any(any)) => {
                if any.count > 1 && !self.multi_value_deleted(block) {
                    return Err(REFUSED);
                }
                self.values(any, rule)
            }
            (Place::BatchItem { kind, .. }, WireContent::Any(any)) => {
                self.values(any, kind.item_rule())
            }
            _ => Err(REFUSED),
        }
    }

    fn values(
        &self,
        any: &achilles_crdt::AnyValues,
        rule: ValueRule,
    ) -> Result<(), HandlerViolation> {
        let mut reader = ValueReader::new(self.wire.any_bytes(any).ok_or(REFUSED)?);
        for _ in 0..any.count {
            values::check(rule, &mut reader)?;
        }
        Ok(())
    }

    /// A live value of a map entry with several values would outlive the entry's later removal.
    fn multi_value_deleted(&self, block: &WireBlock) -> bool {
        let start = block.id.clock.max(self.index.known_clock(block.id.client));
        self.wire
            .range_wholly_deleted(block.id.client, start, block.end_clock())
    }

    /// The structure at `id`, stored or made by this update.
    fn node(&mut self, id: Wid, chain: u8) -> Result<Node, HandlerViolation> {
        if let Some(slot) = self.stored.get(&id) {
            return Ok(slot.node);
        }
        if let Some(node) = self.added.nodes.get(&id) {
            return Ok(*node);
        }
        // A known clock that is not stored structure holds something else.
        if chain == 0 || id.clock < self.index.known_clock(id.client) {
            return Err(REFUSED);
        }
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
        self.added.nodes.insert(id, node);
        Ok(node)
    }

    fn place(&mut self, exact: &'a ExactPlace, chain: u8) -> Result<Place<'a>, HandlerViolation> {
        match exact {
            ExactPlace::Collected => Err(REFUSED),
            ExactPlace::Root { name, key } => root_place(name, key.as_deref()),
            ExactPlace::Child { parent, key } => {
                let parent = *parent;
                match (self.node(parent, chain)?, key.as_deref()) {
                    (Node::Sheet, Some(key)) => Ok(match sheet_key(key).ok_or(REFUSED)? {
                        SheetKey::Value(rule) => Place::Keyed(rule),
                        SheetKey::List(kind) => Place::SheetList {
                            sheet: parent,
                            kind,
                        },
                        SheetKey::Merges => Place::SheetMerges { sheet: parent },
                    }),
                    (Node::Merges { .. }, Some(key)) => {
                        values::key(key)?;
                        Ok(Place::Keyed(ValueRule::MergeCorner))
                    }
                    (Node::List { sheet, kind }, None) => Ok(Place::ListItem {
                        list: parent,
                        sheet,
                        kind,
                    }),
                    (
                        Node::Batch {
                            sheet, kind, level, ..
                        },
                        None,
                    ) => Ok(Place::BatchItem {
                        batch: parent,
                        sheet,
                        kind,
                        level,
                    }),
                    _ => Err(REFUSED),
                }
            }
        }
    }

    fn create(
        &mut self,
        id: Wid,
        place: Place<'a>,
        type_ref: &WireTypeRef,
    ) -> Result<Node, HandlerViolation> {
        match place {
            Place::Sheets(key) if *type_ref == MAP_TYPE => {
                values::id(key)?;
                if self.sheet_ids.contains(key)
                    || self.added.sheets.insert(key.into(), id).is_some()
                {
                    return Err(REFUSED);
                }
                Ok(Node::Sheet)
            }
            Place::SheetList { sheet, kind } if *type_ref == ARRAY_TYPE => {
                self.nest(sheet, kind.bit())?;
                Ok(Node::List { sheet, kind })
            }
            Place::SheetMerges { sheet } if *type_ref == MAP_TYPE => {
                self.nest(sheet, MERGES_BIT)?;
                Ok(Node::Merges { sheet })
            }
            Place::ListItem { list, sheet, kind } if *type_ref == ARRAY_TYPE => Ok(Node::Batch {
                sheet,
                kind,
                level: 0,
                parent: list,
            }),
            Place::BatchItem {
                batch,
                sheet,
                kind,
                level,
            } if *type_ref == ARRAY_TYPE
                && kind.nests()
                && usize::from(level) < MAX_NESTED_BATCH_LEVELS =>
            {
                Ok(Node::Batch {
                    sheet,
                    kind,
                    level: level + 1,
                    parent: batch,
                })
            }
            _ => Err(REFUSED),
        }
    }

    /// Nested types come only with their sheet, and each once.
    fn nest(&mut self, sheet: Wid, bit: u16) -> Result<(), HandlerViolation> {
        if self.stored.contains_key(&sheet) {
            return Err(REFUSED);
        }
        let nested = self.nested.entry(sheet).or_default();
        if *nested & bit != 0 {
            return Err(REFUSED);
        }
        *nested |= bit;
        Ok(())
    }

    /// No delete range holds structure, stored or made by this update.
    fn deletes(&self) -> Result<(), HandlerViolation> {
        for entry in &self.wire.delete_set {
            for range in &entry.ranges {
                let ids = Wid::new(entry.client, range.start)..Wid::new(entry.client, range.end);
                if self.stored.range(ids.clone()).next().is_some()
                    || self.added.nodes.range(ids).next().is_some()
                {
                    return Err(REFUSED);
                }
            }
        }
        Ok(())
    }
}

fn root_place<'a>(name: &str, key: Option<&'a str>) -> Result<Place<'a>, HandlerViolation> {
    match (name, key) {
        (ORDER, None) => Ok(Place::Order),
        (SHEETS, Some(key)) => Ok(Place::Sheets(key)),
        (STYLES, Some(key)) => {
            values::id(key)?;
            Ok(Place::Keyed(ValueRule::Style))
        }
        (NAMES, Some(key)) => {
            values::name_key(key)?;
            Ok(Place::Keyed(ValueRule::NameFormula))
        }
        (SETTINGS, Some("locale" | "timeZone")) => Ok(Place::Keyed(ValueRule::Setting)),
        _ => Err(REFUSED),
    }
}
