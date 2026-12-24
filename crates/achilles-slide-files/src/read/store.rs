//! The read deck as one Yjs update of the client the server's import writes as.

use achilles_crdt::WireUpdate;
use achilles_office::OfficeError;
use achilles_slide_codec::limits::{MAX_BLOCKS, MAX_DOCUMENT_BYTES};
use yrs::types::{Attrs, Delta};
use yrs::{
    Any, ClientID, Doc, Map, MapPrelim, MapRef, OffsetKind, Options, ReadTxn, StateVector, Text,
    Transact, TransactionMut, Xml, XmlElementPrelim, XmlFragment, XmlFragmentPrelim,
    XmlFragmentRef, XmlTextPrelim,
};

use super::deck::{Body, Keys, Page, Piece, Table};

const IMPORT_CLIENT: u64 = 2;

pub(crate) fn write(size: [i64; 2], pages: &[Page]) -> Result<Vec<u8>, OfficeError> {
    let doc = Doc::with_options(Options {
        client_id: ClientID::new(IMPORT_CLIENT),
        offset_kind: OffsetKind::Utf16,
        cleanup_formatting: false,
        ..Options::default()
    });
    let settings = doc.get_or_insert_map("settings");
    let stored = doc.get_or_insert_map("pages");
    let mut txn = doc.transact_mut();
    let size = size.map(super::deck::num);
    settings.insert(&mut txn, "size", super::deck::list(size.to_vec()));
    for page in pages {
        let map = stored.insert(&mut txn, page.id.as_str(), MapPrelim::default());
        insert(&mut txn, &map, &page.keys);
        if let Some(notes) = &page.notes {
            let fragment = map.insert(&mut txn, "notes", XmlFragmentPrelim::default());
            body(&mut txn, &fragment, notes);
        }
        let elements = map.insert(&mut txn, "elements", MapPrelim::default());
        for element in &page.elements {
            let map = elements.insert(&mut txn, element.id.as_str(), MapPrelim::default());
            insert(&mut txn, &map, &element.keys);
            if let Some(paragraphs) = &element.body {
                let fragment = map.insert(&mut txn, "body", XmlFragmentPrelim::default());
                body(&mut txn, &fragment, paragraphs);
            }
            if let Some(grid) = &element.table {
                table(&mut txn, &map, grid);
            }
        }
    }
    drop(txn);
    let update = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    // As the server counts a stored document.
    let wire = WireUpdate::decode(&update)
        .map_err(|_| OfficeError::Internal("the read deck does not decode".to_owned()))?;
    if update.len() > MAX_DOCUMENT_BYTES || wire.iter_blocks().count() > MAX_BLOCKS {
        return Err(OfficeError::PayloadTooLarge);
    }
    Ok(update)
}

fn table(txn: &mut TransactionMut<'_>, element: &MapRef, table: &Table) {
    for (name, tracks) in [("rows", &table.rows), ("cols", &table.cols)] {
        let into = element.insert(txn, name, MapPrelim::default());
        for (id, keys) in tracks {
            let track = into.insert(txn, id.as_str(), MapPrelim::default());
            insert(txn, &track, keys);
        }
    }
    let cells = element.insert(txn, "cells", MapPrelim::default());
    for cell in &table.cells {
        let map = cells.insert(txn, cell.key.as_str(), MapPrelim::default());
        insert(txn, &map, &cell.keys);
        let fragment = map.insert(txn, "body", XmlFragmentPrelim::default());
        body(txn, &fragment, &cell.body);
    }
}

fn insert(txn: &mut TransactionMut<'_>, map: &MapRef, keys: &Keys) {
    for (key, value) in keys {
        map.insert(txn, *key, value.clone());
    }
}

fn body(txn: &mut TransactionMut<'_>, fragment: &XmlFragmentRef, body: &Body) {
    for paragraph in body {
        let element = fragment.push_back(txn, XmlElementPrelim::empty("paragraph"));
        for (name, value) in &paragraph.attrs {
            element.insert_attribute(txn, *name, value.clone());
        }
        // Runs of text between two elements are one XmlText, as an editor keeps them.
        let text = |piece: &Piece| matches!(piece, Piece::Text(..));
        for pieces in paragraph.pieces.chunk_by(|a, b| text(a) && text(b)) {
            match pieces.first() {
                Some(Piece::Break) => {
                    element.push_back(txn, XmlElementPrelim::empty("hardBreak"));
                }
                Some(Piece::SlideNumber) => {
                    element.push_back(txn, XmlElementPrelim::empty("slideNumber"));
                }
                _ => {
                    let runs = pieces.iter().filter_map(|piece| match piece {
                        Piece::Text(text, marks) => Some(run(text, marks)),
                        _ => None,
                    });
                    let text = element.push_back(txn, XmlTextPrelim::new(""));
                    text.apply_delta(txn, runs.collect::<Vec<_>>());
                }
            }
        }
    }
}

fn run(text: &str, marks: &Keys) -> Delta<Any> {
    let attrs: Attrs = marks
        .iter()
        .map(|(name, value)| ((*name).into(), value.clone()))
        .collect();
    Delta::Inserted(
        Any::from(text),
        (!attrs.is_empty()).then(|| Box::new(attrs)),
    )
}
