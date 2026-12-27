//! Tables: the grid, merged cells, short rows and header rows.

use serde_json::{Value, json};

use super::*;

fn cell(attrs: Value, content: &str) -> Value {
    json!({ "type": "tableCell", "attrs": attrs, "content": [para(content)] })
}

fn td(content: &str) -> Value {
    cell(json!({}), content)
}

fn th(content: &str) -> Value {
    json!({ "type": "tableHeader", "content": [para(content)] })
}

fn row(cells: Vec<Value>) -> Value {
    node("tableRow", json!(cells))
}

fn table(rows: Vec<Value>) -> Value {
    node("table", json!(rows))
}

/// `w:tc` with its width and the properties that follow it.
fn tc(width: u32, rest: &str, content: &str) -> String {
    format!("<w:tc><w:tcPr><w:tcW w:w=\"{width}\" w:type=\"dxa\"/>{rest}</w:tcPr>{content}</w:tc>")
}

/// Cells of one width that only hold text; `""` is an empty one.
fn plain<const N: usize>(width: u32, texts: [&str; N]) -> String {
    let content = |text: &str| {
        if text.is_empty() {
            "<w:p/>".to_owned()
        } else {
            p(text)
        }
    };
    texts.map(|text| tc(width, "", &content(text))).concat()
}

/// The table ends with these cells as its last row.
fn assert_last_row(written: &str, cells: &str) {
    let end = format!("<w:tr>{cells}</w:tr></w:tbl>");
    assert!(written.ends_with(&end), "{written}");
}

fn tbl(width: u32, columns: &[u32], rows: &[String]) -> String {
    let line = "w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"auto\"/>";
    let borders: String = ["top", "left", "bottom", "right", "insideH", "insideV"]
        .map(|side| format!("<w:{side} {line}"))
        .concat();
    let grid: String = columns
        .iter()
        .map(|width| format!("<w:gridCol w:w=\"{width}\"/>"))
        .collect();
    let rows: String = rows
        .iter()
        .map(|row| format!("<w:tr>{row}</w:tr>"))
        .collect();
    format!(
        "<w:tbl><w:tblPr><w:tblW w:w=\"{width}\" w:type=\"dxa\"/><w:tblBorders>{borders}\
         </w:tblBorders><w:tblLayout w:type=\"fixed\"/></w:tblPr>\
         <w:tblGrid>{grid}</w:tblGrid>{rows}</w:tbl>"
    )
}

#[test]
fn a_table_shares_the_text_width_between_columns_without_one() {
    assert_eq!(
        body(json!([table(vec![row(vec![td("a"), td("b")])])])),
        tbl(9026, &[4513, 4513], &[plain(4513, ["a", "b"])])
    );
}

#[test]
fn a_column_takes_its_width_from_colwidth_in_twips() {
    let rows = vec![
        row(vec![
            cell(json!({ "colwidth": [100] }), "a"),
            td("b"),
            td("c"),
        ]),
        row(vec![
            td("d"),
            cell(json!({ "colspan": 2, "colwidth": [0, 200] }), "e"),
        ]),
    ];
    assert_eq!(
        body(json!([table(rows)])),
        tbl(
            7508,
            &[1500, 3008, 3000],
            &[
                [plain(1500, ["a"]), plain(3008, ["b"]), plain(3000, ["c"])].concat(),
                [
                    plain(1500, ["d"]),
                    tc(6008, "<w:gridSpan w:val=\"2\"/>", &p("e"))
                ]
                .concat(),
            ]
        )
    );
}

#[test]
fn rows_and_columns_span_together() {
    let rows = vec![
        row(vec![
            cell(json!({ "colspan": 2, "rowspan": 3 }), "a"),
            td("b"),
        ]),
        row(vec![td("c")]),
        row(vec![td("d")]),
    ];
    let start = "<w:gridSpan w:val=\"2\"/><w:vMerge w:val=\"restart\"/>";
    let onwards = tc(6016, "<w:gridSpan w:val=\"2\"/><w:vMerge/>", "<w:p/>");
    assert_eq!(
        body(json!([table(rows)])),
        tbl(
            9024,
            &[3008, 3008, 3008],
            &[
                [tc(6016, start, &p("a")), plain(3008, ["b"])].concat(),
                [onwards.clone(), plain(3008, ["c"])].concat(),
                [onwards, plain(3008, ["d"])].concat(),
            ]
        )
    );
}

