//! The counts the limits are about, kept by difference: only the batches, maps and roots an
//! update touched or created are read, each by its length.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use achilles_crdt::{HandlerViolation, Wid};
use achilles_sheet_codec::limits::{
    MAX_AXIS_IDS, MAX_BATCH_ITEMS, MAX_CELL_STYLES, MAX_CELLS, MAX_DELETED_IDS, MAX_MERGES,
    MAX_NAMES, MAX_ORDER, MAX_PROPS, MAX_SHEET_COLS, MAX_SHEET_ROWS, MAX_SHEETS, MAX_STYLES,
};
use yrs::branch::BranchID;
use yrs::{Array, ArrayRef, Map, MapRef, ReadTxn};

use crate::grammar::Additions;
use crate::room_state::{SheetsRoomState, Slot};
use crate::schema::{ListKind, NAMES, Node, ORDER, STYLES};
use crate::test_support::count_steps;

/// The totals over the whole workbook.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Totals {
    cells: u64,
    cell_styles: u64,
    props: u64,
    axis_ids: u64,
    deleted_ids: u64,
    merges: u64,
}

impl Totals {
    fn of(&mut self, kind: ListKind) -> &mut u64 {
        match kind {
            ListKind::Rows | ListKind::Cols => &mut self.axis_ids,
            ListKind::DeletedRows | ListKind::DeletedCols => &mut self.deleted_ids,
            ListKind::RowProps | ListKind::ColProps => &mut self.props,
            ListKind::Cells => &mut self.cells,
            ListKind::CellStyles => &mut self.cell_styles,
        }
    }

    fn passed(&self, before: &Self) -> bool {
        grew_past(before.cells, self.cells, MAX_CELLS)
            || grew_past(before.cell_styles, self.cell_styles, MAX_CELL_STYLES)
            || grew_past(before.props, self.props, MAX_PROPS)
            || grew_past(before.axis_ids, self.axis_ids, MAX_AXIS_IDS)
            || grew_past(before.deleted_ids, self.deleted_ids, MAX_DELETED_IDS)
            || grew_past(before.merges, self.merges, MAX_MERGES)
    }
}

/// The sizes of the roots that have a limit, or which of them a change touched.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Roots<T = u64> {
    pub(crate) order: T,
    pub(crate) styles: T,
    pub(crate) names: T,
}

impl Roots {
    pub(crate) const ALL: Roots<bool> = Roots {
        order: true,
        styles: true,
        names: true,
    };
}

fn grew_past(before: u64, after: u64, limit: usize) -> bool {
    after > before && after > limit as u64
}

/// Adds the new structure, reads the length of every batch and map in `touched` and of the
/// `roots` named, and says which limit the change passed.
pub(crate) fn apply(
    state: &mut SheetsRoomState,
    txn: &impl ReadTxn,
    additions: Additions,
    mut touched: BTreeSet<Wid>,
    roots: Roots<bool>,
) -> Result<(), HandlerViolation> {
    let mut nested: HashMap<Wid, u32> = HashMap::new();
    let new_sheets = additions.sheets.len();
    state.sheet_ids.extend(additions.sheets.into_keys());
    for (id, node) in additions.nodes {
        if let Node::Batch { level, parent, .. } = node
            && level > 0
        {
            *nested.entry(parent).or_default() += 1;
            touched.insert(parent);
        }
        touched.insert(id);
        state.nodes.insert(
            id,
            Slot {
                node,
                len: 0,
                nested: 0,
            },
        );
    }

    let before = state.totals;
    let mut axes_before: BTreeMap<Wid, [u64; 2]> = BTreeMap::new();
    let mut table_too_large = false;
    for id in touched {
        let Some(slot) = state.nodes.get_mut(&id) else {
            continue;
        };
        match slot.node {
            Node::Batch { sheet, kind, .. } => {
                let len = branch(txn, id).map_or(0, |found| ArrayRef::from(found).len(txn));
                count_steps(1);
                let batches = slot.nested + nested.get(&id).copied().unwrap_or(0);
                let old_items = u64::from(slot.len.saturating_sub(slot.nested));
                let items = u64::from(len.saturating_sub(batches));
                table_too_large |= grew_past(slot.len.into(), len.into(), MAX_BATCH_ITEMS);
                (slot.len, slot.nested) = (len, batches);
                let total = state.totals.of(kind);
                *total = total.saturating_sub(old_items) + items;
                let axis = match kind {
                    ListKind::Rows => 0,
                    ListKind::Cols => 1,
                    _ => continue,
                };
                let ids = state.axes.entry(sheet).or_default();
                axes_before.entry(sheet).or_insert(*ids);
                if let Some(ids) = ids.get_mut(axis) {
                    *ids = ids.saturating_sub(old_items) + items;
                }
            }
            Node::Merges { .. } => {
                let len = branch(txn, id).map_or(0, |found| MapRef::from(found).len(txn));
                count_steps(len as usize);
                state.totals.merges =
                    state.totals.merges.saturating_sub(slot.len.into()) + u64::from(len);
                slot.len = len;
            }
            Node::Sheet | Node::List { .. } => {}
        }
    }

    for (sheet, [rows, cols]) in axes_before {
        let [now_rows, now_cols] = state.axes.get(&sheet).copied().unwrap_or_default();
        table_too_large |=
            grew_past(rows, now_rows, MAX_SHEET_ROWS) || grew_past(cols, now_cols, MAX_SHEET_COLS);
    }
    let old = state.roots;
    if roots.order {
        count_steps(1);
        state.roots.order = txn
            .get_array(ORDER)
            .map_or(0, |found| found.len(txn).into());
        table_too_large |= grew_past(old.order, state.roots.order, MAX_ORDER);
    }
    if roots.styles {
        state.roots.styles = map_len(txn, STYLES);
    }
    if roots.names {
        state.roots.names = map_len(txn, NAMES);
    }

    if table_too_large {
        return Err(HandlerViolation::TableTooLarge);
    }
    if state.totals.passed(&before)
        || grew_past(old.styles, state.roots.styles, MAX_STYLES)
        || grew_past(old.names, state.roots.names, MAX_NAMES)
        || (new_sheets > 0 && state.sheet_ids.len() > MAX_SHEETS)
    {
        return Err(HandlerViolation::TooManyNodes);
    }
    Ok(())
}

fn branch(txn: &impl ReadTxn, id: Wid) -> Option<yrs::branch::BranchPtr> {
    BranchID::get_nested(txn, &id.to_yrs_id())
}

// The length of a map, here and for merges, walks every key the map ever had, deleted ones too.
// The block limit bounds those keys, and at 500,000 the walk stays under 25 ms.
fn map_len(txn: &impl ReadTxn, root: &str) -> u64 {
    let len = txn.get_map(root).map_or(0, |found| found.len(txn));
    count_steps(len as usize);
    len.into()
}
