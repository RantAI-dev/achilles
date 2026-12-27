//! The text of a formula or of a name, read without parsing it.

use achilles_sheet_calc::readable_formula;
use achilles_sheet_codec::limits::{MAX_NAME_LEN, MAX_REF_COL, MAX_REF_ROW};
use ironcalc::base::expressions::lexer::util::get_tokens;
use ironcalc::base::expressions::token::TokenType;
use ironcalc::base::expressions::utils::number_to_column;

use crate::xlsx_sheet::position;

/// The bytes of a word after which it counts once more.
const BYTES_OF_ONE: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Word,
    /// A text, the quoted name of a sheet, an error or what stands in brackets.
    Operand,
    Open,
    Close,
    Sign,
    Blank,
}

#[derive(Clone, Copy)]
struct Token<'a> {
    kind: Kind,
    text: &'a str,
}

fn starts_word(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '$')
}

fn in_word(c: char) -> bool {
    starts_word(c) || c == '.'
}

/// The bytes of the quoted run `text` starts with, a doubled quote being part of it.
fn quoted(text: &str, quote: char) -> usize {
    let mut chars = text.char_indices().skip(1).peekable();
    while let Some((at, c)) = chars.next() {
        if c == quote && chars.next_if(|(_, next)| *next == quote).is_none() {
            return at + quote.len_utf8();
        }
    }
    text.len()
}

/// The bytes of the brackets `text` starts with. In them an apostrophe takes the next character.
fn bracketed(text: &str) -> usize {
    let mut depth = 0_u32;
    let mut chars = text.char_indices();
    while let Some((at, c)) = chars.next() {
        match c {
            '\'' => {
                chars.next();
            }
            '[' => depth += 1,
            ']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return at + 1;
                }
            }
            _ => {}
        }
    }
    text.len()
}

fn tokens(formula: &str) -> Vec<Token<'_>> {
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(rest) = formula.get(at..)
        && let Some(c) = rest.chars().next()
    {
        let run = |goes_on: fn(char) -> bool| {
            let after = rest.char_indices().skip(1).find(|(_, c)| !goes_on(*c));
            after.map_or(rest.len(), |(end, _)| end)
        };
        let (kind, length) = match c {
            '"' | '\'' => (Kind::Operand, quoted(rest, c)),
            '[' => (Kind::Operand, bracketed(rest)),
            '#' => (
                Kind::Operand,
                run(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '!' | '?' | '_')),
            ),
            '(' | '{' => (Kind::Open, 1),
            ')' | '}' => (Kind::Close, 1),
            c if starts_word(c) => (Kind::Word, run(in_word)),
            c if c.is_whitespace() => (Kind::Blank, run(char::is_whitespace)),
            c => (Kind::Sign, c.len_utf8()),
        };
        let text = rest.get(..length).unwrap_or(rest);
        found.push(Token { kind, text });
        at += text.len();
    }
    found
}

/// Whether no closer is one too many, so a parenthesis around the text cannot end early. The
/// parse finds what else is wrong.
pub(crate) fn balanced(formula: &str) -> bool {
    let mut depth = 0_usize;
    tokens(formula).iter().all(|token| match token.kind {
        Kind::Open => {
            depth += 1;
            true
        }
        Kind::Close => match depth.checked_sub(1) {
            Some(left) => {
                depth = left;
                true
            }
            None => false,
        },
        _ => true,
    })
}

/// Whether it names a table's part, as `Sales[Amount]` does.
pub(crate) fn has_brackets(formula: &str) -> bool {
    tokens(formula).iter().any(|t| t.text.starts_with('['))
}

/// Whether it holds an `@`.
pub(crate) fn has_at(formula: &str) -> bool {
    tokens(formula).iter().any(|t| t.text == "@")
}

/// The two marks of a file that stand for an operator of the formula.
const OPERATOR_MARKS: [&str; 2] = ["_xlfn.SINGLE", "_xlfn.ANCHORARRAY"];

/// Whether it holds a mark that stands for an operator.
pub(crate) fn has_operator_mark(formula: &str) -> bool {
    tokens(formula)
        .iter()
        .any(|t| OPERATOR_MARKS.contains(&t.text))
}

/// The text without the marks a file puts before the names of newer functions and of parameters.
pub(crate) fn without_prefixes(formula: &str) -> String {
    tokens(formula)
        .iter()
        .map(|token| {
            if token.kind != Kind::Word || OPERATOR_MARKS.contains(&token.text) {
                return token.text;
            }
            let marks = ["_xlfn._xlws.", "_xlfn.", "_xlpm.", "_xlop."];
            let plain = marks.iter().find_map(|mark| token.text.strip_prefix(mark));
            plain.unwrap_or(token.text)
        })
        .collect()
}

