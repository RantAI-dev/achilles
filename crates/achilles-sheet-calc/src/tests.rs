//! The bounds that keep a formula from another person's file from stopping the process.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]

use achilles_sheet_codec::limits::{
    MAX_ARRAY_CELLS, MAX_SHEET_COLS, MAX_SHEET_ROWS, MAX_WORKBOOK_ARRAY_CELLS,
};
use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};
use achilles_sheet_codec::{CellContent, Pos, Props, Style, Workbook};
use ironcalc_base::expressions::token::TokenType;

use crate::engine_text::{PANICS_ON_A_VALUE, REFUSED, engine_text};
use crate::evaluate::attempt;
use crate::lex::lex;
use crate::stable::AXES_READ;
use crate::{CalcError, Stabilizer, Value, Values, evaluate, to_a1, to_stable};

/// A stored sheet of `rows` by `cols`, ids `r1..` and `c1..`, with these cells. A number is stored
/// as one.
fn sheet(name: &str, rows: u32, cols: u32, cells: &[(u32, u32, &str)]) -> RawSheet {
    let ids = |prefix: &str, count| (1..=count).map(|n| format!("{prefix}{n}")).collect();
    RawSheet {
        name: Some(name.to_owned()),
        rows: ids("r", rows),
        cols: ids("c", cols),
        cells: cells
            .iter()
            .map(|(row, col, stored)| {
                let cell = match stored.parse() {
                    Ok(number) => RawCell::Number(number),
                    Err(_) => RawCell::Text((*stored).to_owned()),
                };
                (format!("r{row}:c{col}"), cell)
            })
            .collect(),
        ..RawSheet::default()
    }
}

/// The sheets `s1..` in tab order.
fn raw(sheets: Vec<RawSheet>) -> RawWorkbook {
    let order: Vec<String> = (1..=sheets.len()).map(|n| format!("s{n}")).collect();
    RawWorkbook {
        sheets: order.iter().cloned().zip(sheets).collect(),
        order,
        ..RawWorkbook::default()
    }
}

fn book(sheets: Vec<RawSheet>) -> Workbook {
    raw(sheets).assemble()
}

fn value(values: &Values, sheet: usize, row: u32, col: u32) -> &Value {
    &values.sheets[sheet]
        .cells
        .get(&Pos::new(row, col))
        .unwrap_or_else(|| panic!("{row}:{col} holds no value"))
        .value
}

/// The value of one formula in `A1`, on a sheet where `B1` is 7.
fn alone(formula: &str) -> Value {
    let cells = [(1, 1, formula), (1, 2, "7")];
    let values = evaluate(&book(vec![sheet("Sheet1", 3, 3, &cells)])).unwrap();
    value(&values, 0, 1, 1).clone()
}

#[test]
fn the_longest_formulas_a_document_takes_are_calculated() {
    let plus = format!("={}1", "1+".repeat(4_095));
    let minus = format!("={}1", "-".repeat(8_190));
    // One stack of the engine's printing on one of its evaluating, the most a cell can ask for.
    let printed = format!("={}FORMULATEXT(`r2,c1`)", "-".repeat(8_150));
    let brackets = format!("={}1{}", "(".repeat(64), ")".repeat(64));
    let cells = [
        (1, 1, plus.as_str()),
        (2, 1, minus.as_str()),
        (3, 1, printed.as_str()),
        (4, 1, brackets.as_str()),
    ];
    for (_, _, formula) in cells {
        assert_eq!(achilles_sheet_codec::formula::check(formula), Ok(()));
    }
    let values = evaluate(&book(vec![sheet("Sheet1", 4, 1, &cells)])).unwrap();
    assert_eq!(*value(&values, 0, 1, 1), Value::Number(4_096.0));
    assert_eq!(*value(&values, 0, 2, 1), Value::Number(1.0));
    // A minus sign takes a number, and the text of a formula is none.
    assert!(matches!(value(&values, 0, 3, 1), Value::Error { .. }));
    assert_eq!(*value(&values, 0, 4, 1), Value::Number(1.0));
}

