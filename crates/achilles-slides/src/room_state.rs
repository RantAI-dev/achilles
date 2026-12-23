//! The state a Slides room keeps between applies: where every stored item sits and the structure
//! by item id. It is built by running the grammar of a live update over the stored document, so a
//! document that breaks a rule poisons the room instead of being trusted.

use achilles_crdt::{PlaceIndex, StagedPlaces, encoded_document, resolve_build};
use yrs::Doc;

use crate::grammar::{self, Additions};
use crate::schema::Structure;

/// What a successful check staged, committed by `validate_changes`.
pub(crate) struct Staged {
    pub(crate) places: StagedPlaces,
    pub(crate) additions: Additions,
}

pub(crate) struct SlidesRoomState {
    pub(crate) index: PlaceIndex,
    pub(crate) structure: Structure,
    pub(crate) staged: Option<Staged>,
    /// Set when the stored document breaks a rule. Every later change is refused.
    pub(crate) poisoned: bool,
}

impl SlidesRoomState {
    fn poisoned() -> Self {
        Self {
            index: PlaceIndex::empty(),
            structure: Structure::default(),
            staged: None,
            poisoned: true,
        }
    }
}

/// The state of the document as it stands. A document built with garbage collection skipped, or
/// counting offsets in bytes, is poisoned: the place index relies on both.
pub(crate) fn build(doc: &Doc) -> SlidesRoomState {
    if doc.skip_gc() || doc.offset_kind() != yrs::OffsetKind::Utf16 {
        return SlidesRoomState::poisoned();
    }
    let Ok(wire) = encoded_document(doc) else {
        return SlidesRoomState::poisoned();
    };
    let Ok((index, resolution)) = resolve_build(doc, &wire) else {
        return SlidesRoomState::poisoned();
    };
    let empty = Structure::default();
    let Ok(additions) = grammar::check_wire(&PlaceIndex::empty(), &empty, &wire, &resolution)
    else {
        return SlidesRoomState::poisoned();
    };
    SlidesRoomState {
        index,
        structure: additions.structure,
        staged: None,
        poisoned: false,
    }
}
