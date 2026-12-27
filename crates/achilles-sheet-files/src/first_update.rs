//! A new workbook written as the first update of its document, in the shape the writing rules of
//! docs/sheets.md give a web client: batches of at most 256 entries and 1,000 ids, each written at
//! once, so it is one block.

use std::collections::HashMap;

use achilles_office::OfficeError;
use achilles_sheet_codec::limits::{MAX_DOCUMENT_BYTES, WRITE_BATCH_ENTRIES, WRITE_BATCH_IDS};
use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};
use achilles_sheet_codec::{Border, Props, SheetState, Style};
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Array, ArrayPrelim, ArrayRef, Doc, Map, MapPrelim, MapRef, ReadTxn, StateVector, Transact,
    TransactionMut, Update,
};

/// The client of the content the server writes into a new document. Client 1 writes the seed.
const SERVER_CLIENT: u64 = 2;

/// The update that makes an empty document hold `workbook`.
///
/// # Errors
///
/// [`OfficeError::PayloadTooLarge`] above the size a document may have, and
/// [`OfficeError::Internal`] for a document a room would not load.
pub(crate) fn first_update(workbook: &RawWorkbook) -> Result<Vec<u8>, OfficeError> {
    let doc = Doc::with_options(yrs::Options {
        client_id: yrs::block::ClientID::new(SERVER_CLIENT),
        offset_kind: yrs::OffsetKind::Utf16,
        ..yrs::Options::default()
    });
    write(&doc, workbook);
    let update = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    if update.len() > MAX_DOCUMENT_BYTES {
        return Err(OfficeError::PayloadTooLarge);
    }
    check(&update)?;
    Ok(update)
}

/// Loads the update as a room would.
fn check(update: &[u8]) -> Result<(), OfficeError> {
    let broken = || OfficeError::Internal("the imported document does not load".to_owned());
    let stored = achilles_crdt::new_document();
    let decoded = Update::decode_v1(update).map_err(|_| broken())?;
    stored
        .transact_mut()
        .apply_update(decoded)
        .map_err(|_| broken())?;
    if !achilles_sheets::loads(&stored) {
        return Err(broken());
    }
    Ok(())
}

fn write(doc: &Doc, workbook: &RawWorkbook) {
    let order = doc.get_or_insert_array("order");
    let sheets = doc.get_or_insert_map("sheets");
    let styles = doc.get_or_insert_map("styles");
    let names = doc.get_or_insert_map("names");
    let mut txn = doc.transact_mut();
    let ids: Vec<Any> = workbook.order.iter().map(|id| text(id)).collect();
    order.insert_range(&mut txn, 0, ids);
    for id in &workbook.order {
        if let Some(sheet) = workbook.sheets.get(id) {
            let map = sheets.insert(&mut txn, id.as_str(), MapPrelim::default());
            write_sheet(&mut txn, &map, sheet);
        }
    }
    for (id, style) in &workbook.styles {
        styles.insert(&mut txn, id.as_str(), style_value(style));
    }
    for (key, formula) in &workbook.names {
        names.insert(&mut txn, key.as_str(), formula.as_str());
    }
}

fn write_sheet(txn: &mut TransactionMut<'_>, map: &MapRef, sheet: &RawSheet) {
    if let Some(name) = &sheet.name {
        map.insert(txn, "name", name.as_str());
    }
    if sheet.state == SheetState::Hidden {
        map.insert(txn, "state", "hidden");
    }
    if let Some(color) = &sheet.color {
        map.insert(txn, "color", color.as_str());
    }
    for (key, count) in [
        ("frozenRows", sheet.frozen_rows),
        ("frozenCols", sheet.frozen_cols),
    ] {
        if count > 0 {
            map.insert(txn, key, f64::from(count));
        }
    }
    let ids = |all: &[String]| all.iter().map(|id| text(id)).collect::<Vec<_>>();
    let props = |all: &[(String, Props)]| {
        all.iter()
            .map(|(id, props)| entry(id, props_value(props)))
            .collect::<Vec<_>>()
    };
    let lists = [
        ("rows", WRITE_BATCH_IDS, ids(&sheet.rows)),
        ("cols", WRITE_BATCH_IDS, ids(&sheet.cols)),
        ("deletedRows", WRITE_BATCH_IDS, Vec::new()),
        ("deletedCols", WRITE_BATCH_IDS, Vec::new()),
        ("rowProps", WRITE_BATCH_ENTRIES, props(&sheet.row_props)),
        ("colProps", WRITE_BATCH_ENTRIES, props(&sheet.col_props)),
        (
            "cells",
            WRITE_BATCH_ENTRIES,
            sheet
                .cells
                .iter()
                .map(|(key, cell)| entry(key, cell_value(cell)))
                .collect(),
        ),
        (
            "cellStyles",
            WRITE_BATCH_ENTRIES,
            sheet
                .cell_styles
                .iter()
                .map(|(key, style)| entry(key, text(style)))
                .collect(),
        ),
    ];
    for (key, size, items) in lists {
        let list: ArrayRef = map.insert(txn, key, ArrayPrelim::default());
        write_batches(txn, &list, size, items);
    }
    let merges = map.insert(txn, "merges", MapPrelim::default());
    for (first, last) in &sheet.merges {
        merges.insert(txn, first.as_str(), last.as_str());
    }
}

