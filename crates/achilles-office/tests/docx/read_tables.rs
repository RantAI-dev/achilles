//! Tables: the grid, merged cells, column widths, headers and tables too big for the document.

use achilles_doc_codec::normalize_doc;
use achilles_office::docx::read_docx;
use serde_json::{Value, json};

use super::read_support::*;
use super::*;

fn cell(kind: &str, colspan: u32, rowspan: u32, blocks: Value) -> Value {
    json!({ "type": kind, "attrs": { "colspan": colspan, "rowspan": rowspan }, "content": blocks })
}

fn td(content: &str) -> Value {
    cell("tableCell", 1, 1, json!([jp(content)]))
}

fn empty() -> Value {
    cell("tableCell", 1, 1, json!([{ "type": "paragraph" }]))
}

fn row(cells: Vec<Value>) -> Value {
    node("tableRow", json!(cells))
}

fn table(rows: Vec<Value>) -> Value {
    node("table", json!(rows))
}

fn tc(properties: &str, content: &str) -> String {
    format!(
        "<w:tc><w:tcPr>{properties}</w:tcPr>{}</w:tc>",
        line(content)
    )
}

fn tr(properties: &str, cells: &[String]) -> String {
    format!(
        "<w:tr><w:trPr>{properties}</w:trPr>{}</w:tr>",
        cells.concat()
    )
}

fn tbl(grid: &[u32], rows: &[String]) -> String {
    let columns: String = grid
        .iter()
        .map(|width| format!("<w:gridCol w:w=\"{width}\"/>"))
        .collect();
    let grid = if grid.is_empty() {
        String::new()
    } else {
        format!("<w:tblGrid>{columns}</w:tblGrid>")
    };
    format!("<w:tbl><w:tblPr/>{grid}{}</w:tbl>", rows.concat())
}

#[test]
fn a_written_table_comes_back() {
    let wide = |kind: &str, attrs: Value, blocks: Value| json!({ "type": kind, "attrs": attrs, "content": blocks });
    let attrs = |colspan: u32, rowspan: u32, widths: Value, align: Value| json!({ "colspan": colspan, "rowspan": rowspan, "colwidth": widths, "align": align });
    let header = row(vec![
        wide(
            "tableHeader",
            attrs(2, 1, json!([100, 200]), json!("center")),
            json!([jp("title")]),
        ),
        wide(
            "tableHeader",
            attrs(1, 1, json!([300]), Value::Null),
            json!([jp("right"), jp("two")]),
        ),
    ]);
    let nested = table(vec![row(vec![wide(
        "tableCell",
        attrs(1, 1, json!([50]), json!("left")),
        json!([jp("inner")]),
    )])]);
    let first = row(vec![
        wide(
            "tableCell",
            attrs(1, 2, json!([100]), json!("right")),
            json!([jp("tall")]),
        ),
        wide(
            "tableCell",
            attrs(1, 1, json!([200]), Value::Null),
            json!([nested]),
        ),
        wide(
            "tableCell",
            attrs(1, 1, json!([300]), Value::Null),
            json!([node("bulletList", json!([jitem(json!([jp("in a cell")]))]))]),
        ),
    ]);
    let second = row(vec![wide(
        "tableCell",
        attrs(2, 1, json!([200, 300]), Value::Null),
        json!([jp("under")]),
    )]);
    let mut before = doc(json!([
        table(vec![header, first, second]),
        table(vec![row(vec![wide(
            "tableCell",
            attrs(1, 1, json!([120]), Value::Null),
            json!([{ "type": "paragraph" }])
        )])]),
        node(
            "bulletList",
            json!([jitem(json!([
                jp("an item"),
                table(vec![row(vec![wide(
                    "tableCell",
                    attrs(1, 1, json!([90]), Value::Null),
                    json!([jp("x")])
                )])]),
            ]))])
        ),
    ]));
    normalize_doc(&mut before);
    let imported = read_docx(&write(&before).bytes).unwrap();
    assert_eq!(imported.dropped, []);
    assert_eq!(slim(&imported.doc), slim(&before));
}