#[test]
fn many_formulas_of_one_workbook_read_the_axes_of_a_sheet_once() {
    let rows = u32::try_from(MAX_SHEET_ROWS).unwrap();
    let workbook = book(vec![sheet("Sheet1", rows, 1, &[])]);
    let typed = Stabilizer::new(&workbook);
    let before = AXES_READ.get();
    for row in 1..=10_000 {
        let got = typed.to_stable(&format!("=A{row}+Sheet1!A1"), 0);
        assert_eq!(got, Ok(format!("=`r{row},c1`+`s1!r1,c1`")));
    }
    assert_eq!(AXES_READ.get() - before, 1);
}

#[test]
fn the_longest_text_a_stored_formula_becomes_is_read() {
    let ids = |count: usize, last: &str| {
        let mut ids: Vec<String> = (1..count).map(|n| format!("x{n}")).collect();
        ids.push(last.to_owned());
        ids
    };
    // Quoted, each quote inside is written twice.
    let name = format!("a{}a", "'".repeat(29));
    let far = RawSheet {
        name: Some(name.clone()),
        rows: ids(MAX_SHEET_ROWS, "r"),
        cols: ids(MAX_SHEET_COLS, "c"),
        cells: vec![("r:c".to_owned(), RawCell::Number(1.0))],
        ..RawSheet::default()
    };
    // As many as the form holds, apart and side by side.
    let calculable = format!("={}", vec!["`t!r,c`"; 1_024].join("+"));
    let widest = format!("={}+B1", "`t!r,c`".repeat(1_169));
    for stored in [&calculable, &widest] {
        assert_eq!(achilles_sheet_codec::formula::check(stored), Ok(()));
    }
    let cells = [(1, 1, calculable.as_str())];
    let mut stored = raw(vec![sheet("Sheet1", 1, 2, &cells)]);
    // The shortest id a sheet can have.
    stored.order.push("t".to_owned());
    stored.sheets.insert("t".to_owned(), far);
    let workbook = stored.assemble();

    let resolver = workbook.resolver();
    let shown = to_a1(&calculable, &resolver, 0);
    let one = format!("'a{}a'!XFD200000", "'".repeat(58));
    assert_eq!(shown, format!("={}", vec![one.as_str(); 1_024].join("+")));
    assert_eq!(to_stable(&shown, &workbook, 0).as_ref(), Ok(&calculable));
    // A reference the lexer did not reach would stay as it was.
    assert!(to_a1(&widest, &resolver, 0).ends_with("+#REF!"));
    let values = evaluate(&workbook).unwrap();
    assert_eq!(*value(&values, 0, 1, 1), Value::Number(1_024.0));
}

#[test]
fn a_long_run_of_cells_that_depend_on_one_another_is_calculated() {
    let formulas: Vec<String> = (2..=5_000).map(|next| format!("=`r{next},c1`+1")).collect();
    let mut cells: Vec<(u32, u32, &str)> = (1..)
        .zip(&formulas)
        .map(|(row, formula)| (row, 1, formula.as_str()))
        .collect();
    cells.push((5_000, 1, "=1"));
    let values = evaluate(&book(vec![sheet("Sheet1", 5_000, 1, &cells)])).unwrap();
    assert_eq!(*value(&values, 0, 1, 1), Value::Number(5_000.0));
}

