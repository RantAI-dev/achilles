#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What an XLSX file says in ways the importer under the reader would lose or misread.

mod support;

use achilles_sheet_codec::{CellContent, SheetState};
use support::package::*;
use support::*;

const STYLES_PART: &str = "xl/styles.xml";

/// A style sheet with these fonts and fills, one cell format for each after the plain one.
fn styled(rows: &str, fonts: &[&str], fills: &[&str]) -> Package {
    let listed = |name: &str, of: &[&str]| -> String {
        let items: String = of
            .iter()
            .map(|one| format!("<{name}>{one}</{name}>"))
            .collect();
        format!("<{name}s>{items}</{name}s>")
    };
    let plain = r#"<sz val="11"/><name val="Calibri"/>"#;
    let all_fonts: Vec<&str> = std::iter::once(plain)
        .chain(fonts.iter().copied())
        .collect();
    let all_fills: Vec<&str> = std::iter::once("").chain(fills.iter().copied()).collect();
    let formats: String = (1..=fonts.len())
        .map(|n| format!(r#"<xf fontId="{n}"/>"#))
        .chain((1..=fills.len()).map(|n| format!(r#"<xf fillId="{n}"/>"#)))
        .collect();
    let sheet = format!(
        concat!(
            "<styleSheet>{}{}<borders><border/></borders>",
            "<cellStyleXfs><xf/></cellStyleXfs><cellXfs><xf/>{}</cellXfs>",
            r#"<cellStyles><cellStyle name="Normal" xfId="0"/></cellStyles></styleSheet>"#,
        ),
        listed("font", &all_fonts),
        listed("fill", &all_fills),
        formats,
    );
    Package::rows(rows).set(STYLES_PART, sheet)
}

/// One row with a number in each of these columns, the first cell format on the first.
fn numbered(columns: &str) -> String {
    let cells: String = columns
        .chars()
        .zip(1..)
        .map(|(col, format)| format!(r#"<c r="{col}1" s="{format}"><v>1</v></c>"#))
        .collect();
    format!(r#"<row r="1">{cells}</row>"#)
}

#[test]
fn the_reading_of_a_word_is_not_part_of_it() {
    let word = r#"<t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh><phoneticPr fontId="1"/>"#;
    let rows = format!(
        r#"<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is>{word}</is></c></row>"#
    );
    let out = Package::rows(&rows).strings(&[word]).import().unwrap();
    for at in ["A1", "B1"] {
        assert_eq!(cell(out.first(), at), Some(&text("東京")), "{at}");
    }
    assert_eq!(out.dropped("richText"), 0);
}

#[test]
fn a_pattern_does_not_become_a_solid_fill() {
    let fills = [
        r#"<patternFill patternType="none"><fgColor rgb="FFFF0000"/></patternFill>"#,
        r#"<patternFill patternType="gray125"><fgColor rgb="FF000000"/><bgColor rgb="FFFFFF00"/></patternFill>"#,
        r#"<patternFill patternType="lightUp"><fgColor rgb="FF000000"/></patternFill>"#,
        r#"<patternFill patternType="darkGrid"><fgColor rgb="FF000000"/><bgColor indexed="65"/></patternFill>"#,
        r#"<patternFill patternType="solid"><fgColor rgb="FF00FF00"/><bgColor indexed="64"/></patternFill>"#,
        // Every workbook of the best known program holds this one, with no colour to lose.
        r#"<patternFill patternType="gray125"/>"#,
    ];
    let out = styled(&numbered("ABCDEF"), &[], &fills).import().unwrap();
    let fill = |at: &str| out.style(out.first(), at).fill;
    assert_eq!(fill("A1"), None);
    assert_eq!(fill("B1").as_deref(), Some("#FFFF00"));
    assert_eq!(fill("C1"), None);
    assert_eq!(fill("D1"), None);
    assert_eq!(fill("E1").as_deref(), Some("#00FF00"));
    assert_eq!(out.dropped("styles"), 3);
}

#[test]
fn a_font_size_with_a_fraction_is_rounded() {
    let fonts = [
        r#"<sz val="8.5"/><name val="Calibri"/>"#,
        r#"<sz val="10.0"/><name val="Calibri"/>"#,
        r#"<vertAlign val="superscript"/><sz val="11"/><name val="Calibri"/>"#,
    ];
    let out = styled(&numbered("ABC"), &fonts, &[]).import().unwrap();
    assert_eq!(out.style(out.first(), "A1").size, Some(9.0));
    assert_eq!(out.style(out.first(), "B1").size, Some(10.0));
    // The rounded size and the raised text.
    assert_eq!(out.dropped("styles"), 2);
}

#[test]
fn a_date_that_cannot_be_read_stays_text() {
    let bad = [
        "2027-02-31",
        "2027-02-29",
        "NaN",
        "inf",
        "soon",
        "1800-01-01",
        "2027-01-01T25:00",
        "2027-01-01T-1:00",
        "2027-01-01T08:61:00",
        "2027-01-01T08:00:NaN",
        "2027-01-01T08:00:00+07:00",
        "08:00:00:00",
    ];
    let good = [
        ("2027-04-12T13:30:00Z", 46489.5625),
        ("2028-02-29", 46812.0),
        ("06:00", 0.25),
        ("12:00:00.000", 0.5),
    ];
    let cells: String = bad
        .iter()
        .chain(good.iter().map(|(value, _)| value))
        .zip(1..)
        .map(|(value, row)| {
            format!(r#"<row r="{row}"><c r="A{row}" t="d"><v>{value}</v></c></row>"#)
        })
        .collect();
    let out = Package::rows(&cells).import().unwrap();
    for (value, row) in bad.into_iter().zip(1..) {
        assert_eq!(
            cell(out.first(), &format!("A{row}")),
            Some(&text(value)),
            "{value}"
        );
    }
    for ((value, serial), row) in good.into_iter().zip(bad.len() + 1..) {
        assert_eq!(
            cell(out.first(), &format!("A{row}")),
            Some(&number(serial)),
            "{value}"
        );
    }
}

#[test]
fn the_preview_picture_of_a_package_is_no_image_left_out() {
    let thumbnail = concat!(
        r#"<Relationship Id="rId2" Target="docProps/thumbnail.jpeg" "#,
        r#"Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"/>"#,
        "</Relationships>",
    );
    let package = Package::rows(r#"<row r="1"><c r="A1"><v>1</v></c></row>"#)
        .set("docProps/thumbnail.jpeg", "jpeg")
        .typed("docProps/thumbnail.jpeg", "image/jpeg")
        .replace(ROOT_RELS, "</Relationships>", thumbnail);
    assert_eq!(package.import().unwrap().dropped("images"), 0);
    let with_a_picture = package.set("xl/media/a.png", "png");
    assert_eq!(with_a_picture.import().unwrap().dropped("images"), 1);
}

#[test]
fn rows_and_cells_without_a_place_follow_the_one_before() {
    let rows = concat!(
        r#"<row><c><v>1</v></c><c t="str"><v>b</v></c><c s="3"/><c><v>4</v></c></row>"#,
        r#"<row r="5"><c r="C5"><v>5</v></c><c><v>6</v></c></row>"#,
        r#"<row><c><v>7</v></c></row>"#,
        r#"<row ht="30" customHeight="1"/>"#,
        r#"<row><c r="B10"><v>8</v></c><c><v>9</v></c></row>"#,
        r#"<row><c><v>10</v></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    let sheet = out.first();
    for (at, value) in [
        ("A1", 1.0),
        ("D1", 4.0),
        ("C5", 5.0),
        ("D5", 6.0),
        ("A6", 7.0),
        ("B10", 8.0),
        ("C10", 9.0),
        ("A11", 10.0),
    ] {
        assert_eq!(cell(sheet, at), Some(&number(value)), "{at}");
    }
    assert_eq!(cell(sheet, "B1"), Some(&text("b")));
    let seventh = sheet.row_props.get(&sheet.rows[6].id.to_string());
    assert_eq!(seventh.and_then(|props| props.size), Some(40.0));
}

#[test]
fn a_formula_is_kept_whatever_type_its_cell_claims() {
    let rows = concat!(
        r#"<row r="1"><c r="A1" t="s"><f>1+1</f><v>0</v></c>"#,
        r#"<c r="B1" t="inlineStr"><f>2+2</f><is><t>four</t></is></c></row>"#,
    );
    let out = Package::rows(rows).import().unwrap();
    for at in ["A1", "B1"] {
        assert!(
            matches!(cell(out.first(), at), Some(CellContent::Formula { .. })),
            "{at}"
        );
    }
    assert_eq!(out.dropped("formulas"), 0);
}

#[test]
fn one_sheet_is_always_shown() {
    let out = Package::new(&[("a", "<sheetData/>"), ("b", "<sheetData/>")])
        .replace(WORKBOOK, r#"name="a""#, r#"name="a" state="hidden""#)
        .replace(WORKBOOK, r#"name="b""#, r#"name="b" state="veryHidden""#)
        .import()
        .unwrap();
    let states: Vec<_> = out.workbook.sheets.iter().map(|s| s.state).collect();
    assert_eq!(states, [SheetState::Visible, SheetState::Hidden]);
}

#[test]
fn shapes_and_sparklines_are_counted() {
    let body = concat!(
        r#"<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>"#,
        r#"<extLst><ext><x14:sparklineGroups xmlns:x14="urn:x14"><x14:sparklineGroup>"#,
        r#"<x14:sparklines><x14:sparkline/><x14:sparkline/></x14:sparklines>"#,
        r#"</x14:sparklineGroup></x14:sparklineGroups></ext></extLst>"#,
    );
    let drawing = concat!(
        r#"<xdr:wsDr xmlns:xdr="urn:xdr">"#,
        "<xdr:twoCellAnchor><xdr:sp/></xdr:twoCellAnchor>",
        "<xdr:oneCellAnchor><xdr:sp/></xdr:oneCellAnchor></xdr:wsDr>",
    );
    let rels = "xl/worksheets/_rels/sheet1.xml.rels";
    let related = relationships(&relation("rId1", "drawing", "../drawings/drawing1.xml"));
    let package = Package::new(&[("Sheet1", body)]).set(rels, related);
    let out = package.import().unwrap();
    // A drawing the file does not hold is nothing to count.
    assert_eq!(out.dropped("shapes"), 0);
    assert_eq!(out.dropped("sparklines"), 2);

    let out = package
        .set("xl/drawings/drawing1.xml", drawing)
        .import()
        .unwrap();
    assert_eq!(out.dropped("shapes"), 2);
}

#[test]
fn a_picture_on_a_sheet_is_left_out_and_counted() {
    let body = concat!(
        r#"<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>"#,
        r#"<drawing r:id="rId1"/>"#,
    );
    let drawing = concat!(
        r#"<xdr:wsDr xmlns:xdr="urn:xdr"><xdr:twoCellAnchor><xdr:pic/>"#,
        "</xdr:twoCellAnchor></xdr:wsDr>",
    );
    let related = relationships(&relation("rId1", "drawing", "../drawings/drawing1.xml"));
    let pictured = relationships(&relation("rId1", "image", "../media/image1.png"));
    let out = Package::new(&[("Sheet1", body)])
        .set("xl/worksheets/_rels/sheet1.xml.rels", related)
        .set("xl/drawings/drawing1.xml", drawing)
        .set("xl/drawings/_rels/drawing1.xml.rels", pictured)
        .set("xl/media/image1.png", "png")
        .import()
        .unwrap();
    assert_eq!(out.dropped("images"), 1);
    assert_eq!(cell(out.first(), "A1"), Some(&number(1.0)));
}
