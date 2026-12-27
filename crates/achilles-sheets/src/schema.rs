//! The names of the sheet schema and the kinds of structure it holds (docs/sheets.md).

use achilles_crdt::{RootKind, Wid};

use crate::values::ValueRule;

pub(crate) const ORDER: &str = "order";
pub(crate) const SHEETS: &str = "sheets";
pub(crate) const STYLES: &str = "styles";
pub(crate) const NAMES: &str = "names";
pub(crate) const SETTINGS: &str = "settings";

pub(crate) const ROOTS: [(&str, RootKind); 5] = [
    (ORDER, RootKind::Array),
    (SHEETS, RootKind::Map),
    (STYLES, RootKind::Map),
    (NAMES, RootKind::Map),
    (SETTINGS, RootKind::Map),
];

pub(crate) const MERGES: &str = "merges";

/// The lists of a sheet, in the order of their bits in [`ALL_NESTED`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ListKind {
    Rows,
    Cols,
    DeletedRows,
    DeletedCols,
    RowProps,
    ColProps,
    Cells,
    CellStyles,
}

pub(crate) const LIST_KINDS: [(&str, ListKind); 8] = [
    ("rows", ListKind::Rows),
    ("cols", ListKind::Cols),
    ("deletedRows", ListKind::DeletedRows),
    ("deletedCols", ListKind::DeletedCols),
    ("rowProps", ListKind::RowProps),
    ("colProps", ListKind::ColProps),
    ("cells", ListKind::Cells),
    ("cellStyles", ListKind::CellStyles),
];

/// One bit for each nested type of a sheet, the merges map last.
pub(crate) const ALL_NESTED: u16 = 0x1ff;
pub(crate) const MERGES_BIT: u16 = 0x100;

impl ListKind {
    pub(crate) fn bit(self) -> u16 {
        1 << self as u16
    }

    /// Whether a batch of this list may hold further batches among its items.
    pub(crate) fn nests(self) -> bool {
        matches!(self, Self::Rows | Self::Cols)
    }

    /// The rule of one item of a batch of this list.
    pub(crate) fn item_rule(self) -> ValueRule {
        match self {
            Self::Rows | Self::Cols | Self::DeletedRows | Self::DeletedCols => ValueRule::AxisId,
            Self::RowProps | Self::ColProps => ValueRule::PropsEntry,
            Self::Cells => ValueRule::CellEntry,
            Self::CellStyles => ValueRule::CellStyleEntry,
        }
    }
}

/// What the key of a sheet Map holds.
#[derive(Debug, Clone, Copy)]
pub(crate) enum SheetKey {
    Value(ValueRule),
    List(ListKind),
    Merges,
}

pub(crate) fn sheet_key(key: &str) -> Option<SheetKey> {
    Some(match key {
        "name" => SheetKey::Value(ValueRule::SheetName),
        "state" => SheetKey::Value(ValueRule::SheetState),
        "color" => SheetKey::Value(ValueRule::Color),
        "frozenRows" | "frozenCols" => SheetKey::Value(ValueRule::Frozen),
        "filter" => SheetKey::Value(ValueRule::Filter),
        MERGES => SheetKey::Merges,
        _ => SheetKey::List(
            LIST_KINDS
                .iter()
                .find_map(|(name, kind)| (*name == key).then_some(*kind))?,
        ),
    })
}

/// A shared type the schema holds: a sheet and everything under it. Structure is never deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Node {
    Sheet,
    List {
        sheet: Wid,
        kind: ListKind,
    },
    Batch {
        sheet: Wid,
        kind: ListKind,
        /// 0 for a batch of a list, one more for each batch it lies in.
        level: u8,
        /// The list or the batch that holds it.
        parent: Wid,
    },
    Merges {
        sheet: Wid,
    },
}
