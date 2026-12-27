#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What an imported formula says is what the file says.

mod support;

use std::collections::HashMap;

use achilles_sheet_calc::{Value, to_a1};
use achilles_sheet_codec::CellContent;
use ironcalc::base::expressions::parser::{Node, Parser};
use ironcalc::base::expressions::types::CellReferenceRC;
use ironcalc::base::language::get_default_language;
use ironcalc::base::locale::get_default_locale;
use support::package::{Package, inline, relation, relationships, spreadsheet_type};
use support::{Imported, cell, number, pos};

const OPERATORS: [&str; 12] = [
    "+", "-", "*", "/", "^", "&", "=", "<>", "<", ">", "<=", ">=",
];

/// Every pair of operators, nested on each side and not at all, each plain, with a minus or a
/// percent on every operand and on the group. The operands are cells of the row.
fn formulas() -> Vec<Box<dyn Fn(u32) -> String>> {
    let mut found: Vec<Box<dyn Fn(u32) -> String>> = Vec::new();
    for first in OPERATORS {
        for second in OPERATORS {
            for (sign, after) in [("", ""), ("-", ""), ("", "%")] {
                found.push(Box::new(move |row| {
                    let [a, b, c] = ["A", "B", "C"].map(|col| format!("{sign}{col}{row}{after}"));
                    format!("({a}{first}{b}){second}{c}")
                }));
                found.push(Box::new(move |row| {
                    let [a, b, c] = ["A", "B", "C"].map(|col| format!("{sign}{col}{row}{after}"));
                    format!("{a}{first}({b}{second}{c})")
                }));
                found.push(Box::new(move |row| {
                    let [a, b, c] = ["A", "B", "C"].map(|col| format!("{sign}{col}{row}{after}"));
                    format!("{a}{first}{b}{second}{c}")
                }));
            }
            for (sign, after) in [("-", ""), ("", "%")] {
                found.push(Box::new(move |row| {
                    format!("{sign}(A{row}{first}B{row}){after}{second}C{row}")
                }));
                found.push(Box::new(move |row| {
                    format!("A{row}{first}{sign}(B{row}{second}C{row}){after}")
                }));
            }
        }
    }
    found
}

fn escaped(formula: &str) -> String {
    let formula = formula.replace('&', "&amp;");
    formula.replace('<', "&lt;").replace('>', "&gt;")
}

fn parsed(parser: &mut Parser<'_>, text: &str, row: u32) -> Node {
    let sheet = "Sheet1".to_owned();
    let row = i32::try_from(row).unwrap();
    let at = CellReferenceRC {
        sheet,
        row,
        column: 5,
    };
    parser.parse(&format!("({text})"), &at)
}

/// The formula in column E of `row`, as A1.
fn stored(out: &Imported, row: u32) -> String {
    let at = format!("E{row}");
    let Some(CellContent::Formula { formula, .. }) = cell(out.first(), &at) else {
        panic!("no formula in {at}");
    };
    let shown = to_a1(formula, &out.workbook.resolver(), 0);
    let shown = shown.strip_prefix('=');
    shown
        .unwrap_or_else(|| panic!("no formula in {at}: {formula}"))
        .to_owned()
}

fn every_tree_is_kept(rows: &str, expected: &HashMap<u32, String>) {
    let out = Package::rows(rows).import().unwrap();
    assert_eq!(out.dropped("formulas"), 0);
    let mut parser = Parser::new(
        vec!["Sheet1".to_owned()],
        Vec::new(),
        HashMap::new(),
        get_default_locale(),
        get_default_language(),
    );
    for (row, text) in expected {
        let shown = stored(&out, *row);
        let (kept, said) = (
            parsed(&mut parser, &shown, *row),
            parsed(&mut parser, text, *row),
        );
        assert_eq!(kept, said, "row {row}: {text} is stored as {shown}");
    }
}

#[test]
fn every_pair_of_operators_is_kept() {
    let (mut rows, mut expected) = (String::new(), HashMap::new());
    for (row, formula) in (1..).zip(formulas()) {
        let text = formula(row);
        rows += &format!(
            r#"<row r="{row}"><c r="E{row}"><f>{}</f></c></row>"#,
            escaped(&text)
        );
        expected.insert(row, text);
    }
    every_tree_is_kept(&rows, &expected);
}

#[test]
fn every_pair_of_operators_is_kept_in_a_shared_formula() {
    let (mut rows, mut expected) = (String::new(), HashMap::new());
    for (group, formula) in (0..).zip(formulas()) {
        let (first, next) = (2 * group + 1, 2 * group + 2);
        let text = formula(first);
        rows += &format!(
            concat!(
                r#"<row r="{first}"><c r="E{first}">"#,
                r#"<f t="shared" ref="E{first}:E{next}" si="{group}">{text}</f></c></row>"#,
                r#"<row r="{next}"><c r="E{next}"><f t="shared" si="{group}"/></c></row>"#,
            ),
            first = first,
            next = next,
            group = group,
            text = escaped(&text)
        );
        expected.insert(first, text);
        expected.insert(next, formula(next));
    }
    every_tree_is_kept(&rows, &expected);
}

/// The value our engine gives each cell of column E is the one the file holds.
fn gives_the_values(package: Package, values: &[Value]) {
    let out = package.import().unwrap();
    assert_eq!(out.dropped("formulas"), 0);
    for (row, value) in (1..).zip(values) {
        assert_eq!(out.value(0, &format!("E{row}")), *value, "E{row}");
    }
}