/// A text that is one range, such as `Sheet1!$A$1:$A$5`, without its `$`; `None` for any other.
pub(crate) fn plain_range(formula: &str) -> Option<String> {
    let (sheet, range) = formula.rsplit_once('!')?;
    let sheet_alone = matches!(
        tokens(sheet).as_slice(),
        [one] if matches!(one.kind, Kind::Word | Kind::Operand)
    );
    let (first, last) = range.split_once(':')?;
    let (first, last) = (first.replace('$', ""), last.replace('$', ""));
    let part = |end: &str| {
        !end.is_empty()
            && (position(end).is_some()
                || end.len() <= 3 && end.bytes().all(|b| b.is_ascii_uppercase())
                || end.bytes().all(|b| b.is_ascii_digit()))
    };
    (sheet_alone && part(&first) && part(&last)).then(|| format!("{sheet}!{first}:{last}"))
}

/// A text that is one cell or one range with every row and column fixed, and nothing else: whether
/// it is a range, and whether it names its sheet. A column or row range is fixed with its `$`.
pub(crate) fn fixed_reference(formula: &str) -> Option<(bool, bool)> {
    let formula = formula.trim();
    let [one] = &get_tokens(formula)[..] else {
        return None;
    };
    if one.start != 0 || usize::try_from(one.end).ok() != Some(formula.chars().count()) {
        return None;
    }
    match &one.token {
        TokenType::Reference {
            sheet,
            absolute_row: true,
            absolute_column: true,
            ..
        } => Some((false, sheet.is_some())),
        TokenType::Range { sheet, left, right } => {
            let fixed = [left, right]
                .iter()
                .all(|end| end.absolute_row && end.absolute_column);
            fixed.then_some((true, sheet.is_some()))
        }
        _ => None,
    }
}

/// Whether it names the part of a table in the row of the cell, as `Sales[@Amount]` does.
pub(crate) fn has_this_row(formula: &str) -> bool {
    tokens(formula).iter().any(|token| {
        let text = token.text.to_ascii_lowercase();
        text.starts_with('[') && (text.contains("[@") || text.contains("[#this row]"))
    })
}

/// The formula as it reads `rows` down and `cols` right of where it stands: the relative part of
/// each reference moves. `None` for one the engine's lexer does not read, and for a reference that
/// leaves the sheet.
pub(crate) fn moved(formula: &str, rows: i64, cols: i64) -> Option<String> {
    if !readable_formula(formula) {
        return None;
    }
    // The lexer counts characters.
    let offsets: Vec<usize> = formula.char_indices().map(|(at, _)| at).collect();
    let byte = |index: i32| {
        let index = usize::try_from(index).ok()?;
        Some(offsets.get(index).copied().unwrap_or(formula.len()))
    };
    let mut text = String::with_capacity(formula.len());
    let mut from = 0;
    for marked in get_tokens(formula) {
        if !matches!(
            marked.token,
            TokenType::Reference { .. } | TokenType::Range { .. }
        ) {
            continue;
        }
        let end = byte(marked.end)?;
        // A span starts with the blanks before its token.
        let token = formula.get(byte(marked.start)?..end)?.trim_start();
        let address = token.rsplit_once('!').map_or(token, |(_, address)| address);
        text.push_str(formula.get(from..end - address.len())?);
        for (number, one) in address.split(':').enumerate() {
            if number > 0 {
                text.push(':');
            }
            text.push_str(&moved_end(one, rows, cols)?);
        }
        from = end;
    }
    text.push_str(formula.get(from..)?);
    Some(text)
}

/// One end of a reference: `A1`, a column `A` or a row `1`, each part with or without `$`.
fn moved_end(end: &str, rows: i64, cols: i64) -> Option<String> {
    let mark = |text: &str| text.strip_prefix('$').map(str::to_owned);
    let (first_fixed, rest) = mark(end).map_or((false, end.to_owned()), |rest| (true, rest));
    let split = rest
        .find(|c: char| !c.is_ascii_alphabetic())
        .unwrap_or(rest.len());
    let (letters, rest) = rest.split_at_checked(split)?;
    let (row_fixed, digits) = rest
        .strip_prefix('$')
        .map_or((false, rest), |digits| (true, digits));
    if letters.is_empty() && digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    // Before a row alone, the first `$` is the row's.
    let (col_fixed, row_fixed) = match letters.is_empty() {
        true => (false, row_fixed || first_fixed),
        false => (first_fixed, row_fixed),
    };
    let shifted = |number: i64, fixed: bool, by: i64, most: u32| {
        let number = if fixed { number } else { number + by };
        (1..=i64::from(most)).contains(&number).then_some(number)
    };
    let dollar = |fixed: bool| if fixed { "$" } else { "" };
    let mut out = String::new();
    if !letters.is_empty() {
        if letters.len() > 3 {
            return None;
        }
        let number = letters.bytes().fold(0, |number, b| {
            number * 26 + i64::from(b.to_ascii_uppercase() - b'A' + 1)
        });
        let number = shifted(number, col_fixed, cols, MAX_REF_COL)?;
        out.push_str(dollar(col_fixed));
        out.push_str(&number_to_column(i32::try_from(number).ok()?)?);
    }
    if !digits.is_empty() {
        let number = shifted(digits.parse().ok()?, row_fixed, rows, MAX_REF_ROW)?;
        out.push_str(dollar(row_fixed));
        out.push_str(&number.to_string());
    }
    Some(out)
}

