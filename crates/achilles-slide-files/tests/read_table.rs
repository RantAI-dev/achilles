//! What a table of a file reads as.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "tests"
)]

mod read_support;

use achilles_office::OfficeError;
use achilles_slide_codec::deck::{Content, RunContent, Source, Table};
use achilles_slide_codec::paint::{Fill, Line};
use achilles_slide_files::read_pptx;
use read_support::*;

const NO_STYLE: &str = "{2D5ABB26-0587-4C30-8999-92F81FD0307C}";
const RED: &str = r#"<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>"#;

/// A cell with `attributes`, a paragraph of `words` and `properties` in `a:tcPr`.
fn cell(attributes: &str, words: &str, properties: &str) -> String {
    let paragraph = if words.is_empty() {
        "<a:p/>".to_owned()
    } else {
        format!("<a:p>{}</a:p>", run("", words))
    };
    format!(
        "<a:tc {attributes}><a:txBody><a:bodyPr/><a:lstStyle/>{paragraph}</a:txBody><a:tcPr>{properties}</a:tcPr></a:tc>"
    )
}

/// A graphic frame with a table of these columns and rows, each row 100 high.
fn table(properties: &str, widths: &[i64], rows: &[String]) -> String {
    let grid: String = widths
        .iter()
        .map(|w| format!(r#"<a:gridCol w="{w}"/>"#))
        .collect();
    let rows: String = rows
        .iter()
        .map(|cells| format!(r#"<a:tr h="100">{cells}</a:tr>"#))
        .collect();
    format!(
        r#"<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Plan"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="10" y="20"/><a:ext cx="300" cy="200"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>{properties}<a:tblGrid>{grid}</a:tblGrid>{rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>"#
    )
}

fn styled(id: &str) -> String {
    format!("<a:tblPr><a:tableStyleId>{id}</a:tableStyleId></a:tblPr>")
}

fn first_table(source: &[u8]) -> Table {
    let (_, deck) = read(source);
    let Content::Table(table) = &element(slide(&deck, 0), 0).content else {
        panic!("a table");
    };
    (**table).clone()
}

/// The text of a cell.
fn words_of(table: &Table, row: usize, col: usize) -> String {
    let cell = table.cells.iter().find(|c| (c.row, c.col) == (row, col));
    let runs = cell.unwrap().look.body.iter().flat_map(|p| &p.runs);
    runs.filter_map(|run| match &run.content {
        RunContent::Text(text) => Some(text.as_str()),
        _ => None,
    })
    .collect()
}

#[test]
fn a_table_keeps_its_grid_and_cells() {
    let properties = format!(
        r#"<a:tblPr firstRow="1" bandRow="1">{RED}<a:tableStyleId>{NO_STYLE}</a:tableStyleId></a:tblPr>"#
    );
    let borders = format!(
        r#"<a:lnL w="12700">{RED}<a:prstDash val="dash"/></a:lnL><a:lnR><a:noFill/></a:lnR><a:lnT w="38100">{RED}</a:lnT>{RED}"#
    );
    let first = format!(
        r#"<a:tc><a:txBody><a:bodyPr/><a:p>{}</a:p></a:txBody><a:tcPr marL="1" marB="4" anchor="ctr">{borders}</a:tcPr></a:tc>"#,
        run("b=\"1\"", "Work")
    );
    let rows = [
        first + &cell("", "Owner", ""),
        cell("", "", "") + &cell("", "Due", ""),
    ];
    let frame = table(&properties, &[100, 200], &rows);
    let (read, deck) = read(&one_slide(&frame));

    assert!(read.dropped.is_empty());
    let element = element(slide(&deck, 0), 0);
    assert_eq!(element.name.as_deref(), Some("Plan"));
    assert_eq!(element.frame.value, [10, 20, 300, 200]);
    assert!(matches!(element.fill.value, Fill::Solid(_)));
    let Content::Table(table) = &element.content else {
        panic!("a table");
    };
    assert!(table.header_row);
    let widths: Vec<_> = table.cols.iter().map(|col| col.size).collect();
    let heights: Vec<_> = table.rows.iter().map(|row| row.size).collect();
    assert_eq!((widths, heights), (vec![100, 200], vec![100, 100]));
    assert_eq!(table.cells.len(), 4);
    assert_eq!(words_of(table, 0, 0), "Work");
    assert_eq!(words_of(table, 1, 1), "Due");

    let look = &table.cells[0].look;
    assert!(matches!(look.fill.value, Fill::Solid(_)));
    assert_eq!(look.v_align.value, "middle");
    assert_eq!(look.inset.value, [1, 45_720, 91_440, 4]);
    let [top, right, bottom, left] = &look.borders;
    assert!(matches!(
        top.value,
        Line::Solid {
            width: 38_100,
            dash: None,
            ..
        }
    ));
    assert_eq!(right.value, Line::None);
    assert_eq!(
        (&right.from, &bottom.from),
        (&Source::Own, &Source::Default)
    );
    assert!(matches!(
        left.value,
        Line::Solid {
            width: 12_700,
            dash: Some("dash"),
            ..
        }
    ));
    assert_eq!(table.cells[1].look.inset.from, Source::Default);
}

#[test]
fn a_merged_table_keeps_its_cells() {
    let rows = [
        cell(r#"gridSpan="2" rowSpan="2""#, "one", "")
            + &cell(r#"hMerge="1" rowSpan="2""#, "under it", "")
            + &cell("", "c", ""),
        cell(r#"gridSpan="2" vMerge="1""#, "", "")
            + &cell(r#"hMerge="1" vMerge="1""#, "", "")
            + &cell("", "f", ""),
        // Spans past the grid end at its edge.
        cell("", "g", "")
            + &cell(r#"gridSpan="9" rowSpan="9""#, "h", "")
            + &cell(r#"hMerge="1""#, "", ""),
    ];
    let table = first_table(&one_slide(&table("", &[1, 1, 1], &rows)));

    let merges: Vec<_> = table
        .merges
        .iter()
        .map(|m| (m.row, m.col, m.rows, m.cols))
        .collect();
    assert_eq!(merges, [(0, 0, 2, 2), (2, 1, 1, 2)]);
    assert_eq!(words_of(&table, 0, 1), "under it");
    assert!(
        table
            .cells
            .iter()
            .any(|c| (c.row, c.col) == (0, 1) && c.covered)
    );
    assert_eq!(table.cells.len(), 9);
}

#[test]
fn a_table_of_another_style_is_counted_once() {
    let rows = [cell("", "a", RED) + &cell("", "b", "")];
    let plain = [
        table("", &[1, 1], &rows),
        table(&styled(NO_STYLE), &[1, 1], &rows),
        table(&styled(&NO_STYLE.to_lowercase()), &[1, 1], &rows),
    ];
    let (read, _) = read(&one_slide(&plain.concat()));
    assert!(read.dropped.is_empty(), "{:?}", read.dropped);

    let medium = styled("{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}");
    let source = one_slide(&table(&medium, &[1, 1], &rows));
    let (read, _) = read_support::read(&source);
    assert_eq!(dropped(&read), [("tableStyles", 1)]);
    let table = first_table(&source);
    assert!(matches!(table.cells[0].look.fill.value, Fill::Solid(_)));
    assert_eq!(table.cells[1].look.fill.from, Source::Default);
}

#[test]
fn what_a_table_cannot_hold_is_counted() {
    let diagonal = format!(r#"<a:lnTlToBr w="1">{RED}</a:lnTlToBr><a:cell3D/>"#);
    let turned = format!(
        "<a:tc><a:txBody><a:bodyPr/><a:p/></a:txBody><a:tcPr vert=\"vert\">{diagonal}</a:tcPr></a:tc>"
    );
    // One cell more than the grid has, and one diagonal that draws nothing.
    let rows = [turned + &cell("", "lost", "<a:lnBlToTr><a:noFill/></a:lnBlToTr>")];
    let linked = table("", &[1], &rows).replace(
        r#"name="Plan"/>"#,
        r#"name="Plan"><a:hlinkClick r:id="rId2"/></p:cNvPr>"#,
    );
    let empty = table("", &[], &rows);
    let mut pptx = Pptx::default();
    let rels = [Rel::External("hyperlink", "https://example.com/")];
    pptx.slide_with("", &(linked + &empty), "", &rels);
    let (read, deck) = read(&pptx.build());

    assert_eq!(slide(&deck, 0).page.elements.len(), 1);
    assert_eq!(
        dropped(&read),
        [
            ("actions", 1),
            ("effects", 1),
            ("other", 2),
            ("tables", 1),
            ("verticalText", 1)
        ]
    );
}

#[test]
fn a_table_over_a_limit_is_refused() {
    let too_large = |source: &[u8]| matches!(read_pptx(source), Err(OfficeError::PayloadTooLarge));
    let row = |cols: usize| "<a:tc/>".repeat(cols);
    let sized = |rows: usize, cols: usize| table("", &vec![1; cols], &vec![row(cols); rows]);
    assert!(read_pptx(&one_slide(&sized(75, 75))).is_ok());
    assert!(too_large(&one_slide(&sized(76, 1))));
    assert!(too_large(&one_slide(&sized(1, 76))));

    // 40,000 cells in the deck: eight tables of 5,625 are over it.
    let mut pptx = Pptx::default();
    for _ in 0..8 {
        pptx.slide(&sized(75, 75));
    }
    assert!(too_large(&pptx.build()));
}

fn merges(source: &[u8]) -> Vec<(usize, usize, usize, usize)> {
    let table = first_table(source);
    let merges = table.merges.iter();
    merges.map(|m| (m.row, m.col, m.rows, m.cols)).collect()
}

#[test]
fn rows_that_do_not_fill_the_grid_are_read() {
    let three = cell("", "b", "") + &cell("", "c", "") + &cell("", "d", "");
    let rows = [cell("", "a", ""), String::new(), three];
    let source = one_slide(&table("", &[1, 1, 1], &rows));
    let (read, _) = read(&source);

    assert!(read.dropped.is_empty(), "{:?}", read.dropped);
    let table = first_table(&source);
    assert_eq!((table.rows.len(), table.cells.len()), (3, 4));
    assert_eq!(words_of(&table, 2, 2), "d");
}

#[test]
fn a_span_of_any_number_stays_inside_the_grid() {
    let spanned = |span: &str| {
        let corner = format!(r#"gridSpan="{span}" rowSpan="{span}""#);
        let rows = [
            cell(&corner, "a", "") + &cell("", "b", ""),
            cell("", "c", "") + &cell("", "d", ""),
        ];
        merges(&one_slide(&table("", &[1, 1], &rows)))
    };
    for huge in ["9", "4294967296", "9223372036854775807"] {
        assert_eq!(spanned(huge), [(0, 0, 2, 2)], "{huge}");
    }
    for none in ["99999999999999999999", "-1", "0", "two", ""] {
        assert_eq!(spanned(none), [], "{none}");
    }
}

#[test]
fn a_merge_over_an_earlier_one_is_left_out_and_counted() {
    // The second merge of each pair takes a cell of the first.
    let rows = [
        cell("", "a", "") + &cell(r#"rowSpan="2""#, "b", ""),
        cell(r#"gridSpan="2""#, "c", "") + &cell(r#"vMerge="1""#, "", ""),
    ];
    let source = one_slide(&table("", &[1, 1], &rows));
    let (read, _) = read(&source);

    assert_eq!(dropped(&read), [("other", 1)]);
    assert_eq!(merges(&source), [(0, 1, 2, 1)]);
    assert_eq!(words_of(&first_table(&source), 1, 0), "c");
}

#[test]
fn the_text_of_a_cell_is_never_cut() {
    let of = |units: usize| one_slide(&table("", &[1], &[cell("", &"x".repeat(units), "")]));
    assert_eq!(words_of(&first_table(&of(32_767)), 0, 0).len(), 32_767);
    assert!(matches!(
        read_pptx(&of(32_768)),
        Err(OfficeError::PayloadTooLarge)
    ));
}

#[test]
fn a_cell_counts_what_a_box_counts() {
    let text = format!(
        r#"<a:p><a:pPr><a:buBlip><a:blip r:embed="rId9"/></a:buBlip></a:pPr>{}</a:p>"#,
        run(r#"cap="all""#, "loud")
    );
    let rows = [format!(
        "<a:tc><a:txBody><a:bodyPr/>{text}</a:txBody><a:tcPr/></a:tc>"
    )];
    let (read, _) = read(&one_slide(&table("", &[100], &rows)));

    assert_eq!(dropped(&read), [("images", 1), ("textEffects", 1)]);
}
