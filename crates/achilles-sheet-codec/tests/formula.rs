#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
//! Acceptance (W4-6 PR 1): the stored form of a formula and its reference tokens (D5). Written before
//! the build; do not edit to make a test pass.

use achilles_sheet_codec::formula::{
    At, Coord, Corner, FormulaError, Reference, Token, check, tokens,
};

/// `depth` brackets around a number.
fn nested(open: &str, close: &str, depth: usize) -> String {
    format!("={}1{}", open.repeat(depth), close.repeat(depth))
}

#[test]
fn what_the_server_accepts() {
    let mixed = format!(
        "={}{}1{}{}",
        "(".repeat(32),
        "{".repeat(32),
        "}".repeat(32),
        ")".repeat(32)
    );
    for formula in [
        "=1",
        "=",
        "=#N/A",
        "=SUM(A1",
        "=((1)",
        "=\"abc",
        "=\"a`b\"",
        "=\")))\"",
        "=\"say \"\"hi\"\"\"&1",
        "=(}",
        "=1+\n\t2",
        "=SUM(`r1,c1:r9,c1`)*2",
        "=not a formula IronCalc parses !!",
        &nested("(", ")", 64),
        &nested("{", "}", 64),
        &mixed,
        &format!("={}", "1".repeat(8_191)),
        &format!("=\"{}a\"", "😀".repeat(4_094)),
    ] {
        assert_eq!(check(formula), Ok(()), "{formula:.40}");
    }
}

#[test]
fn what_the_server_refuses() {
    let deep = format!("={}{}", "(".repeat(33), "{".repeat(32));
    let cases: Vec<(&str, FormulaError)> = vec![
        ("", FormulaError::NotAFormula),
        ("1+1", FormulaError::NotAFormula),
        (" =1", FormulaError::NotAFormula),
        ("'=1", FormulaError::NotAFormula),
        (")", FormulaError::NotAFormula),
        ("=)", FormulaError::Unbalanced),
        ("=1}", FormulaError::Unbalanced),
        ("=(1))", FormulaError::Unbalanced),
        ("=)(", FormulaError::Unbalanced),
        ("=1\u{0}", FormulaError::ControlCharacter),
        ("=1\r", FormulaError::ControlCharacter),
        ("=\u{b}1", FormulaError::ControlCharacter),
        ("=1\u{7f}", FormulaError::ControlCharacter),
        ("=1\u{85}", FormulaError::ControlCharacter),
        ("=\"\u{1}\"", FormulaError::ControlCharacter),
        ("=`r1,c1", FormulaError::UnterminatedToken),
        ("=`", FormulaError::UnterminatedToken),
        ("=`r1,c1`+`", FormulaError::UnterminatedToken),
        (&deep, FormulaError::TooDeep),
    ];
    for (formula, expected) in cases {
        assert_eq!(check(formula), Err(expected), "{formula:.40?}");
        assert_eq!(tokens(formula).map(|_| ()), Err(expected), "{formula:.40?}");
    }
    assert_eq!(check(&nested("(", ")", 65)), Err(FormulaError::TooDeep));
    assert_eq!(check(&nested("{", "}", 65)), Err(FormulaError::TooDeep));
    assert_eq!(
        check(&format!("={}", "1".repeat(8_192))),
        Err(FormulaError::TooLong)
    );
    assert_eq!(
        check(&format!("=\"{}\"", "😀".repeat(4_095))),
        Err(FormulaError::TooLong),
        "UTF-16 units, not characters"
    );
}

#[test]
fn a_token_of_another_shape_is_refused() {
    let long = "a".repeat(17);
    for body in [
        "",
        "r1",
        ",c1",
        "r1,",
        "r1,c1:r2",
        "r1,c1:,c2",
        "r1,c1:r2,",
        ",c1:r2,c2",
        ",c1:r2,",
        "r1,:,c1",
        ",c1:",
        "r1,:",
        ",:,",
        "r1,c1,c2",
        "r1,c1:r2,c2:r3,c3",
        "s1!r1,c1:s1!r2,c2",
        "!r1,c1",
        "s1!",
        "s1!!r1,c1",
        "s 1!r1,c1",
        "r1, c1",
        " r1,c1",
        "r1,c1 ",
        "r1;c1",
        "A1",
        "ré,c1",
        "#0,c1",
        "#01,c1",
        "#1048577,c1",
        "r1,#16385",
        "#4294967297,c1",
        "#-1,c1",
        "#+1,c1",
        "#,c1",
        "$$r1,c1",
        "r1$,c1",
        "$,c1",
        &format!("{long},c1"),
        &format!("r1,{long}"),
        &format!("{long}!r1,c1"),
    ] {
        let formula = format!("=`{body}`");
        assert_eq!(check(&formula), Err(FormulaError::BadToken), "{body:?}");
        assert_eq!(
            tokens(&formula).map(|_| ()),
            Err(FormulaError::BadToken),
            "{body:?}"
        );
    }
}

/// `$x` is absolute, `#n` a position, anything else an id.
fn coord(text: &str) -> Coord {
    let (absolute, rest) = match text.strip_prefix('$') {
        Some(rest) => (true, rest),
        None => (false, text),
    };
    let at = match rest.strip_prefix('#') {
        Some(n) => At::Index(n.parse().unwrap()),
        None => At::Id(rest.to_owned()),
    };
    Coord { absolute, at }
}

fn corner(row: &str, col: &str) -> Corner {
    Corner {
        row: coord(row),
        col: coord(col),
    }
}

#[test]
fn the_four_shapes_of_a_token() {
    let id = "a".repeat(16);
    let cases: Vec<(String, Option<&str>, Reference)> = vec![
        ("r1,c1".into(), None, Reference::Cell(corner("r1", "c1"))),
        (
            "s2!$r1,$#3".into(),
            Some("s2"),
            Reference::Cell(corner("$r1", "$#3")),
        ),
        (
            "r1,c1:$r_2,c-2".into(),
            None,
            Reference::Range(corner("r1", "c1"), corner("$r_2", "c-2")),
        ),
        (
            "#1,#1:#1048576,#16384".into(),
            None,
            Reference::Range(corner("#1", "#1"), corner("#1048576", "#16384")),
        ),
        (
            "s1!,c1:,$c3".into(),
            Some("s1"),
            Reference::Columns(coord("c1"), coord("$c3")),
        ),
        (
            "$r1,:#9,".into(),
            None,
            Reference::Rows(coord("$r1"), coord("#9")),
        ),
        (
            format!("{id}!{id},{id}"),
            Some(&id),
            Reference::Cell(corner(&id, &id)),
        ),
    ];
    for (body, sheet, reference) in cases {
        let formula = format!("=`{body}`");
        assert_eq!(
            tokens(&formula),
            Ok(vec![Token {
                range: 1..formula.len(),
                sheet: sheet.map(str::to_owned),
                reference,
            }]),
            "{body}"
        );
    }
}

#[test]
fn tokens_come_in_order_with_their_bytes_and_none_from_a_string() {
    // The é is two bytes, and the backticks inside the strings open nothing.
    let formula = "=\"é`x`\"&SUM(`r1,c1:r2,c1`,\"`\")+`s2!r1,c1`";
    let found = tokens(formula).unwrap();
    let texts: Vec<&str> = found
        .iter()
        .map(|token| formula.get(token.range.clone()).unwrap())
        .collect();
    assert_eq!(texts, ["`r1,c1:r2,c1`", "`s2!r1,c1`"]);
    assert_eq!(
        found.first().map(|token| token.range.start),
        formula.find("`r1")
    );
    assert_eq!(tokens("=1+1"), Ok(Vec::new()));
}
