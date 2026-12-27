#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The document an import writes, as a room takes it.

mod support;

use achilles_crdt::{CrdtAssetHandler, WireUpdate};
use achilles_sheet_codec::limits::MAX_DOCUMENT_BYTES;
use achilles_sheets::SheetsHandler;
use support::*;
use yrs::updates::decoder::Decode;
use yrs::{Any, Array, Map, Out, ReadTxn, Transact, Update};

/// A web client loads the import and appends one cell to the last batch of the first sheet.
#[test]
fn a_room_takes_the_first_edit_of_a_web_client() {
    let rows: String = (1..=3_000).map(|row| format!("{row}\n")).collect();
    let out = import("csv", rows.as_bytes()).unwrap();
    assert!(out.update.len() < MAX_DOCUMENT_BYTES);

    let server = achilles_crdt::new_document();
    let update = Update::decode_v1(&out.update).unwrap();
    server.transact_mut().apply_update(update).unwrap();
    let handler = SheetsHandler::new();
    let mut state = handler.room_state(&server);

    let client = achilles_crdt::new_document();
    let update = Update::decode_v1(&out.update).unwrap();
    client.transact_mut().apply_update(update).unwrap();
    let before = client.transact().state_vector();
    {
        let sheets = client.get_or_insert_map("sheets");
        let mut txn = client.transact_mut();
        let id = &out.first().id;
        let Some(Out::YMap(sheet)) = sheets.get(&txn, id) else {
            panic!("no sheet");
        };
        let Some(Out::YArray(cells)) = sheet.get(&txn, "cells") else {
            panic!("no cells");
        };
        // 3,000 cells were written in batches of 256.
        assert_eq!(cells.len(&txn), 12);
        let Some(Out::YArray(last)) = cells.get(&txn, cells.len(&txn) - 1) else {
            panic!("no batch");
        };
        let entry = Any::from(vec![Any::from("r1:c2"), Any::from(5.0)]);
        last.push_back(&mut txn, entry);
    }
    let edit = client.transact().encode_diff_v1(&before);
    let wire = WireUpdate::decode(&edit).unwrap();
    let checked = handler.check_update(&server, &wire, &mut *state);
    // Accepted, whatever the cost the handler counts for it.
    assert!(checked.is_ok(), "{checked:?}");
}
