#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A formula stays one only where each name in it gives the value it gives in the file.

mod support;

use achilles_sheet_calc::Value;
use achilles_sheet_codec::CellContent;
use support::package::{Package, WORKBOOK, inline, relation, relationships, spreadsheet_type};
use support::{Imported, cell, number};

const NAMES: &str = concat!(
    r#"<definedName name="TaxRate">0.21</definedName>"#,
    r#"<definedName name="Both">Sheet1!$A$1,Sheet1!$A$2</definedName>"#,
    r#"<definedName name="There" localSheetId="1">Other!$A$1</definedName>"#,
    r#"<definedName name="One">Sheet1!$A$1</definedName>"#,
    r#"<definedName name="Mine">Sheet1!$A$1</definedName>"#,
    r#"<definedName name="Mine" localSheetId="0">Sheet1!$A$2</definedName>"#,
    r#"<definedName name="Lost">Sheet1!$A$1</definedName>"#,
    r#"<definedName name="Lost" localSheetId="0">Sheet1!$A$2,Sheet1!$A$1</definedName>"#,
    r#"<definedName name="Left">Sheet1!A1</definedName>"#,
    r#"<definedName name="Column">Sheet1!$A:$A</definedName>"#,
);

/// `A1` is 100 and `A2` is 7; `B3` is the formula with the value the file has for it.
fn import(formula: &str, value: f64) -> Imported {
    let rows = format!(
        concat!(
            r#"<sheetData><row r="1"><c r="A1"><v>100</v></c></row>"#,
            r#"<row r="2"><c r="A2"><v>7</v></c></row>"#,
            r#"<row r="3"><c r="B3"><f>{}</f><v>{}</v></c></row></sheetData>"#,
        ),
        formula, value
    );
    let names = format!("</sheets><definedNames>{NAMES}</definedNames>");
    Package::new(&[("Sheet1", &rows), ("Other", "<sheetData/>")])
        .replace(WORKBOOK, "</sheets>", &names)
        .import()
        .unwrap()
}

#[test]
fn a_formula_with_a_name_that_gives_nothing_keeps_the_value_of_the_file() {
    for (formula, value) in [
        ("SUM(Sheet1:Other!A1)", 100.0),
        ("SUM(Both)", 107.0),
        ("SUM(_xleta.SUM)", 5.0),
        ("A1*TaxRate", 21.0),
        ("There+1", 1.0),
        ("Lost+1", 108.0),
        ("Left+1", 101.0),
        ("_xlfn.LET(_xlpm.TaxRate,2,_xlpm.TaxRate*3)", 6.0),
        ("_xlfn.LET(_xlpm.One,2,_xlpm.One*3)", 6.0),
        ("_xlfn.LAMBDA(_xlpm.TaxRate,_xlpm.TaxRate)(3)+TaxRate", 3.21),
        (
            "_xlfn.LAMBDA(_xlpm.One,_xlpm.One(1))(_xlfn.LAMBDA(_xlpm.y,_xlpm.y))",
            1.0,
        ),
    ] {
        let out = import(formula, value);
        assert_eq!(cell(out.first(), "B3"), Some(&number(value)), "{formula}");
        assert_eq!(out.dropped("formulas"), 1, "{formula}");
    }
}

#[test]
fn a_formula_with_a_name_of_fixed_cells_stays() {
    for (formula, value) in [("One+1", 101.0), ("Mine+1", 8.0), ("SUM(Column)", 107.0)] {
        let out = import(formula, value);
        let stored = cell(out.first(), "B3");
        assert!(
            matches!(stored, Some(CellContent::Formula { .. })),
            "{formula}: {stored:?}"
        );
        assert_eq!(out.value(0, "B3"), Value::Number(value), "{formula}");
        assert_eq!(out.dropped("formulas"), 0, "{formula}");
    }
}

