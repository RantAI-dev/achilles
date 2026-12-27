//! Counters and dumps for the tests. The counters are per thread, so tests running in parallel do
//! not mix; without the `test-support` feature the handler's calls do nothing.

#[cfg(any(test, feature = "test-support"))]
use std::any::Any;
#[cfg(any(test, feature = "test-support"))]
use std::cell::Cell;

#[cfg(any(test, feature = "test-support"))]
use achilles_slide_codec::deck::Deck;
#[cfg(any(test, feature = "test-support"))]
use achilles_slide_codec::raw::{RawBody, RawDeck, RawPiece};
#[cfg(any(test, feature = "test-support"))]
use achilles_slide_codec::{Plain, Shape, Value};
#[cfg(any(test, feature = "test-support"))]
use yrs::Doc;

#[cfg(any(test, feature = "test-support"))]
use crate::project::Parts;
#[cfg(any(test, feature = "test-support"))]
use crate::room_state::SlidesRoomState;

#[cfg(any(test, feature = "test-support"))]
thread_local! {
    static STEPS: Cell<usize> = const { Cell::new(0) };
}

/// The stored values, entries and blocks this thread read in `validate_changes`, the block recounts
/// of the estimate and of the cost included. Building the room state does not count.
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

/// The counts the limits are about, sorted.
#[cfg(any(test, feature = "test-support"))]
pub fn counts(state: &(dyn Any + Send)) -> Vec<String> {
    let state = state.downcast_ref::<SlidesRoomState>();
    state.map_or_else(Vec::new, |state| state.counts.rendered())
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

/// The deck `doc` reads as.
#[cfg(any(test, feature = "test-support"))]
pub fn stored_deck(doc: &Doc) -> Deck {
    Parts::of(doc).raw().assemble()
}

/// The parts that are read out of `doc`, written by [`rendered`].
#[cfg(any(test, feature = "test-support"))]
pub fn stored_parts(doc: &Doc) -> Value {
    rendered(&Parts::of(doc).raw())
}

/// Stored parts as one value, in which the order of the entries of a map says nothing.
#[cfg(any(test, feature = "test-support"))]
pub fn rendered<'a, V: Plain<'a>>(deck: &RawDeck<'a, V>) -> Value {
    fn value<'a>(stored: impl Plain<'a>) -> Value {
        match stored.shape() {
            Shape::Null => Value::Null,
            Shape::Bool(flag) => Value::Bool(flag),
            Shape::Number(number) => Value::Number(number),
            Shape::Text(text) => Value::Text(text.to_owned()),
            Shape::List(_) => Value::List(stored.items().map(value).collect()),
            Shape::Map(_) => map(stored.entries().map(|(key, item)| (key, value(item)))),
            Shape::Other => Value::Other,
        }
    }
    fn map<'k>(entries: impl Iterator<Item = (&'k str, Value)>) -> Value {
        Value::Map(entries.map(|(key, item)| (key.to_owned(), item)).collect())
    }
    fn plain<'b, 'a, V: Plain<'a>>(
        entries: &'b [(&'a str, V)],
    ) -> impl Iterator<Item = (&'a str, Value)> + use<'b, 'a, V> {
        entries.iter().map(|&(key, item)| (key, value(item)))
    }
    fn body<'a, V: Plain<'a>>(body: &RawBody<'a, V>) -> Value {
        let piece = |piece: &RawPiece<'a, V>| match piece {
            RawPiece::Text { text, marks } => map([
                ("text", Value::Text((*text).to_owned())),
                ("marks", map(plain(marks))),
            ]
            .into_iter()),
            RawPiece::Element { name } => {
                map([("element", Value::Text((*name).to_owned()))].into_iter())
            }
        };
        let blocks = body.iter().map(|block| {
            map([
                ("name", Value::Text(block.name.to_owned())),
                ("attrs", map(plain(&block.attrs))),
                (
                    "content",
                    Value::List(block.content.iter().map(piece).collect()),
                ),
            ]
            .into_iter())
        });
        Value::List(blocks.collect())
    }
    let pages = deck.pages.iter().map(|page| {
        let elements = page.elements.iter().map(|element| {
            let rows = element.rows.iter().map(|t| (t.id, map(plain(&t.values))));
            let cols = element.cols.iter().map(|t| (t.id, map(plain(&t.values))));
            let cells = element.cells.iter().map(|cell| {
                let own = [("body", body(&cell.body))];
                (cell.key, map(plain(&cell.values).chain(own)))
            });
            let own = [
                ("body", body(&element.body)),
                ("rows", map(rows)),
                ("cols", map(cols)),
                ("cells", map(cells)),
            ];
            (element.id, map(plain(&element.values).chain(own)))
        });
        let own = [("notes", body(&page.notes)), ("elements", map(elements))];
        (page.id, map(plain(&page.values).chain(own)))
    });
    map([
        ("settings", map(plain(&deck.settings))),
        ("images", map(plain(&deck.images))),
        ("pages", map(pages)),
    ]
    .into_iter())
}
