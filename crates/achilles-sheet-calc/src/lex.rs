//! IronCalc's lexer, given only text it reads without stopping the process.

use std::ops::Range;

use achilles_sheet_codec::limits::MAX_FORMULA_UTF16;
use ironcalc_base::expressions::lexer::util::get_tokens;
use ironcalc_base::expressions::token::TokenType;

/// The most characters the lexer is given. A1 text is longer than the stored form it comes from, by
/// sheet names of up to 31 characters.
const MAX_CHARS: usize = 8 * MAX_FORMULA_UTF16;
/// The lexer looks past a number or a quoted name by calling itself, once for each that follows.
const MAX_CHAIN: usize = 8;
/// The lexer counts a column name in an `i32`, which seven letters overflow.
const MAX_COLUMN_LETTERS: usize = 6;
/// The lexer copies the rest of the text at each `#`.
const MAX_HASHES: usize = 1_024;

/// One token and its bytes in the text.
pub(crate) struct Lexed {
    pub range: Range<usize>,
    pub token: TokenType,
}

/// The tokens of a formula in IronCalc's English locale, or `None` for a text the lexer must not
/// see. The engine never gets such a text, so it calculates to an error.
pub(crate) fn lex(formula: &str) -> Option<Vec<Lexed>> {
    if !readable(formula) {
        return None;
    }
    // The lexer counts characters.
    let offsets: Vec<usize> = formula.char_indices().map(|(at, _)| at).collect();
    let byte = |index: i32| {
        let index = usize::try_from(index).ok()?;
        Some(offsets.get(index).copied().unwrap_or(formula.len()))
    };
    get_tokens(formula)
        .into_iter()
        .map(|marked| {
            let end = byte(marked.end)?;
            // A span starts with the blanks before its token.
            let text = formula.get(byte(marked.start)?..end)?.trim_start();
            Some(Lexed {
                range: end - text.len()..end,
                token: marked.token,
            })
        })
        .collect()
}

fn readable(formula: &str) -> bool {
    if formula.chars().nth(MAX_CHARS).is_some() {
        return false;
    }
    let code = unquoted(formula);
    // `[` opens a table reference, which reads quotes as plain text and would hide them from here.
    // The workbook has no tables.
    !code.contains(&'[')
        && code.iter().filter(|c| **c == '#').count() <= MAX_HASHES
        && !long_chain(&code)
        && !long_column(&code)
}

/// The text with each string and quoted name cut down to its quote.
fn unquoted(formula: &str) -> Vec<char> {
    let mut chars = formula.chars().peekable();
    let mut code = Vec::with_capacity(formula.len());
    while let Some(c) = chars.next() {
        code.push(c);
        if matches!(c, '"' | '\'') {
            while let Some(inner) = chars.next() {
                // A doubled quote is one quote of the content.
                if inner == c && chars.next_if_eq(&c).is_none() {
                    break;
                }
            }
        }
    }
    code
}

/// Whether more than [`MAX_CHAIN`] numbers and quoted names stand with only blanks between them.
fn long_chain(code: &[char]) -> bool {
    let mut rest = code;
    let mut chain = 0;
    while let Some(first) = rest.first() {
        let mut length = 1;
        if first.is_ascii_digit() {
            length = number_length(rest);
            chain += 1;
        } else if *first == '\'' {
            chain += 1;
        } else if first.is_alphabetic() || *first == '_' {
            length = rest.iter().take_while(|c| in_word(**c)).count();
            chain = 0;
        } else if !first.is_whitespace() {
            chain = 0;
        }
        if chain > MAX_CHAIN {
            return true;
        }
        rest = rest.get(length..).unwrap_or_default();
    }
    false
}

/// The characters of the number at the start of `code`, as the lexer takes them: `1.5e+3`.
fn number_length(code: &[char]) -> usize {
    let digits = |from: usize| {
        code.iter()
            .skip(from)
            .take_while(|c| c.is_ascii_digit())
            .count()
    };
    let mut length = digits(0);
    if code.get(length) == Some(&'.') {
        length += 1 + digits(length + 1);
    }
    let exponent = matches!(code.get(length), Some('e' | 'E'))
        && code
            .get(length + 1)
            .is_some_and(|c| matches!(c, '+' | '-') || c.is_ascii_digit());
    if exponent {
        length += 2 + digits(length + 2);
    }
    length
}

fn in_word(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '.')
}

/// Whether a word the lexer reads as a column, after `$`, `!` or `:` or before `$`, has too many
/// letters.
fn long_column(code: &[char]) -> bool {
    let mut at = 0_usize;
    code.chunk_by(|a, b| in_word(*a) && in_word(*b))
        .any(|word| {
            let before = at.checked_sub(1).and_then(|last| code.get(last));
            at += word.len();
            let column = matches!(before, Some('$' | '!' | ':')) || code.get(at) == Some(&'$');
            column
                && word.split(|c| !c.is_ascii_alphanumeric()).any(|run| {
                    run.iter().filter(|c| c.is_ascii_alphabetic()).count() > MAX_COLUMN_LETTERS
                })
        })
}