#[test]
fn a_formula_gives_the_value_the_file_holds() {
    let formulas = [
        ("(A1&amp;B1)*1", "n", "12"),
        ("(A1+B1)%", "n", "0.03"),
        (r#"SUMPRODUCT((A1:A3="x")*(B1:B3))"#, "n", "5"),
        ("A1+&#10; B1", "n", "3"),
        ("_xlfn.XLOOKUP(3,A1:A3,B1:B3)", "n", "4"),
        ("SUM(Table1[a])", "n", "4"),
    ];
    let mut rows = String::new();
    for (row, (formula, kind, value)) in (1..).zip(formulas) {
        let operands = match row {
            1 => r#"<c r="A1"><v>1</v></c><c r="B1"><v>2</v></c>"#.to_owned(),
            2 => r#"<c r="A2"><v>3</v></c><c r="B2"><v>4</v></c>"#.to_owned(),
            3 => inline("A3", "x") + r#"<c r="B3"><v>5</v></c>"#,
            // The table of the last formula: its header, then its two numbers.
            4 => inline("A4", "a"),
            5 => r#"<c r="A5"><v>1</v></c>"#.to_owned(),
            _ => r#"<c r="A6"><v>3</v></c>"#.to_owned(),
        };
        rows += &format!(
            r#"<row r="{row}">{operands}<c r="E{row}" t="{kind}"><f>{formula}</f><v>{value}</v></c></row>"#
        );
    }
    let table = concat!(
        r#"<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" "#,
        r#"name="Table1" displayName="Table1" ref="A4:A6"><tableColumns count="1">"#,
        r#"<tableColumn id="1" name="a"/></tableColumns></table>"#,
    );
    let package = Package::rows(&rows)
        .typed("xl/tables/table1.xml", &spreadsheet_type("table"))
        .set(
            "xl/worksheets/_rels/sheet1.xml.rels",
            relationships(&relation("rId1", "table", "../tables/table1.xml")),
        )
        .set("xl/tables/table1.xml", table);
    let values = [12.0, 0.03, 5.0, 3.0, 4.0, 4.0].map(Value::Number);
    gives_the_values(package, &values);
}

#[test]
fn a_range_name_gives_one_value_where_a_cell_takes_one() {
    let rows = concat!(
        r#"<row r="1"><c r="A1"><v>10</v></c></row>"#,
        r#"<row r="2"><c r="A2"><v>20</v></c><c r="B2"><v>2</v></c>"#,
        r#"<c r="C2"><f>B2*Prices</f><v>40</v></c>"#,
        r#"<c r="D2"><f>SUM(Prices)</f><v>60</v></c></row>"#,
        r#"<row r="3"><c r="A3"><v>30</v></c></row>"#,
    );
    let names = concat!(
        r#"<definedName name="Prices">Sheet1!$A$1:$A$3</definedName>"#,
        r#"<definedName name="Total">SUM(Sheet1!$A$1,Sheet1!$A$2)</definedName>"#,
        r#"<definedName name="Both">Sheet1!$A$1,Sheet1!$A$2</definedName>"#,
    );
    let out = Package::rows(rows).names(names).import().unwrap();
    assert_eq!(out.value(0, "C2"), Value::Number(40.0));
    assert_eq!(out.value(0, "D2"), Value::Number(60.0));
    assert_eq!(cell(out.first(), "C3"), None);
    // A name of two areas is one a document does not hold.
    assert_eq!(out.dropped("definedNames"), 1);
    assert_eq!(out.dropped("formulas"), 0);
    let kept: Vec<&str> = out.workbook.names.iter().map(|one| &*one.name).collect();
    assert_eq!(kept, ["Prices", "Total"]);
}

#[test]
fn the_cells_an_array_formula_fills_keep_their_values_without_it() {
    let rows = concat!(
        r#"<row r="1"><c r="A1"><f t="array" ref="A1:A3">[1]Sheet1!A1:A3</f><v>1</v></c></row>"#,
        r#"<row r="2"><c r="A2"><v>2</v></c></row>"#,
        r#"<row r="3"><c r="A3" t="str"><v>three</v></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    let kept = ["A1", "A2", "A3"].map(|at| out.first().cells.get(&pos(at)).cloned());
    let three = support::text("three");
    assert_eq!(kept, [Some(number(1.0)), Some(number(2.0)), Some(three)]);
    assert_eq!(out.dropped("formulas"), 1);
}

#[test]
fn each_cell_that_lost_its_formula_is_counted() {
    let rows = concat!(
        r#"<row r="1"><c r="A1"><f t="shared" ref="A1:A2" si="0">BDP(B1)</f><v>1</v></c>"#,
        r#"<c r="B1"><f>B1:B1 C:C</f><v>2</v></c><c r="C1"><f>1+1</f><v>2</v></c></row>"#,
        r#"<row r="2"><c r="A2"><f t="shared" si="0"/><v>3</v></c></row>"#,
    );
    let out = Package::new(&[("Sheet1", &format!("<sheetData>{rows}</sheetData>"))]);
    let out = out.import().unwrap();
    assert_eq!(out.dropped("formulas"), 3);
    assert_eq!(cell(out.first(), "A2"), Some(&number(3.0)));
    assert_eq!(out.value(0, "C1"), Value::Number(2.0));
}

#[test]
fn an_element_inside_a_formula_leaves_its_text_whole() {
    let rows = r#"<row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1<x/>*2</f><v>2</v></c></row>"#;
    let out = Package::new(&[("Sheet1", &format!("<sheetData>{rows}</sheetData>"))]);
    let out = out.import().unwrap();
    assert_eq!(out.value(0, "B1"), Value::Number(2.0));
}