#[test]
fn a_merge_goes_on_while_rows_continue_it() {
    let restart = "<w:vMerge w:val=\"restart\"/>";
    let go_on = "<w:vMerge/>";
    let body = tbl(
        &[],
        &[
            tr("", &[tc(restart, "a"), tc("", "b")]),
            tr("", &[tc(go_on, ""), tc("", "c")]),
            // No continue cell here: the merge ends.
            tr("", &[tc("", "d"), tc("", "e")]),
            // A continue with nothing open is a cell of its own.
            tr("", &[tc(go_on, "f"), tc(restart, "g")]),
            tr(
                "",
                &[
                    tc("", "h"),
                    tc("<w:vMerge w:val=\"continue\"/>", "more of g"),
                ],
            ),
        ],
    );
    assert_eq!(
        whole(&Word::new(&body)),
        json!([table(vec![
            row(vec![cell("tableCell", 1, 2, json!([jp("a")])), td("b")]),
            row(vec![td("c")]),
            row(vec![td("d"), td("e")]),
            row(vec![
                td("f"),
                cell("tableCell", 1, 2, json!([jp("g"), jp("more of g")]))
            ]),
            row(vec![td("h")]),
        ])])
    );
}

#[test]
fn rows_of_continues_only_are_taken_out() {
    let restart = "<w:vMerge w:val=\"restart\"/>";
    let go_on = "<w:vMerge/>";
    let body = tbl(
        &[],
        &[
            tr("", &[tc(restart, "a"), tc(restart, "b")]),
            tr("", &[tc(go_on, ""), tc(go_on, "")]),
            tr("", &[tc(go_on, ""), tc("", "c")]),
        ],
    );
    let tall = |content: &str, rows| cell("tableCell", 1, rows, json!([jp(content)]));
    assert_eq!(
        whole(&Word::new(&body)),
        json!([table(vec![
            row(vec![tall("a", 2), tall("b", 1)]),
            row(vec![td("c")])
        ])])
    );
}

#[test]
fn places_no_cell_covers_are_filled() {
    let body = tbl(
        &[],
        &[
            tr("<w:gridBefore w:val=\"1\"/>", &[tc("", "a"), tc("", "b")]),
            tr("<w:gridAfter w:val=\"2\"/>", &[tc("", "c")]),
            tr(
                "",
                &[
                    tc("<w:hMerge w:val=\"restart\"/>", "d"),
                    tc("<w:hMerge/>", ""),
                ],
            ),
        ],
    );
    assert_eq!(
        whole(&Word::new(&body)),
        json!([table(vec![
            row(vec![empty(), td("a"), td("b")]),
            row(vec![td("c"), empty(), empty()]),
            row(vec![cell("tableCell", 2, 1, json!([jp("d")])), empty()]),
        ])])
    );
}

#[test]
fn widths_come_from_the_grid_inside_their_bounds() {
    let body = tbl(
        &[15, 1_500, 90_000],
        &[tr("", &[tc("", "a"), tc("<w:gridSpan w:val=\"2\"/>", "b")])],
    );
    let imported = read(&Word::new(&body));
    let cells = &imported.doc.content[0].content[0].content;
    assert_eq!(cells[0].attrs["colwidth"], json!([10]));
    assert_eq!(cells[1].attrs["colwidth"], json!([100, 4_000]));
    // A grid that does not say every width of a cell says none.
    let short = tbl(&[1_500], &[tr("", &[tc("<w:gridSpan w:val=\"2\"/>", "b")])]);
    let imported = read(&Word::new(&short));
    assert_eq!(
        imported.doc.content[0].content[0].content[0].attrs["colwidth"],
        Value::Null
    );
}

#[test]
fn a_header_is_a_header_row_or_cells_of_the_heading_style() {
    let styles = "<w:style w:type=\"paragraph\" w:styleId=\"TH\"><w:name w:val=\"Table Heading\"/></w:style>";
    let styled_cell = format!("<w:tc>{}{}</w:tc>", styled("TH", "a"), styled("TH", "b"));
    let mixed = format!("<w:tc>{}{}</w:tc>", styled("TH", "c"), line("d"));
    let body = tbl(
        &[],
        &[
            tr("<w:tblHeader/>", &[tc("", "x"), tc("", "y")]),
            tr("", &[styled_cell, mixed]),
        ],
    );
    let kinds: Vec<String> = read(&Word::new(&body).styles(styles)).doc.content[0]
        .content
        .iter()
        .flat_map(|row| &row.content)
        .map(|cell| cell.kind.clone())
        .collect();
    assert_eq!(
        kinds,
        ["tableHeader", "tableHeader", "tableHeader", "tableCell"]
    );
}

