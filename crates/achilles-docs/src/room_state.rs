//! The state a Docs room keeps between applies (W4-3 PR A, plan item 4): the node count of each
//! top-level block, keyed by its yrs item id, and their total. The count is the codec's own rule
//! (`y_stats`), so the room's total is the number `validate_y_fragment` would report.

use std::collections::HashMap;

use achilles_doc_codec::y_stats;
use yrs::{Doc, ID, ReadTxn, Transact};

use crate::ROOT;
use crate::convert::{Block, fragment_blocks};

pub(crate) struct DocsRoomState {
    /// Node count per top-level block, by its item id.
    pub(crate) blocks: HashMap<ID, usize>,
    /// The sum of `blocks`.
    pub(crate) total: usize,
    /// Set when the loaded document has a child the Docs rules do not describe. Every later change
    /// is refused, because the count below cannot cover that child.
    pub(crate) poisoned: bool,
}

impl DocsRoomState {
    fn empty() -> Self {
        Self {
            blocks: HashMap::new(),
            total: 0,
            poisoned: false,
        }
    }
}

/// The state of the document as it stands. A document without the root is empty.
pub(crate) fn build(doc: &Doc) -> DocsRoomState {
    let txn = doc.transact();
    let Some(fragment) = txn.get_xml_fragment(ROOT) else {
        return DocsRoomState::empty();
    };
    match fragment_blocks(&fragment, &txn) {
        Ok(blocks) => {
            let mut state = DocsRoomState::empty();
            for Block { id, node } in blocks {
                let count = y_stats(std::slice::from_ref(&node)).nodes;
                state.total += count;
                state.blocks.insert(id, count);
            }
            state
        }
        Err(_) => DocsRoomState {
            poisoned: true,
            ..DocsRoomState::empty()
        },
    }
}