/// What a formula may have looked up, by weight.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Words {
    /// Those outside brackets, which may be names.
    pub(crate) names: u64,
    /// Those inside, which may be columns of a table. At least one where there are brackets.
    pub(crate) columns: u64,
}

pub(crate) fn weight(text: &str) -> u64 {
    1 + (text.len() / BYTES_OF_ONE) as u64
}

/// `None` when a word is longer than a name.
pub(crate) fn words(formula: &str) -> Option<Words> {
    let mut found = Words::default();
    let mut brackets = false;
    let tokens = tokens(formula);
    for (index, token) in tokens.iter().enumerate() {
        let bracket = token.text.starts_with('[');
        brackets |= bracket;
        let called = tokens
            .get(index + 1)
            .is_some_and(|next| matches!(next.text, "(" | "!"));
        let pieces: Vec<&str> = match token.kind {
            // A function, a sheet or a cell is no name.
            Kind::Word if !called && position(token.text).is_none() => vec![token.text],
            Kind::Operand if bracket => token.text.split(|c| !in_word(c)).collect(),
            _ => continue,
        };
        for piece in pieces.iter().flat_map(|word| word.split('$')) {
            if !piece.starts_with(|c: char| c.is_alphabetic() || c == '_') {
                continue;
            }
            if piece.chars().count() > MAX_NAME_LEN {
                return None;
            }
            if bracket {
                found.columns += weight(piece);
            } else {
                found.names += weight(piece);
            }
        }
    }
    found.columns = found.columns.max(u64::from(brackets));
    Some(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_words_a_formula_may_look_up() {
        for (formula, names, columns) in [
            ("Rate*A1+$B$2", 1, 0),
            ("SUM(Rate,Other!C3)&\"not this\"", 1, 0),
            ("'My sheet'!A1+Tax_2", 1, 0),
            ("SUM(Table1[Amount])", 1, 1),
            ("[@Unit]*[@['#Qty]]", 0, 2),
            ("SUM(Table1[])", 1, 1),
            ("A:A+rate", 3, 0),
        ] {
            assert_eq!(words(formula), Some(Words { names, columns }), "{formula}");
        }
        assert_eq!(words(&"n".repeat(MAX_NAME_LEN + 1)), None);
    }

    #[test]
    fn what_a_text_holds() {
        assert!(balanced("SUM((A1),\")\")+{1,2}"));
        assert!(!balanced("A1)+(B1"));
        assert!(has_brackets("SUM(Table1[Amount])"));
        assert!(!has_brackets("\"[1]\"&A1"));
        assert!(has_at("@A1:A3*2"));
        assert!(!has_at("\"@\"&'a@b'!A1"));
        assert!(has_operator_mark("_xlfn.SINGLE(A1:A3)"));
        assert!(!has_operator_mark("\"_xlfn.SINGLE\""));
        assert_eq!(
            without_prefixes(
                "_xlfn._xlws.SORT(A1)+_xlfn.LET(_xlpm.x,1,_xlpm.x)&\"_xlfn.\"+_xlfn.SINGLE(A1)"
            ),
            "SORT(A1)+LET(x,1,x)&\"_xlfn.\"+_xlfn.SINGLE(A1)"
        );
        for (text, range) in [
            ("Sheet1!$A$1:$A$5", Some("Sheet1!A1:A5")),
            ("'My $ sheet'!$A:$B", Some("'My $ sheet'!A:B")),
            ("Sheet1!$A$1", None),
            ("Sheet1!A1:A5+1", None),
            ("SUM(Sheet1!A1:A5)", None),
        ] {
            assert_eq!(plain_range(text).as_deref(), range, "{text}");
        }
    }

    #[test]
    fn the_relative_parts_of_references_move() {
        for (formula, text) in [
            ("A1+$B2+C$3+$D$4", "B3+$B4+D$3+$D$4"),
            (
                "SUM(A1:B$2) & \"A1\" & 'A1 b'!C3",
                "SUM(B3:C$2) & \"A1\" & 'A1 b'!D5",
            ),
            ("SUM(A:$B)+SUM($1:2)", "SUM(B:$B)+SUM($1:4)"),
            ("Sheet2!A1:B2*LOG10(A1)", "Sheet2!B3:C4*LOG10(B3)"),
            ("ATAN2(A1,1)&Rate_1", "ATAN2(B3,1)&Rate_1"),
        ] {
            assert_eq!(moved(formula, 2, 1).as_deref(), Some(text), "{formula}");
        }
        for formula in ["A1", "XFD1048576", "Table1[a]", "\"open"] {
            assert_eq!(moved(formula, -1, 1), None, "{formula}");
        }
    }

    #[test]
    fn brackets_of_a_column_name_with_escapes() {
        for (formula, column) in [("Table1['#Qty]+A1", "['#Qty]"), ("Table1['']+A1", "['']")] {
            let found: Vec<&str> = tokens(formula).iter().map(|token| token.text).collect();
            assert_eq!(found, ["Table1", column, "+", "A1"], "{formula}");
        }
    }
}
