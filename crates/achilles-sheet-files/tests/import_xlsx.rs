#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! XLSX into a sheet document.

mod support;

use achilles_office::OfficeError;
use achilles_sheet_calc::Value;
use achilles_sheet_codec::{CellContent, SheetState};
use support::package::*;
use support::*;

// ---- Files saved by real programs

#[test]
fn a_budget_saved_by_libreoffice() {
    let out = fixture("budget-libreoffice.xlsx");
    let budget = out.sheet("Budget");
    assert_eq!(cell(budget, "B3"), Some(&number(46392.0)));
    assert_eq!(
        out.style(budget, "B3").num_fmt.as_deref(),
        Some("yyyy\\-mm\\-dd")
    );
    assert_eq!(out.style(budget, "D3").num_fmt.as_deref(), Some("0.0%"));
    assert_eq!(out.value(0, "C6"), Value::Number(4475.5));
    assert_eq!(out.value(0, "D4"), Value::Number(180.5 / 4475.5));
    assert!(out.style(budget, "A1").bold);
    assert_eq!(out.style(budget, "A1").font.as_deref(), Some("Cambria"));
    assert_eq!(budget.frozen_rows, 2);
    assert_eq!(budget.merges.len(), 1);
    assert_eq!(out.sheet("Travel").merges.len(), 1);
    assert_eq!(budget.col_props["c1"].size, Some(168.0));
    assert!(matches!(
        cell(out.sheet("Travel"), "B5"),
        Some(CellContent::Formula { .. })
    ));
}

#[test]
fn dates_of_a_1904_workbook_move_to_the_1900_calendar() {
    let out = fixture("leave-1904.xlsx");
    let sheet = out.first();
    let dates: Vec<f64> = sheet
        .cells
        .iter()
        .filter(|(at, _)| out.style_at(sheet, **at).num_fmt.is_some())
        .filter_map(|(_, content)| match content {
            CellContent::Number(n) => Some(*n),
            _ => None,
        })
        .collect();
    // 2027-04-12 13:30 among them, and no date before 2027.
    assert!(
        dates.iter().any(|n| (n - 46489.5625).abs() < 1e-9),
        "{dates:?}"
    );
    assert!(dates.iter().all(|n| *n > 46000.0), "{dates:?}");
    // A number without a date format stays.
    assert!(sheet.cells.values().any(|c| *c == number(45000.0)));
    assert_eq!(out.value(0, "D2"), Value::Number(5.0));
}

#[test]
fn what_a_document_does_not_hold_is_counted() {
    let out = fixture("review-notes.xlsx");
    let sheet = out.first();
    assert_eq!(
        cell(sheet, "C2"),
        Some(&text("Needs a second pass by Friday"))
    );
    assert_eq!(cell(sheet, "B3"), Some(&number(94.0)));
    for (feature, count) in [
        ("conditionalFormats", 1),
        ("dataValidations", 1),
        ("hyperlinks", 1),
        ("comments", 1),
        ("filters", 1),
        ("richText", 1),
    ] {
        assert_eq!(out.dropped(feature), count, "{feature}");
    }
}

#[test]
fn iso_dates_and_built_in_formats_of_openpyxl() {
    let out = fixture("formats-openpyxl.xlsx");
    let sheet = out.first();
    // 2027-02-28, 2027-03-31 and 08:30.
    assert_eq!(cell(sheet, "A1"), Some(&number(46446.0)));
    assert_eq!(cell(sheet, "A2"), Some(&number(46477.0)));
    assert_eq!(cell(sheet, "A6"), Some(&number(8.5 / 24.0)));
    for (at, code) in [
        ("A1", "mm-dd-yy"),
        ("A2", "d-mmm-yy"),
        ("A3", "0.00%"),
        ("A4", "#,##0.00"),
        ("A6", "h:mm"),
    ] {
        assert_eq!(out.style(sheet, at).num_fmt.as_deref(), Some(code), "{at}");
    }
}