#[test]
fn a_cell_takes_the_alignment_its_paragraphs_agree_on() {
    let aligned = |values: &[&str]| {
        let paragraphs: String = values
            .iter()
            .map(|value| wp(&format!("<w:jc w:val=\"{value}\"/>"), &run("", "x")))
            .collect();
        format!("<w:tc>{paragraphs}</w:tc>")
    };
    let body = tbl(
        &[],
        &[tr(
            "",
            &[
                aligned(&["end", "right"]),
                aligned(&["center", "right"]),
                aligned(&["both"]),
            ],
        )],
    );
    let imported = read(&Word::new(&body));
    let aligns: Vec<&Value> = imported.doc.content[0].content[0]
        .content
        .iter()
        .map(|cell| &cell.attrs["align"])
        .collect();
    assert_eq!(aligns, [&json!("right"), &Value::Null, &Value::Null]);
    // What no cell took in is listed: two in the second cell and one in the third.
    assert_eq!(imported.dropped, left_out(&[("alignment", 3)]));
}

#[test]
fn deleted_rows_and_cells_go() {
    let body = tbl(
        &[],
        &[
            tr("<w:del w:id=\"1\"/>", &[tc("", "gone")]),
            tr(
                "<w:ins w:id=\"2\"/>",
                &[tc("", "new"), tc("<w:cellDel w:id=\"3\"/>", "gone")],
            ),
        ],
    );
    let imported = read(&Word::new(&body));
    assert_eq!(
        slim(&imported.doc),
        json!([table(vec![row(vec![td("new")])])])
    );
    assert_eq!(imported.dropped, left_out(&[("trackedChanges", 2)]));
}

#[test]
fn a_table_with_too_many_columns_becomes_paragraphs() {
    let cells: Vec<String> = (0..51).map(|at| tc("", &at.to_string())).collect();
    let body = tbl(&[], &[tr("", &cells)]);
    let imported = read(&Word::new(&body));
    assert_eq!(imported.doc.content.len(), 51);
    assert_eq!(imported.dropped, left_out(&[("tables", 1)]));
    let huge = tbl(
        &[],
        &[tr("", &[tc("<w:gridSpan w:val=\"2000000000\"/>", "x")])],
    );
    let imported = read(&Word::new(&huge));
    assert_eq!(slim(&imported.doc), json!([jp("x")]));
}

#[test]
fn a_table_with_too_many_rows_is_cut_into_more_tables() {
    let mut rows: Vec<String> = (0..499)
        .map(|_| tr("", &[tc("", "a"), tc("", "b")]))
        .collect();
    rows.push(tr(
        "",
        &[tc("<w:vMerge w:val=\"restart\"/>", "tall"), tc("", "c")],
    ));
    rows.push(tr("", &[tc("<w:vMerge/>", ""), tc("", "d")]));
    let imported = read(&Word::new(&tbl(&[], &rows)));
    let shapes: Vec<usize> = imported
        .doc
        .content
        .iter()
        .map(|t| t.content.len())
        .collect();
    assert_eq!(shapes, [500, 1]);
    let second = &imported.doc.content[1].content[0].content;
    assert_eq!(second.len(), 2);
    assert_eq!(second[0].attrs["rowspan"], json!(1));
    assert_eq!(imported.dropped, left_out(&[("tables", 1)]));
}

#[test]
fn tables_nested_past_the_depth_of_the_document_become_paragraphs() {
    let mut body = line("deepest");
    for _ in 0..12 {
        body = format!("<w:tbl><w:tr><w:tc>{body}</w:tc></w:tr></w:tbl>");
    }
    let imported = read(&Word::new(&body));
    let json = serde_json::to_string(&imported.doc).unwrap();
    // Ten tables fit in 32 levels; the two inside the tenth are its text.
    assert_eq!(json.matches("\"table\"").count(), 10);
    assert!(json.contains("deepest"));
    assert_eq!(imported.dropped, left_out(&[("tables", 2)]));
    assert_eq!(serde_json::from_str::<PmNode>(&json).unwrap(), imported.doc);
}
