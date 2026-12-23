#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! R7 and R8: the cells of a crossing, and the merges that count.

mod shared;

use achilles_slide_codec::deck::{Content, Merge, RunContent, Source, Table};
use serde_json::{Map, Value, json};
use shared::parts::raw;
use shared::value;

/// The table of rows `r0`… and columns `c0`… and these cells; `gone` names deleted tracks.
fn table(size: usize, gone: &[&str], cells: Value) -> Table {
    let tracks = |prefix: &str| -> Value {
        let track = |at: usize| {
            let id = format!("{prefix}{at}");
            let mut track = json!({"pos": format!("A{at}1"), "size": 100});
            if gone.contains(&id.as_str()) {
                track["deleted"] = json!(true);
            }
            (id, track)
        };
        Value::Object((0..size).map(track).collect::<Map<_, _>>())
    };
    let parts = value(&json!({"pages": {
        "m": {"type": "master", "pos": "V", "elements": {}},
        "l": {"type": "layout", "pos": "V", "parent": "m", "elements": {}},
        "s": {"type": "slide", "pos": "V", "parent": "l", "elements": {"t": {
            "kind": "table", "pos": "V", "rows": tracks("r"), "cols": tracks("c"),
            "cells": cells}}},
    }}));
    let deck = raw(&parts).assemble();
    match &deck.slides[0].page.elements[0].content {
        Content::Table(table) => (**table).clone(),
        other => panic!("not a table: {other:?}"),
    }
}

fn span(row: usize, col: usize) -> Value {
    json!({"spanTo": [format!("r{row}"), format!("c{col}")]})
}

fn merge(row: usize, col: usize, rows: usize, cols: usize) -> Merge {
    Merge {
        row,
        col,
        rows,
        cols,
    }
}

#[test]
fn a_deleted_end_moves_to_the_last_one_before_it() {
    let found = table(5, &["r3", "r4", "c3"], json!({"r0:c0:a": span(4, 3)}));
    assert_eq!(found.merges, [merge(0, 0, 3, 3)]);
}

#[test]
fn a_deleted_start_takes_its_merge_with_it() {
    let cells = json!({"r1:c1:a": span(2, 2), "r0:c0:a": {"spanTo": ["r0", "c1"]}});
    for gone in ["r1", "c1"] {
        let found = table(3, &[gone], cells.clone());
        let wanted: &[Merge] = if gone == "r1" {
            &[merge(0, 0, 1, 2)]
        } else {
            &[]
        };
        assert_eq!(found.merges, wanted, "{gone}");
        assert!(found.cells.iter().all(|cell| !cell.covered), "{gone}");
    }
}

#[test]
fn an_unknown_end_and_an_end_before_the_start_mean_no_merge() {
    let cells = json!({
        "r1:c1:a": {"spanTo": ["r2", "gone"]},
        "r2:c2:a": {"spanTo": ["r1", "c2"]},
        "r0:c2:a": {"spanTo": ["r1", "c0"]},
    });
    assert_eq!(table(3, &[], cells).merges, []);
}

#[test]
fn a_deleted_end_that_stands_before_the_start_means_no_merge() {
    let cells = json!({"r2:c2:a": span(0, 2)});
    assert_eq!(table(3, &["r0"], cells).merges, []);
}

#[test]
fn of_two_merges_that_overlap_the_one_of_the_earlier_cell_counts() {
    // Given in the order that would lose: the later cell first.
    let cells = json!({"r1:c0:a": span(1, 2), "r0:c1:a": span(2, 1), "r2:c2:a": span(3, 3)});
    let found = table(4, &[], cells);
    assert_eq!(found.merges, [merge(0, 1, 3, 1), merge(2, 2, 2, 2)]);
}

#[test]
fn a_merge_beside_an_ended_one_counts() {
    // The first merge ends on row 1; from row 2 on its columns are free again.
    let cells = json!({"r0:c1:a": span(1, 2), "r2:c0:a": span(2, 3), "r3:c2:a": span(3, 3)});
    let found = table(4, &[], cells);
    assert_eq!(
        found.merges,
        [merge(0, 1, 2, 2), merge(2, 0, 1, 4), merge(3, 2, 1, 2)]
    );
}

#[test]
fn two_cells_at_a_crossing_keep_both_texts_and_the_formats_of_the_lowest() {
    let text = |text: &str, mark: &str| json!([{"name": "paragraph", "content": [{"text": text, "marks": {mark: {}}}]}]);
    let cells = json!({
        "r0:c0:b": {"body": text("second", "italic"), "vAlign": "bottom",
            "inset": [1, 2, 3, 4], "fill": {"type": "none"}},
        "r0:c0:a": {"body": text("first", "bold"), "vAlign": "middle"},
    });
    let found = table(1, &[], cells);
    let look = &found.cells[0].look;
    assert_eq!(found.cells.len(), 1);
    assert_eq!(
        (look.v_align.value, look.v_align.from),
        ("middle", Source::Own)
    );
    assert_eq!(look.inset.value, [1, 2, 3, 4]);
    let texts: Vec<_> = look.body.iter().flat_map(|p| &p.runs).collect();
    assert_eq!(texts[0].content, RunContent::Text("first".into()));
    assert!(texts[0].style.bold.value && !texts[0].style.italic.value);
    assert_eq!(texts[1].content, RunContent::Text("second".into()));
    assert!(texts[1].style.italic.value && !texts[1].style.bold.value);
}

#[test]
fn a_cell_key_that_is_none_is_left_out_and_counted() {
    let parts = value(&json!({"pages": {
        "s": {"type": "slide", "pos": "V", "elements": {"t": {"kind": "table", "pos": "V",
            "rows": {"r": {"pos": "V", "size": 1}, "r2": {"pos": "W", "size": 0}},
            "cols": {"c": {"pos": "V", "size": 1}},
            "cells": {"r:c": {}, "r:c:n": {}, "r2:c:n": {}, "x:c:n": {}}}}},
    }}));
    let deck = raw(&parts).assemble();
    // The key without a nonce and the row of size 0; a cell of an unknown row is only not shown.
    assert_eq!(deck.skipped, 2);
    let Content::Table(found) = &deck.slides[0].page.elements[0].content else {
        panic!("not a table");
    };
    assert_eq!((found.rows.len(), found.cells.len()), (1, 1));
}