#[test]
fn a_formula_the_engine_must_not_have_shows_an_error_and_the_others_calculate() {
    let deep = format!("={}1{}", "(".repeat(65), ")".repeat(65));
    let endless = format!("={}1", "-".repeat(20_000));
    let numbers = format!("={}", "1 ".repeat(30_000));
    let quoted = format!("={}", "'a' ".repeat(15_000));
    let points = format!("={}", ".5 ".repeat(20_000));
    let hashes = format!("={}", "#".repeat(60_000));
    let cases: &[&str] = &[
        &deep,
        &endless,
        &numbers,
        &quoted,
        &points,
        &hashes,
        // A column of seven or more letters overflows the lexer's count.
        "=$AAAAAAAAAA1",
        "=Sheet1!AAAAAAAA1",
        "=`r1,c2`:SUBTOTAL(9,`r1,c2`)",
        "=SUM(A:ZZZZZZZZZZ)",
        // Each calls itself with no end.
        "=LET(f,LAMBDA(g,g(g)),f(f))",
        "=_xlfn.LAMBDA(x,x)(1)",
        // The engine reads a third argument.
        "=XNPV(1,1)",
        // A list as long as the count.
        "=WRAPCOLS({1,2},1E+18)",
        "=_xlfn.WRAPROWS({1,2},9E+18)",
        "=WRAPROWS({1,2},`r1,c2`)",
        // The parser would give 2 and drop the rest.
        "=1+1 \"abc",
    ];
    for formula in cases {
        let got = alone(formula);
        assert!(matches!(got, Value::Error { .. }), "{formula:.60}: {got:?}");
    }
    assert_eq!(alone("=SUM(WRAPCOLS({1,2,3},2,0))"), Value::Number(6.0));
    assert_eq!(alone("=`r1,c2`+1"), Value::Number(8.0));
}

fn number_error() -> Value {
    Value::Error {
        error: "#NUM!".to_owned(),
    }
}

#[test]
fn a_value_the_engine_cannot_take_leaves_the_other_cells_calculated() {
    let cells = [
        (1, 1, "45000"),
        (1, 2, "1E+20"),
        (1, 3, "=EDATE(`r1,c1`,`r1,c2`)"),
        (1, 4, "=`r1,c3`+1"),
        (1, 5, "=SUM(`r1,c1`,1)"),
    ];
    let values = evaluate(&book(vec![sheet("Sheet1", 1, 5, &cells)])).unwrap();
    assert_eq!(*value(&values, 0, 1, 3), number_error());
    assert_eq!(*value(&values, 0, 1, 4), number_error());
    assert_eq!(*value(&values, 0, 1, 5), Value::Number(45_001.0));
}

#[test]
fn a_function_name_in_a_string_or_a_defined_name_is_no_call() {
    let cells = [
        (1, 1, "100000"),
        (1, 2, "=_xlfn.DOLLAR (1,`r1,c1`)"),
        (1, 3, "=Date&\"DOLLAR(\""),
    ];
    let mut raw = raw(vec![sheet("Sheet1", 1, 3, &cells)]);
    raw.names
        .insert("Date".to_owned(), "=`s1!r1,c1`".to_owned());
    let values = evaluate(&raw.assemble()).unwrap();
    assert_eq!(*value(&values, 0, 1, 2), number_error());
    let text = Value::Text("100000DOLLAR(".to_owned());
    assert_eq!(*value(&values, 0, 1, 3), text);
}

/// One formula the engine panics on for each function of the list. `B1:B3` holds 1 to 3.
const PANICKING: [&str; 35] = [
    "=BASE(2,2,1E+300)",
    "=BESSELI(1,1E+300)",
    "=BESSELJ(1,1E+300)",
    "=BETAINV(1E-300,1,1)",
    "=CHOOSECOLS(1,-1E+300)",
    "=CHOOSEROWS(1,-1E+300)",
    "=DATE(1,1E+300,1)",
    "=DAVERAGE(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=DB(2,2,1E+300,2)",
    "=DCOUNT(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=DCOUNTA(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=DGET(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=DMAX(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=DMIN(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=DOLLAR(1,1E+300)",
    "=DPRODUCT(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=DROP(1,-1E+300)",
    "=DSTDEV(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=DSTDEVP(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=DSUM(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=DVAR(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=DVARP(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=EDATE(1,1E+300)",
    "=EXPAND(1,1E+300)",
    "=F.DIST.RT(1E+300,1E+300,1)",
    "=FDIST(1E+300,1E+300,1)",
    "=FIXED(1,1E+300)",
    "=MULTINOMIAL(1E+300,1)",
    "=OFFSET(`r1,c2:r3,c2`,1E+300,`r1,c2:r3,c2`)",
    "=PERMUT(1E+300,0.5)",
    "=TAKE(1,-1E+300)",
    r#"=TEXT(1,"0."&REPT("0",30000)&REPT("0",30000)&REPT("0",30000))"#,
    "=TEXTAFTER(1,1,-1E+300)",
    "=TEXTBEFORE(1,1,-1E+300)",
    "=TEXTSPLIT(\"\u{130}-\u{130}-\u{130}\",\"\u{130}\u{130}\u{130} a b\",\"-\",FALSE,1)",
];