// ---- One rule each

#[test]
fn what_is_left_out_is_named_and_counted() {
    let table = concat!(
        r#"<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" "#,
        r#"name="Orders" displayName="Orders" ref="A1:B2"><tableColumns count="2">"#,
        r#"<tableColumn id="1" name="Item"/><tableColumn id="2" name="Qty"/></tableColumns>"#,
        r#"<tableStyleInfo name="TableStyleMedium2" showRowStripes="1"/></table>"#,
    );
    let body = concat!(
        r#"<sheetData><row r="1" outlineLevel="1"><c r="A1" s="4"><v>1</v></c></row></sheetData>"#,
        r#"<sheetProtection sheet="1"/><hyperlinks><hyperlink ref="A1" location="A2"/></hyperlinks>"#,
        r#"<pageSetup orientation="landscape"/>"#,
    );
    let out = Package::new(&[("Sheet1", body)])
        .typed(
            "xl/charts/chart1.xml",
            "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
        )
        .set("xl/charts/chart1.xml", "<c/>")
        .set("xl/media/image1.png", "png")
        .typed(
            "xl/pivotTables/pivotTable1.xml",
            &spreadsheet_type("pivotTable"),
        )
        .set("xl/pivotTables/pivotTable1.xml", "<p/>")
        .typed(
            "xl/externalLinks/externalLink1.xml",
            &spreadsheet_type("externalLink"),
        )
        .set("xl/externalLinks/externalLink1.xml", "<e/>")
        .typed("xl/tables/table1.xml", &spreadsheet_type("table"))
        .set("xl/tables/table1.xml", table)
        .set(
            "xl/worksheets/_rels/sheet1.xml.rels",
            relationships(&relation("rId1", "table", "../tables/table1.xml")),
        )
        .import()
        .unwrap();
    for feature in [
        "charts",
        "images",
        "pivotTables",
        "externalLinks",
        "tables",
        "protection",
        "hyperlinks",
        "pageSetup",
        "grouping",
        "styles",
    ] {
        assert_eq!(out.dropped(feature), 1, "{feature}");
    }
    assert_eq!(
        out.style(out.first(), "A1")
            .border
            .unwrap()
            .left
            .unwrap()
            .style,
        "thin"
    );
}

#[test]
fn a_workbook_without_styles_reads() {
    let mut package = Package::rows(r#"<row r="1"><c r="A1"><v>3</v></c></row>"#);
    package.0.retain(|(name, _)| name != "xl/styles.xml");
    let package = package.replace(WORKBOOK_RELS, &relation("rIdS", "styles", "styles.xml"), "");
    let out = package.import().unwrap();
    assert_eq!(cell(out.first(), "A1"), Some(&number(3.0)));
}

#[test]
fn text_that_starts_like_a_formula_stays_text() {
    let rows = format!(
        r#"<row r="1">{}{}<c r="C1"><v>1e400</v></c></row>"#,
        inline("A1", "=1+1"),
        inline("B1", "'quoted"),
    );
    let out = Package::rows(&rows).import().unwrap();
    assert_eq!(cell(out.first(), "A1"), Some(&text("=1+1")));
    assert_eq!(cell(out.first(), "B1"), Some(&text("'quoted")));
    assert_eq!(cell(out.first(), "C1"), Some(&text("1e400")));
}

#[test]
fn a_font_with_b_val_0_is_not_bold() {
    let out = Package::rows(
        r#"<row r="1"><c r="A1" s="2"><v>1</v></c><c r="B1" s="3"><v>1</v></c></row>"#,
    )
    .import()
    .unwrap();
    assert!(!out.style(out.first(), "A1").bold);
    assert!(out.style(out.first(), "B1").bold);
}

#[test]
fn cells_an_array_formula_fills_are_not_written() {
    let rows = concat!(
        r#"<row r="1"><c r="A1"><v>2</v></c><c r="B1"><f t="array" ref="B1:B2">A1:A2*10</f><v>20</v></c></row>"#,
        r#"<row r="2"><c r="A2"><v>3</v></c><c r="B2"><v>30</v></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    assert!(matches!(
        cell(out.first(), "B1"),
        Some(CellContent::Array { .. })
    ));
    assert_eq!(cell(out.first(), "B2"), None);
    assert_eq!(out.value(0, "B2"), Value::Number(30.0));
}

