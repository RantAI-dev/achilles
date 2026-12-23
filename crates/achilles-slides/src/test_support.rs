//! Counters and dumps for the tests. The counters are per thread, so tests running in parallel do
//! not mix; without the `test-support` feature the handler's calls do nothing.

#[cfg(any(test, feature = "test-support"))]
use std::any::Any;
#[cfg(any(test, feature = "test-support"))]
use std::cell::Cell;

#[cfg(any(test, feature = "test-support"))]
use crate::room_state::SlidesRoomState;

#[cfg(any(test, feature = "test-support"))]
thread_local! {
    static STEPS: Cell<usize> = const { Cell::new(0) };
}

/// The stored values, entries and blocks this thread read in `validate_changes`, the block recount
/// included. Building the room state does not count.
#[cfg(any(test, feature = "test-support"))]
pub fn steps() -> usize {
    STEPS.with(Cell::get)
}

#[cfg(any(test, feature = "test-support"))]
pub fn reset_steps() {
    STEPS.with(|count| count.set(0));
}

/// The handler calls this where it reads or walks stored content.
pub(crate) fn count_steps(_steps: usize) {
    #[cfg(any(test, feature = "test-support"))]
    STEPS.with(|count| count.set(count.get().saturating_add(_steps)));
}

/// Every node by id and every key in use, sorted.
#[cfg(any(test, feature = "test-support"))]
pub fn structure(state: &(dyn Any + Send)) -> Vec<String> {
    let Some(state) = state.downcast_ref::<SlidesRoomState>() else {
        return Vec::new();
    };
    let structure = &state.structure;
    let nodes = structure.kept.iter().chain(&structure.removable);
    let mut lines: Vec<String> = nodes.map(|(id, node)| format!("{id:?} {node:?}")).collect();
    lines.extend(structure.keys.iter().map(|key| format!("key {key:?}")));
    lines.sort();
    lines
}

/// Counts later updates of this room as in a document whose block lists are `blocks` longer.
#[cfg(any(test, feature = "test-support"))]
pub fn lengthen_lists(state: &mut (dyn Any + Send), blocks: u32) {
    if let Some(state) = state.downcast_mut::<SlidesRoomState>() {
        state.block_index.lengthen_lists(blocks);
    }
}

/// Whether the room refuses every change.
#[cfg(any(test, feature = "test-support"))]
pub fn is_poisoned(state: &(dyn Any + Send)) -> bool {
    state
        .downcast_ref::<SlidesRoomState>()
        .is_none_or(|state| state.poisoned)
}