#[test]
fn every_listed_function_leaves_the_other_cells_calculated() {
    let mut names = Vec::new();
    for formula in PANICKING {
        let cells = [
            (1, 1, formula),
            (1, 2, "1"),
            (2, 1, "=SUM(`r1,c2:r3,c2`)"),
            (2, 2, "2"),
            (3, 2, "3"),
        ];
        let workbook = book(vec![sheet("Sheet1", 3, 2, &cells)]);
        assert!(attempt(&workbook, false).is_none(), "no panic: {formula}");
        let values = evaluate(&workbook).unwrap();
        assert_eq!(*value(&values, 0, 1, 1), number_error(), "{formula}");
        assert_eq!(*value(&values, 0, 2, 1), Value::Number(6.0), "{formula}");
        let name = formula.split('(').next().unwrap();
        names.push(name.trim_start_matches('='));
    }
    assert_eq!(names, PANICS_ON_A_VALUE);
}

#[test]
fn a_call_is_known_under_every_prefix_the_engine_strips() {
    for formula in [
        "=_xlfn._xlfn.LAMBDA(x,x)(1)",
        "=_xlpm.LAMBDA(x,x)(1)",
        "=_xlfn._xlws._xlfn.XNPV(1,1)",
        "=_xlpm._xlpm.XNPV(1,1)",
        "=_xlfn._xlfn.WRAPCOLS({1,2},1E+18)",
        "=_XLWS._xlfn._xlpm.WRAPCOLS({1,2},1E+18)",
    ] {
        assert_eq!(engine_text(formula.to_owned()), REFUSED, "{formula}");
    }
    let cells = [
        (1, 1, "=_xlfn._xlfn.EDATE(1,1E+300)"),
        (1, 2, "=_xlfn._xlws._xlfn._xlws.EDATE(1,1E+300)"),
        (1, 3, "=1+1"),
    ];
    let values = evaluate(&book(vec![sheet("Sheet1", 1, 3, &cells)])).unwrap();
    assert_eq!(*value(&values, 0, 1, 1), number_error());
    assert_eq!(*value(&values, 0, 1, 2), number_error());
    assert_eq!(*value(&values, 0, 1, 3), Value::Number(2.0));
}

#[test]
fn a_defined_name_spelled_as_a_function_is_no_call() {
    let cells = [
        (1, 1, "=XNPV+1"),
        (1, 2, "=WRAPCOLS*2"),
        (1, 3, "=SUM(WRAPROWS,1)"),
        (1, 4, "=LAMBDA-1"),
        (2, 1, "5"),
    ];
    let mut raw = raw(vec![sheet("Sheet1", 2, 4, &cells)]);
    for name in ["XNPV", "WRAPCOLS", "WRAPROWS", "LAMBDA"] {
        raw.names.insert(name.to_owned(), "=`s1!r2,c1`".to_owned());
    }
    let values = evaluate(&raw.assemble()).unwrap();
    let got: Vec<&Value> = (1..=4).map(|col| value(&values, 0, 1, col)).collect();
    let want = [6.0, 10.0, 6.0, 4.0].map(Value::Number);
    assert_eq!(got, want.iter().collect::<Vec<_>>());
}

#[test]
fn a_workbook_that_calculates_keeps_every_call() {
    assert_eq!(alone("=DATE(2026,12,23)"), Value::Number(46_379.0));
}

#[test]
fn a_panic_the_second_time_too_is_an_error_of_the_calculation() {
    // A stored number format is far shorter, so no document reaches this.
    let mut workbook = book(vec![sheet("Sheet1", 1, 1, &[(1, 1, "1.5")])]);
    let style = Style {
        num_fmt: Some(format!("0.{}", "0".repeat(70_000))),
        ..Style::default()
    };
    workbook.styles.insert("long".to_owned(), style);
    workbook.sheets[0]
        .cell_styles
        .insert(Pos::new(1, 1), "long".to_owned());
    assert_eq!(
        evaluate(&workbook),
        Err(CalcError::Engine("the engine stopped".to_owned()))
    );
}