/// An empty list still gets one batch: a client appends to the last one.
fn write_batches(txn: &mut TransactionMut<'_>, list: &ArrayRef, size: usize, items: Vec<Any>) {
    let mut rest = items.into_iter();
    loop {
        let batch: Vec<Any> = rest.by_ref().take(size).collect();
        let full = batch.len() == size;
        let array: ArrayRef = list.push_back(txn, ArrayPrelim::default());
        array.insert_range(txn, 0, batch);
        if !full || rest.len() == 0 {
            break;
        }
    }
}

fn text(value: &str) -> Any {
    Any::from(value)
}

fn entry(key: &str, value: Any) -> Any {
    Any::from(vec![text(key), value])
}

fn map(entries: Vec<(&str, Any)>) -> Any {
    Any::from(
        entries
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value))
            .collect::<HashMap<_, _>>(),
    )
}

fn cell_value(cell: &RawCell) -> Any {
    match cell {
        RawCell::Number(number) => Any::from(*number),
        RawCell::Bool(flag) => Any::from(*flag),
        RawCell::Text(value) => text(value),
        RawCell::Array { formula, to } => map(vec![("f", text(formula)), ("to", text(to))]),
    }
}

fn props_value(props: &Props) -> Any {
    let mut entries = Vec::new();
    if let Some(size) = props.size {
        entries.push(("size", Any::from(size)));
    }
    if props.hidden {
        entries.push(("hidden", Any::from(true)));
    }
    if let Some(style) = &props.style {
        entries.push(("style", text(style)));
    }
    map(entries)
}

fn style_value(style: &Style) -> Any {
    let mut entries = Vec::new();
    for (key, value) in [
        ("numFmt", &style.num_fmt),
        ("font", &style.font),
        ("color", &style.color),
        ("fill", &style.fill),
        ("align", &style.align),
        ("vAlign", &style.v_align),
    ] {
        if let Some(value) = value {
            entries.push((key, text(value)));
        }
    }
    for (key, set) in [
        ("bold", style.bold),
        ("italic", style.italic),
        ("underline", style.underline),
        ("strike", style.strike),
        ("wrap", style.wrap),
    ] {
        if set {
            entries.push((key, Any::from(true)));
        }
    }
    if let Some(size) = style.size {
        entries.push(("size", Any::from(size)));
    }
    if let Some(border) = &style.border {
        entries.push(("border", border_value(border)));
    }
    map(entries)
}