#[test]
fn a_name_of_a_table_column_stays_where_a_range_is_taken() {
    let rows = format!(
        concat!(
            r#"<row r="1">{}{}</row>"#,
            r#"<row r="2"><c r="A2"><v>20</v></c><c r="B2"><v>2</v></c>"#,
            r#"<c r="C2"><f>SUM(Prices)</f><v>50</v></c>"#,
            r#"<c r="D2"><f>_xlfn.LAMBDA(_xlpm.p,B2*_xlpm.p)(Prices)</f><v>40</v></c></row>"#,
            r#"<row r="3"><c r="A3"><v>30</v></c><c r="B3"><v>3</v></c>"#,
            r#"<c r="C3"><f>SUMPRODUCT(Prices,Counts)</f><v>130</v></c></row>"#,
        ),
        inline("A1", "Price"),
        inline("B1", "Count")
    );
    let table = concat!(
        r#"<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" "#,
        r#"name="Table1" displayName="Table1" ref="A1:B3"><tableColumns count="2">"#,
        r#"<tableColumn id="1" name="Price"/><tableColumn id="2" name="Count"/>"#,
        r#"</tableColumns></table>"#,
    );
    let out = Package::rows(&rows)
        .typed("xl/tables/table1.xml", &spreadsheet_type("table"))
        .set(
            "xl/worksheets/_rels/sheet1.xml.rels",
            relationships(&relation("rId1", "table", "../tables/table1.xml")),
        )
        .set("xl/tables/table1.xml", table)
        .names(concat!(
            r#"<definedName name="Prices">Table1[Price]</definedName>"#,
            r#"<definedName name="Counts">Table1[Count]</definedName>"#,
        ))
        .import()
        .unwrap();
    for (at, value) in [("C2", 50.0), ("C3", 130.0)] {
        let stored = cell(out.first(), at);
        assert!(
            matches!(stored, Some(CellContent::Formula { .. })),
            "{at}: {stored:?}"
        );
        assert_eq!(out.value(0, at), Value::Number(value), "{at}");
    }
    assert_eq!(cell(out.first(), "D2"), Some(&number(40.0)));
    assert_eq!(out.dropped("formulas"), 1);
}

#[test]
fn a_name_keeps_its_text_whether_or_not_it_gives_a_value() {
    let out = import("1", 1.0);
    let names = &out.workbook.names;
    for kept in ["TaxRate", "Left", "One"] {
        assert!(names.iter().any(|one| one.name == kept), "{kept}");
    }
}

#[test]
fn defined_names_stop_at_the_limit_on_looked_up_names() {
    let mut package = Package::rows("");
    let mut relations = String::new();
    for number in 0..20_u8 {
        let column = char::from(b'A' + number);
        let name = format!("T{number:02}{}", "x".repeat(250));
        let table = format!(
            concat!(
                r#"<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" "#,
                r#"id="{}" name="{name}" displayName="{name}" ref="{column}1:{column}2">"#,
                r#"<tableColumns count="1"><tableColumn id="1" name="a"/></tableColumns></table>"#,
            ),
            u32::from(number) + 1,
            name = name,
            column = column
        );
        let part = format!("xl/tables/table{number}.xml");
        let target = format!("../tables/table{number}.xml");
        relations += &relation(&format!("rId{number}"), "table", &target);
        package = package
            .typed(&part, &spreadsheet_type("table"))
            .set(&part, table);
    }
    let text = vec!["x"; 500].join("+");
    let names: String = (0..2_000)
        .map(|n| format!(r#"<definedName name="name_{n}">{text}</definedName>"#))
        .collect();
    // Padding, so that the test meets this limit and not another one.
    let mut seed = 1_u32;
    let padding: String = (0..200_000)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            char::from(b'a' + u8::try_from(seed % 26).unwrap())
        })
        .collect();
    let out = package
        .set(
            "xl/worksheets/_rels/sheet1.xml.rels",
            relationships(&relations),
        )
        .set("docProps/pad.bin", padding)
        .names(&names)
        .import()
        .unwrap();
    let dropped = out.dropped("definedNames");
    assert!((100..200).contains(&dropped), "{dropped}");
    assert_eq!(out.workbook.names.len() as u64 + dropped, 2_000);
}
