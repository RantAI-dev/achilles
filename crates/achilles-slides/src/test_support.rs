//! What a room holds, spelled out, so a test compares a live room with one built again.

use std::any::Any;

use crate::room_state::SlidesRoomState;

/// Every node by id and every key in use, sorted.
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

/// Whether the room refuses every change.
pub fn is_poisoned(state: &(dyn Any + Send)) -> bool {
    state
        .downcast_ref::<SlidesRoomState>()
        .is_none_or(|state| state.poisoned)
}