#[test]
fn an_array_where_one_value_goes_is_an_error_in_the_cell() {
    let got = alone("=FINDB({1,2;3,4},\"1\")");
    assert_eq!(
        got,
        Value::Error {
            error: "#VALUE!".to_owned()
        }
    );
}

#[test]
fn a_name_over_several_cells_is_known_before_the_cell_that_uses_it() {
    let cells = [
        (1, 1, "=SUM(Area)"),
        (1, 2, "2"),
        (2, 2, "3"),
        (1, 3, "=Area"),
    ];
    let mut raw = raw(vec![sheet("Sheet1", 2, 3, &cells)]);
    raw.names
        .insert("Area".to_owned(), "=`s1!r1,c2:r2,c2`".to_owned());
    let values = evaluate(&raw.assemble()).unwrap();
    assert_eq!(*value(&values, 0, 1, 1), Value::Number(5.0));
    // The name alone spills only when the engine knows it as the cell is written.
    assert_eq!(*value(&values, 0, 1, 3), Value::Number(2.0));
    assert_eq!(*value(&values, 0, 2, 3), Value::Number(3.0));
}

#[test]
fn sheets_whose_names_the_engine_takes_for_one_stay_two() {
    // The long s is an S in upper case.
    let long_s = "\u{17f}heet";
    let first = [(1, 1, "1"), (1, 2, "=`s2!r1,c1`"), (1, 4, "=Second")];
    let mut raw = raw(vec![
        sheet("Sheet", 1, 4, &first),
        sheet(long_s, 1, 2, &[(1, 1, "2"), (1, 2, "=`s1!r1,c1`")]),
    ]);
    // The engine looks a name's sheet up in upper case.
    raw.names
        .insert("Second".to_owned(), "=`s2!r1,c1`".to_owned());
    let workbook = raw.assemble();
    let values = evaluate(&workbook).unwrap();
    assert_eq!(*value(&values, 0, 1, 2), Value::Number(2.0));
    assert_eq!(*value(&values, 0, 1, 4), Value::Number(2.0));
    assert_eq!(*value(&values, 1, 1, 2), Value::Number(1.0));
    let shown = to_a1("=`s2!r1,c1`", &workbook.resolver(), 0);
    assert_eq!(shown, format!("={long_s}!A1"));
}

#[test]
fn a_formula_with_an_illegal_token_shows_as_typed_with_its_tokens_resolved() {
    let workbook = book(vec![sheet("Sheet1", 2, 2, &[])]);
    let resolver = workbook.resolver();
    assert_eq!(to_a1("=`r1,c1`+'abc", &resolver, 0), "=A1+'abc");
    assert_eq!(to_a1("=B2+'abc", &resolver, 0), "=#REF!+'abc");
    // A column too long to count is illegal, and the text stays whole.
    let long = "=$AAAAAAAAAA1";
    assert_eq!(to_a1(long, &resolver, 0), long);
    assert_eq!(to_stable(long, &workbook, 0).as_deref(), Ok(long));
}

#[test]
fn the_last_row_and_column_are_references_and_none_lies_past_them() {
    let workbook = book(vec![sheet("Sheet1", 1, 1, &[])]);
    let stored = to_stable("=XFD1048576+$XFD$1048576", &workbook, 0).unwrap();
    assert_eq!(stored, "=`#1048576,#16384`+`$#1048576,$#16384`");
    let shown = to_a1(&stored, &workbook.resolver(), 0);
    assert_eq!(shown, "=XFD1048576+$XFD$1048576");
    assert_eq!(
        to_stable("=$A0+Sheet1!A0", &workbook, 0).as_deref(),
        Ok("=#REF!+#REF!")
    );
    assert_eq!(alone("=SUM(`#1048576,#16384`)"), Value::Number(0.0));
}