#[test]
fn shared_formulas_move_with_their_cell() {
    let rows = concat!(
        r#"<row r="1"><c r="A1"><v>1</v></c><c r="B1"><f t="shared" ref="B1:B2" si="0">A1*2</f><v>2</v></c></row>"#,
        r#"<row r="2"><c r="A2"><v>5</v></c><c r="B2"><f t="shared" si="0"/><v>10</v></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    assert_eq!(out.value(0, "B2"), Value::Number(10.0));
    assert_eq!(out.dropped("formulas"), 0);
}

#[test]
fn the_axis_ends_at_content_and_a_far_reference_is_lost() {
    let body = concat!(
        r#"<cols><col min="1" max="16384" style="3"/></cols>"#,
        r#"<sheetData><row r="1"><c r="A1"><f>XFD1048576+1</f><v>1</v></c></row>"#,
        r#"<row r="1500"><c r="AB1500"><v>1</v></c></row>"#,
        r#"<row r="90000"><c r="ZZ90000" s="3"/></row></sheetData>"#,
    );
    let out = Package::new(&[("Sheet1", body)]).import().unwrap();
    let sheet = out.first();
    assert_eq!((sheet.rows.len(), sheet.cols.len()), (1_500, 28));
    let Some(CellContent::Formula { formula }) = cell(sheet, "A1") else {
        panic!("no formula");
    };
    // A reference past the end of the sheet keeps its place.
    assert_eq!(formula, "=`#1048576,#16384`+1");
}

#[test]
fn content_past_the_axis_limit_is_refused() {
    let out = Package::rows(r#"<row r="200001"><c r="A200001"><v>1</v></c></row>"#).import();
    assert_eq!(out.err(), Some(OfficeError::PayloadTooLarge));
}

#[test]
fn sheet_names_the_document_refuses_are_changed() {
    let out = Package::new(&[
        ("Plans ` for the whole of next year 2027", "<sheetData/>"),
        ("a`b", "<sheetData/>"),
        (
            "a b",
            "<sheetData><row r=\"1\"><c r=\"A1\"><f>'a`b'!A2</f></c></row></sheetData>",
        ),
    ])
    .replace(
        "xl/workbook.xml",
        r#"name="a b""#,
        r#"name="a b" state="veryHidden""#,
    )
    .import()
    .unwrap();
    let names: Vec<&str> = out
        .workbook
        .sheets
        .iter()
        .map(|s| s.name.as_str())
        .collect();
    assert_eq!(names, ["Plans   for the whole of next y", "a b", "a b (2)"]);
    assert_eq!(out.workbook.sheets[2].state, SheetState::Hidden);
    assert_eq!(out.value(2, "A1"), Value::Number(0.0));
}

#[test]
fn defined_names_are_kept_for_their_sheet() {
    let out = Package::rows(
        r#"<row r="1"><c r="A1"><v>7</v></c><c r="B1"><f>Rate*2</f></c></row>"#,
    )
    .names(concat!(
        r#"<definedName name="Rate">Sheet1!$A$1</definedName>"#,
        r#"<definedName name="Local" localSheetId="0">5</definedName>"#,
        r#"<definedName name="_xlnm.Print_Area" localSheetId="0">Sheet1!$A$1</definedName>"#,
    ))
    .import()
    .unwrap();
    assert_eq!(out.workbook.names.len(), 2);
    assert_eq!(out.value(0, "B1"), Value::Number(14.0));
    assert_eq!(out.dropped("pageSetup"), 1);
}