fn border_value(border: &Border) -> Any {
    let sides = [
        ("top", &border.top),
        ("right", &border.right),
        ("bottom", &border.bottom),
        ("left", &border.left),
    ];
    map(sides
        .into_iter()
        .filter_map(|(side, edge)| {
            let edge = edge.as_ref()?;
            let mut entries = vec![("style", text(&edge.style))];
            if let Some(color) = &edge.color {
                entries.push(("color", text(color)));
            }
            Some((side, map(entries)))
        })
        .collect())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use std::collections::BTreeMap;

    use achilles_sheet_codec::{Edge, Scalar};

    use super::*;

    fn sheet(cells: Vec<(String, RawCell)>) -> RawSheet {
        RawSheet {
            name: Some("Budget".to_owned()),
            rows: (1..=1_100).map(|n| format!("r{n}")).collect(),
            cols: vec!["c1".to_owned(), "c2".to_owned()],
            cells,
            ..RawSheet::default()
        }
    }

    fn workbook(sheet: RawSheet) -> RawWorkbook {
        RawWorkbook {
            order: vec!["s1".to_owned()],
            sheets: BTreeMap::from([("s1".to_owned(), sheet)]),
            ..RawWorkbook::default()
        }
    }

    fn read_back(update: &[u8]) -> achilles_sheet_codec::Workbook {
        let doc = achilles_crdt::new_document();
        let update = Update::decode_v1(update).unwrap();
        doc.transact_mut().apply_update(update).unwrap();
        achilles_sheets::project(&doc).unwrap()
    }

    #[test]
    fn what_is_written_reads_back_equal() {
        let mut cells: Vec<(String, RawCell)> = (1..=600)
            .map(|n| (format!("r{n}:c1"), RawCell::Number(f64::from(n) / 2.0)))
            .collect();
        cells.push(("r1:c2".to_owned(), RawCell::Bool(true)));
        cells.push(("r2:c2".to_owned(), RawCell::Text("'=text 😀".to_owned())));
        let array = RawCell::Array {
            formula: "=1".to_owned(),
            to: "r4:c2".to_owned(),
        };
        cells.push(("r3:c2".to_owned(), array));
        let mut sheet = sheet(cells);
        sheet.state = SheetState::Hidden;
        sheet.color = Some("#aabbcc".to_owned());
        (sheet.frozen_rows, sheet.frozen_cols) = (1, 2);
        let mut props = Props::default();
        props.set("size", Scalar::Number(40.0)).unwrap();
        props.set("hidden", Scalar::Bool(true)).unwrap();
        props.set("style", Scalar::Text("t1")).unwrap();
        sheet.row_props = vec![("r2".to_owned(), props.clone())];
        sheet.col_props = vec![("c1".to_owned(), props)];
        sheet.cell_styles = vec![("r1:c1".to_owned(), "t1".to_owned())];
        sheet.merges = BTreeMap::from([("r5:c1".to_owned(), "r5:c2".to_owned())]);
        let mut book = workbook(sheet);
        let mut style = Style::default();
        for (key, value) in [
            ("numFmt", Scalar::Text("0.0%")),
            ("font", Scalar::Text("Cambria")),
            ("color", Scalar::Text("#112233")),
            ("fill", Scalar::Text("#445566")),
            ("align", Scalar::Text("center")),
            ("vAlign", Scalar::Text("top")),
            ("size", Scalar::Number(14.0)),
            ("bold", Scalar::Bool(true)),
            ("italic", Scalar::Bool(true)),
            ("underline", Scalar::Bool(true)),
            ("strike", Scalar::Bool(true)),
            ("wrap", Scalar::Bool(true)),
        ] {
            style.set(key, value).unwrap();
        }
        let mut border = Border::default();
        let color = Some(Scalar::Text("#000000"));
        let edge = Edge::new(Scalar::Text("dashed"), color).unwrap();
        border.set("top", edge.clone()).unwrap();
        border.set("left", edge).unwrap();
        style.border = Some(border);
        book.styles.insert("t1".to_owned(), style);
        book.names.insert("Rate".to_owned(), "=2".to_owned());
        book.names.insert("s1/Local".to_owned(), "=3".to_owned());

        let update = first_update(&book).unwrap();
        assert_eq!(read_back(&update), book.assemble());
    }

    #[test]
    fn a_document_above_the_size_cap_is_refused() {
        let cells = (1..=600)
            .map(|n| (format!("r{n}:c1"), RawCell::Text("x".repeat(30_000))))
            .collect();
        let refused = first_update(&workbook(sheet(cells)));
        assert_eq!(refused, Err(OfficeError::PayloadTooLarge));
    }

    #[test]
    fn a_document_a_room_would_not_load_is_not_answered() {
        let cells = vec![("r1:c1".to_owned(), RawCell::Text(String::new()))];
        let refused = first_update(&workbook(sheet(cells)));
        assert!(
            matches!(refused, Err(OfficeError::Internal(_))),
            "{refused:?}"
        );
    }
}