#[test]
fn subtotal_leaves_hidden_rows_out_where_a_spreadsheet_does() {
    let cells = [
        (1, 1, "1"),
        (2, 1, "2"),
        (3, 1, "4"),
        (1, 2, "=SUBTOTAL(9,`r1,c1:r3,c1`)"),
        (3, 2, "=SUBTOTAL(109,`r1,c1:r3,c1`)"),
    ];
    let mut raw = raw(vec![sheet("Sheet1", 3, 2, &cells)]);
    let hidden = Props {
        hidden: true,
        ..Props::default()
    };
    let first = raw.sheets.get_mut("s1").unwrap();
    first.row_props.push(("r2".to_owned(), hidden));
    let values = evaluate(&raw.assemble()).unwrap();
    assert_eq!(*value(&values, 0, 1, 2), Value::Number(7.0));
    assert_eq!(*value(&values, 0, 3, 2), Value::Number(5.0));
}

#[test]
fn the_lexer_gets_no_text_it_cannot_read_safely() {
    let repeated = |part: &str| format!("={}", part.repeat(20));
    for formula in [
        // It calls itself for each number or quoted name that follows.
        repeated("1 "),
        repeated("1.5 "),
        repeated("1e+1 "),
        repeated(".5 "),
        repeated("'a' "),
        repeated("'a''b'\n"),
        // A table reference reads a quote as plain text, and what follows would look quoted.
        format!("=a[\"]+{}", "1 ".repeat(20)),
        format!("={}", "#".repeat(2_000)),
        format!("={}", "+".repeat(90_000)),
    ] {
        assert!(lex(&formula).is_none(), "{formula:.40}");
    }
    for formula in [
        "=1+2+3+4+5+6+7+8+9+10+11",
        "=SUM(1,2,3,4,5,6,7,8,9,10)",
        "=\"1 1 1 1 1 1 1 1 1 1\"",
        "='Summaries 2026'!A1+Summaries!B2",
        "=Revenue_Total+SUBTOTAL(9,A1:A3)",
    ] {
        assert!(lex(formula).is_some(), "{formula}");
    }
    // The lexer reads these with the word hidden, and the engine gets none of them.
    for formula in [
        "=$AAAAAAA1",
        "=$A$1:ABCDEFGH",
        "=AAAAAAA$1",
        "=x!AAAAAAA",
        "=A1:ABCDEFGH",
        "='a b'!A1:ABCDEFGH",
        "=\"é\":ABCDEFGH",
        "=.5ABCDEFGH$1",
    ] {
        assert!(lex(formula).is_some(), "{formula}");
        assert_eq!(engine_text(formula.to_owned()), REFUSED, "{formula}");
    }
    let names: Vec<String> = lex("=SUM(A1:TotalRow)")
        .unwrap()
        .into_iter()
        .filter_map(|one| match one.token {
            TokenType::Ident(name) => Some(name),
            _ => None,
        })
        .collect();
    assert_eq!(names, ["SUM", "TotalRow"]);
}

/// `formula` typed on a sheet of three rows: its stored form, what that shows with a row inserted
/// above, and what it calculates to in `C3`.
fn after_an_insert(formula: &str) -> (String, String, Value) {
    let mut raw = raw(vec![
        sheet("Sheet1", 3, 3, &[]),
        sheet("Summaries", 1, 1, &[]),
    ]);
    let stored = to_stable(formula, &raw.clone().assemble(), 0).unwrap();
    let mut calculated = raw.clone();
    calculated
        .sheets
        .get_mut("s1")
        .unwrap()
        .cells
        .push(("r3:c3".to_owned(), RawCell::Text(stored.clone())));
    let values = evaluate(&calculated.assemble()).unwrap();
    let got = value(&values, 0, 3, 3).clone();
    raw.sheets
        .get_mut("s1")
        .unwrap()
        .rows
        .insert(0, "new".to_owned());
    let shown = to_a1(&stored, &raw.assemble().resolver(), 0);
    (stored, shown, got)
}