#[test]
fn a_merge_at_the_end_of_a_row_is_carried_past_a_gap() {
    let rows = vec![
        row(vec![td("a"), td("b"), cell(json!({ "rowspan": 2 }), "c")]),
        row(vec![td("d")]),
    ];
    let written = body(json!([table(rows)]));
    let merged = tc(3008, "<w:vMerge/>", "<w:p/>");
    assert_last_row(&written, &[plain(3008, ["d", ""]), merged].concat());
}

#[test]
fn a_cell_stops_where_a_merge_from_above_begins() {
    let rows = vec![
        row(vec![td("a"), cell(json!({ "rowspan": 2 }), "b")]),
        row(vec![cell(json!({ "colspan": 2 }), "c")]),
    ];
    let written = body(json!([table(rows)]));
    let merged = tc(4513, "<w:vMerge/>", "<w:p/>");
    assert_last_row(&written, &[plain(4513, ["c"]), merged].concat());
}

#[test]
fn short_and_empty_rows_are_padded_with_empty_cells() {
    let rows = vec![
        row(vec![td("a")]),
        row(vec![td("b"), td("c"), td("d")]),
        row(vec![]),
    ];
    let rows_written = [["a", "", ""], ["b", "c", "d"], ["", "", ""]].map(|row| plain(3008, row));
    assert_eq!(
        body(json!([table(rows)])),
        tbl(9024, &[3008, 3008, 3008], &rows_written)
    );
}

#[test]
fn header_cells_are_shaded_and_a_row_of_them_repeats() {
    let written = body(json!([table(vec![
        row(vec![th("a"), th("b")]),
        row(vec![th("c"), td("d")]),
    ])]));
    let shade = "<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"D9D9D9\"/>";
    let head = |c: &str| tc(4513, shade, &pp("<w:pStyle w:val=\"TableHeading\"/>", c));
    let expected = format!(
        "<w:tr><w:trPr><w:tblHeader/></w:trPr>{}{}</w:tr><w:tr>{}{}</w:tr></w:tbl>",
        head("a"),
        head("b"),
        head("c"),
        tc(4513, "", &p("d"))
    );
    assert!(written.ends_with(&expected), "{written}");
}

#[test]
fn a_header_cell_that_spans_rows_keeps_the_next_row_a_header() {
    let tall = json!({ "type": "tableHeader", "attrs": { "rowspan": 2 }, "content": [para("a")] });
    let written = body(json!([table(vec![
        row(vec![tall, th("b")]),
        row(vec![th("c")])
    ])]));
    assert_eq!(written.matches("<w:tblHeader/>").count(), 2, "{written}");
    let mixed = body(json!([table(vec![
        row(vec![cell(json!({ "rowspan": 2 }), "a"), th("b")]),
        row(vec![th("c")]),
    ])]));
    assert!(!mixed.contains("<w:tblHeader/>"), "{mixed}");
}

#[test]
fn the_alignment_of_a_cell_is_on_its_paragraphs() {
    for align in ["left", "center", "right"] {
        let cell = json!({ "type": "tableCell", "attrs": { "align": align },
                           "content": [para("a"), para("b")] });
        let written = body(json!([table(vec![row(vec![cell])])]));
        let jc = format!("<w:jc w:val=\"{align}\"/>");
        let expected = tc(9026, "", &[pp(&jc, "a"), pp(&jc, "b")].concat());
        assert!(written.contains(&expected), "{written}");
    }
}

#[test]
fn a_cell_ends_with_a_paragraph_after_a_table_inside_it() {
    let inner = table(vec![row(vec![td("x")])]);
    let cell = json!({ "type": "tableCell", "content": [inner] });
    let written = body(json!([table(vec![row(vec![cell])])]));
    assert!(
        written.ends_with(&format!("</w:tbl>{SEPARATOR}</w:tc></w:tr></w:tbl>")),
        "{written}"
    );
}

#[test]
fn a_table_that_word_cannot_hold_is_refused() {
    let wide = table(vec![row((0..64).map(|_| td("x")).collect())]);
    let error = write_docx(&unchecked(json!([wide])), BTreeMap::new(), MAX).unwrap_err();
    assert_eq!(error.code(), "internal");
}

#[test]
fn spans_that_no_schema_allows_are_held_to_the_table() {
    let wild = cell(json!({ "rowspan": 1_000_000, "colspan": -5 }), "a");
    let written = body_of(&write(&unchecked(json!([table(vec![row(vec![wild])])]))));
    assert_eq!(written, tbl(9026, &[9026], &[tc(9026, "", &p("a"))]));
}
