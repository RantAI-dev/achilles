//! Stored parts written as JSON, the form of `parts` in the shared cases, as the crate takes them.

use achilles_slide_codec::Value;
use achilles_slide_codec::raw::{
    Entries, RawBlock, RawBody, RawCell, RawDeck, RawElement, RawPage, RawPiece, RawTrack,
};

fn entries<'a>(value: Option<&'a Value>) -> Entries<'a, &'a Value> {
    match value {
        Some(Value::Map(map)) => map.iter().map(|(key, item)| (key.as_str(), item)).collect(),
        _ => Vec::new(),
    }
}

/// The entries of a map without its shared types.
fn plain<'a>(value: &'a Value, shared: &[&str]) -> Entries<'a, &'a Value> {
    let mut plain = entries(Some(value));
    plain.retain(|(key, _)| !shared.contains(key));
    plain
}

fn at<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    match value {
        Value::Map(map) => map.get(key),
        _ => None,
    }
}

fn items(value: Option<&Value>) -> &[Value] {
    match value {
        Some(Value::List(items)) => items,
        _ => &[],
    }
}

fn text(value: Option<&Value>) -> &str {
    match value {
        Some(Value::Text(text)) => text,
        _ => "",
    }
}

fn body(value: Option<&Value>) -> RawBody<'_, &Value> {
    let block = |block| RawBlock {
        name: text(at(block, "name")),
        attrs: entries(at(block, "attrs")),
        content: items(at(block, "content")).iter().map(piece).collect(),
    };
    items(value).iter().map(block).collect()
}

fn piece(piece: &Value) -> RawPiece<'_, &Value> {
    match at(piece, "element") {
        Some(name) => RawPiece::Element {
            name: text(Some(name)),
        },
        None => RawPiece::Text {
            text: text(at(piece, "text")),
            marks: entries(at(piece, "marks")),
        },
    }
}

fn tracks<'a>(value: Option<&'a Value>) -> Vec<RawTrack<'a, &'a Value>> {
    let track = |(id, values): (&'a str, &'a Value)| RawTrack {
        id,
        values: entries(Some(values)),
    };
    entries(value).into_iter().map(track).collect()
}

fn element<'a>((id, element): (&'a str, &'a Value)) -> RawElement<'a, &'a Value> {
    let cell = |(key, cell): (&'a str, &'a Value)| RawCell {
        key,
        values: plain(cell, &["body"]),
        body: body(at(cell, "body")),
    };
    RawElement {
        id,
        values: plain(element, &["body", "rows", "cols", "cells"]),
        body: body(at(element, "body")),
        rows: tracks(at(element, "rows")),
        cols: tracks(at(element, "cols")),
        cells: entries(at(element, "cells"))
            .into_iter()
            .map(cell)
            .collect(),
    }
}

pub fn raw(parts: &Value) -> RawDeck<'_, &Value> {
    let page = |(id, page)| RawPage {
        id,
        values: plain(page, &["notes", "elements"]),
        notes: body(at(page, "notes")),
        elements: entries(at(page, "elements"))
            .into_iter()
            .map(element)
            .collect(),
    };
    RawDeck {
        settings: entries(at(parts, "settings")),
        images: entries(at(parts, "images")),
        pages: entries(at(parts, "pages")).into_iter().map(page).collect(),
    }
}

/// The same parts with every map in another order. The children of a body are a list and stay.
pub fn turned<'a>(mut deck: RawDeck<'a, &'a Value>) -> RawDeck<'a, &'a Value> {
    fn body<'a>(body: &mut RawBody<'a, &'a Value>) {
        for block in body {
            block.attrs.reverse();
            for piece in &mut block.content {
                if let RawPiece::Text { marks, .. } = piece {
                    marks.reverse();
                }
            }
        }
    }
    deck.settings.reverse();
    deck.images.reverse();
    deck.pages.reverse();
    for page in &mut deck.pages {
        page.values.reverse();
        body(&mut page.notes);
        page.elements.reverse();
        for element in &mut page.elements {
            element.values.reverse();
            body(&mut element.body);
            element.rows.reverse();
            element.cols.reverse();
            element.cells.reverse();
            for track in element.rows.iter_mut().chain(&mut element.cols) {
                track.values.reverse();
            }
            for cell in &mut element.cells {
                cell.values.reverse();
                body(&mut cell.body);
            }
        }
    }
    deck
}