#[test]
fn a_long_word_after_a_colon_leaves_the_references_followed() {
    for (typed, stored, shown) in [
        (
            "=SUM(A1:XLOOKUP(\"b\",B1:B3,A1:A3))",
            "=SUM(`r1,c1`:XLOOKUP(\"b\",`r1,c2:r3,c2`,`r1,c1:r3,c1`))",
            "=SUM(A2:XLOOKUP(\"b\",B2:B4,A2:A4))",
        ),
        (
            "=SUM(A1:TotalRow)",
            "=SUM(`r1,c1`:TotalRow)",
            "=SUM(A2:TotalRow)",
        ),
        (
            "=SUM(A1:INDIRECT(\"A3\"))+B1",
            "=SUM(`r1,c1`:INDIRECT(\"A3\"))+`r1,c2`",
            "=SUM(A2:INDIRECT(\"A3\"))+B2",
        ),
        (
            "=SUM(A1:TotalRow)+$B$2",
            "=SUM(`r1,c1`:TotalRow)+`$r2,$c2`",
            "=SUM(A2:TotalRow)+$B$3",
        ),
        (
            "=A1:Summaries!A1",
            "=`r1,c1`:`s2!r1,c1`",
            "=A2:Summaries!A1",
        ),
        (
            "=\"ab\"&SUM(A1:TotalRow)",
            "=\"ab\"&SUM(`r1,c1`:TotalRow)",
            "=\"ab\"&SUM(A2:TotalRow)",
        ),
    ] {
        let (got_stored, got_shown, got) = after_an_insert(typed);
        assert_eq!((got_stored.as_str(), got_shown.as_str()), (stored, shown));
        // The engine reads the word with its own lexer, so it gets no part of the formula.
        assert_eq!(got, error("#NAME?"), "{typed}");
    }
    // A reference outside any token would follow no insert.
    let workbook = book(vec![sheet("Sheet1", 3, 3, &[])]);
    let shown = to_a1("=SUM(`r1,c1`:INDIRECT(\"A3\"))+B1", &workbook.resolver(), 0);
    assert_eq!(shown, "=SUM(A1:INDIRECT(\"A3\"))+#REF!");
}

#[test]
fn an_array_larger_than_a_document_holds_is_not_filled() {
    let mut workbook = book(vec![sheet("Sheet1", 2, 2, &[(1, 1, "1")])]);
    workbook.sheets[0].cells.insert(
        Pos::new(2, 2),
        CellContent::Array {
            formula: "=1".to_owned(),
            to: Pos::new(1_000, 1_000),
        },
    );
    let values = evaluate(&workbook).unwrap();
    assert_eq!(values.sheets[0].cells.len(), 2);
    assert!(matches!(value(&values, 0, 2, 2), Value::Error { .. }));
}

/// An array of `=1` from the cell at `row`, `col` down to `to`.
fn array(workbook: &mut Workbook, row: u32, col: u32, to: (u32, u32)) {
    let content = CellContent::Array {
        formula: "=1".to_owned(),
        to: Pos::new(to.0, to.1),
    };
    workbook.sheets[0].cells.insert(Pos::new(row, col), content);
}

#[test]
fn an_array_that_is_not_filled_takes_no_cells_of_the_workbook() {
    let mut workbook = book(vec![sheet("Sheet1", 1, 1, &[])]);
    array(&mut workbook, 1, 1, (1_000, 1_000));
    array(&mut workbook, 2, 2_000, (3, 2_000));
    let values = evaluate(&workbook).unwrap();
    assert_eq!(*value(&values, 0, 3, 2_000), Value::Number(1.0));
}

#[test]
fn arrays_fill_up_to_the_cells_of_the_workbook_and_no_further() {
    let each = u32::try_from(MAX_ARRAY_CELLS).unwrap();
    let full = u32::try_from(MAX_WORKBOOK_ARRAY_CELLS / MAX_ARRAY_CELLS).unwrap();
    let mut workbook = book(vec![sheet("Sheet1", 1, 1, &[])]);
    // Cut back to their anchors, ahead of the others in reading order.
    for col in 1..=3 {
        array(&mut workbook, 1, col, (1, col));
    }
    for col in 1..=full + 1 {
        array(&mut workbook, 2, col, (each + 1, col));
    }
    let values = evaluate(&workbook).unwrap();
    assert_eq!(*value(&values, 0, each + 1, full), Value::Number(1.0));
    assert!(matches!(
        value(&values, 0, 2, full + 1),
        Value::Error { .. }
    ));
    let past = Pos::new(3, full + 1);
    assert!(!values.sheets[0].cells.contains_key(&past));
}

