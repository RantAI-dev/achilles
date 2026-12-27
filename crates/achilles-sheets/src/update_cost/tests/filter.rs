//! The largest filter every limit allows is one value, so writing it costs what writing any
//! filter costs, in the largest document.

use std::any::Any as State;
use std::collections::HashMap;

use achilles_crdt::{ChangeRecorder, CrdtAssetHandler};
use achilles_sheet_codec::limits::{
    MAX_FILTER_CONDITIONS, MAX_FILTER_TEXTS, MAX_FILTER_TEXTS_UTF16, WRITE_MAX_TRANSACTION_BYTES,
};
use yrs::{Any, Map, MapRef, Out, StateVector};

use super::super::MAX_UPDATE_COST;
use super::*;
use crate::SheetsHandler;

fn map(entries: impl IntoIterator<Item = (&'static str, Any)>) -> Any {
    let entries: HashMap<String, Any> = entries
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value))
        .collect();
    Any::from(entries)
}

/// 256 conditions with ids of 16 characters, each a list and a test of two numbers, and 5,000
/// texts of 131,072 units in all, in characters of three bytes. `first` tells one text set from
/// another.
fn largest(first: u32) -> Any {
    let short = MAX_FILTER_TEXTS_UTF16 / MAX_FILTER_TEXTS;
    let longer = MAX_FILTER_TEXTS_UTF16 % MAX_FILTER_TEXTS;
    let mut lists = vec![Vec::new(); MAX_FILTER_CONDITIONS];
    let mut units = 0;
    for n in 0..MAX_FILTER_TEXTS {
        let own = char::from_u32(first + u32::try_from(n).unwrap()).unwrap();
        let length = short + usize::from(n < longer);
        let text: String = std::iter::once(own)
            .chain(std::iter::repeat_n('\u{4E2D}', length - 1))
            .collect();
        units += text.encode_utf16().count();
        assert_eq!(text.len(), 3 * length);
        lists[n % MAX_FILTER_CONDITIONS].push(Any::from(text));
    }
    assert_eq!(units, MAX_FILTER_TEXTS_UTF16);
    let cols: HashMap<String, Any> = lists
        .into_iter()
        .enumerate()
        .map(|(col, texts)| {
            let test = map([
                ("is", Any::from("notBetween")),
                ("value", Any::Number(1.000_000_1_f64.into())),
                ("to", Any::Number(2.000_000_1_f64.into())),
            ]);
            let condition = map([("hide", Any::from(texts)), ("if", test)]);
            (format!("c{col:015}"), condition)
        })
        .collect();
    map([
        ("top", "r".repeat(16).into()),
        ("left", "c".repeat(16).into()),
        ("right", "c".repeat(16).into()),
        ("bottom", "r".repeat(16).into()),
        ("cols", Any::from(cols)),
    ])
}

fn smallest() -> Any {
    map([
        ("top", Any::from("r1")),
        ("left", "c1".into()),
        ("right", "c1".into()),
        ("cols", map([])),
    ])
}

/// The bytes a client sends for `change` on the sheet of `doc`.
fn sent(doc: &Doc, change: impl FnOnce(&MapRef, &mut TransactionMut<'_>)) -> Vec<u8> {
    let client = copy(doc);
    let sheets = client.get_or_insert_map("sheets");
    let before: StateVector = client.transact().state_vector();
    let mut txn = client.transact_mut();
    let Some(Out::YMap(sheet)) = sheets.get(&txn, "s1") else {
        panic!("the seed's sheet");
    };
    change(&sheet, &mut txn);
    txn.encode_state_as_update_v1(&before)
}

/// Runs one update through the handler with block lists as long as any may be, applies it, and
/// gives the counted cost.
fn taken(doc: &Doc, bytes: &[u8]) -> u64 {
    let handler = SheetsHandler::new();
    let mut state: Box<dyn State + Send> = handler.room_state(doc);
    let room = state.downcast_mut::<room_state::SheetsRoomState>().unwrap();
    assert!(!room.poisoned);
    room.block_index
        .lengthen_lists(u32::try_from(MAX_BLOCKS).unwrap());
    let wire = WireUpdate::decode(bytes).unwrap();
    let cost = handler.check_update(doc, &wire, &mut *state).unwrap();
    let mut recorder = ChangeRecorder::start(doc, handler.roots());
    recorder
        .apply(doc, Update::decode_v1(bytes).unwrap())
        .unwrap();
    handler
        .validate_changes(doc, &recorder.finish(), &mut *state)
        .unwrap();
    cost
}

#[test]
fn the_largest_filter_is_written_replaced_and_deleted() {
    let set = |filter: Any| {
        move |sheet: &MapRef, txn: &mut TransactionMut<'_>| {
            sheet.insert(txn, "filter", filter);
        }
    };
    let (doc, _, _) = sheet(0, 0);
    let small = taken(&doc, &sent(&doc, set(smallest())));
    let small_again = taken(&doc, &sent(&doc, set(smallest())));

    let (doc, _, _) = sheet(0, 0);
    let written = sent(&doc, set(largest(0x4E00)));
    assert!(written.len() > 3 * MAX_FILTER_TEXTS_UTF16);
    assert!(written.len() < WRITE_MAX_TRANSACTION_BYTES);
    assert_eq!(taken(&doc, &written), small);

    let replaced = sent(&doc, set(largest(0x6E00)));
    assert!(replaced.len() < WRITE_MAX_TRANSACTION_BYTES);
    assert_eq!(taken(&doc, &replaced), small_again);

    let deleted = sent(&doc, |sheet, txn| {
        sheet.remove(txn, "filter");
    });
    assert!(deleted.len() < WRITE_MAX_TRANSACTION_BYTES);
    assert!(taken(&doc, &deleted) <= MAX_UPDATE_COST);
}