#[test]
fn a_defined_name_with_blanks_around_its_reference_is_taken() {
    let cells = [(1, 1, "=Both+Lines"), (2, 1, "5")];
    let mut raw = raw(vec![sheet("Sheet1", 2, 1, &cells)]);
    for (name, formula) in [("Both", "= `s1!r2,c1` "), ("Lines", "=\n`s1!r2,c1`\t")] {
        raw.names.insert(name.to_owned(), formula.to_owned());
    }
    let values = evaluate(&raw.assemble()).unwrap();
    assert_eq!(*value(&values, 0, 1, 1), Value::Number(10.0));
}

fn error(code: &str) -> Value {
    Value::Error {
        error: code.to_owned(),
    }
}

#[test]
fn only_a_name_that_is_one_reference_is_defined() {
    // `Loop` would call itself with no end.
    let cells = [
        (1, 1, "=R"),
        (1, 2, "=Loop(1)"),
        (1, 3, "=Total"),
        (2, 1, "5"),
        (2, 2, "7"),
    ];
    let mut raw = raw(vec![sheet("Sheet1", 2, 3, &cells)]);
    for (name, formula) in [
        ("R", "=`s1!r2,c1`"),
        ("Loop", "=LAMBDA(x,Loop(x))"),
        ("TOTAL", "=`s1!r2,c2`"),
        ("Total", "=`s1!r2,c1`"),
    ] {
        raw.names.insert(name.to_owned(), formula.to_owned());
    }
    let values = evaluate(&raw.assemble()).unwrap();
    assert_eq!(*value(&values, 0, 1, 1), error("#NAME?"));
    assert_eq!(*value(&values, 0, 1, 2), error("#NAME?"));
    // Of two names that differ in case only, the first in the workbook stays.
    assert_eq!(*value(&values, 0, 1, 3), Value::Number(7.0));
}

#[test]
fn a_name_without_a_sheet_in_its_reference_means_the_sheet_it_belongs_to() {
    let mut raw = raw(vec![
        sheet("One", 1, 1, &[(1, 1, "1")]),
        sheet(
            "Two",
            1,
            3,
            &[(1, 1, "2"), (1, 2, "=Here"), (1, 3, "=Nowhere")],
        ),
    ]);
    raw.names
        .insert("s2/Here".to_owned(), "=`r1,c1`".to_owned());
    // A name of the whole workbook belongs to no sheet, so the first of these two refers to nothing.
    raw.names
        .insert("NOWHERE".to_owned(), "=`r1,c1`".to_owned());
    raw.names
        .insert("Nowhere".to_owned(), "=`s1!r1,c1`".to_owned());
    let values = evaluate(&raw.assemble()).unwrap();
    assert_eq!(*value(&values, 1, 1, 2), Value::Number(2.0));
    assert_eq!(*value(&values, 1, 1, 3), Value::Number(1.0));
}

#[test]
fn a_sheet_without_a_name_is_still_referred_to() {
    let workbook = book(vec![
        sheet("", 1, 2, &[(1, 1, "4"), (1, 2, "=`s2!r1,c1`")]),
        sheet("Other", 1, 1, &[(1, 1, "=`s1!r1,c1`+1")]),
    ]);
    let values = evaluate(&workbook).unwrap();
    assert_eq!(*value(&values, 0, 1, 2), Value::Number(5.0));
}

#[test]
fn an_error_no_spreadsheet_has_shows_as_an_unknown_name() {
    // The engine calls a wrong count of arguments `#ERROR!`.
    assert_eq!(alone("=ABS()"), error("#NAME?"));
}
