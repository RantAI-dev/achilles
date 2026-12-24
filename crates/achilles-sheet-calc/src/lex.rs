//! IronCalc's lexer, given only text it reads without stopping the process.

use std::borrow::Cow;
use std::ops::Range;

use achilles_sheet_codec::limits::{MAX_FORMULA_UTF16, MAX_SHEET_NAME_UTF16};
use ironcalc_base::expressions::lexer::util::get_tokens;
use ironcalc_base::expressions::token::TokenType;

/// The most characters the lexer is given: no A1 text of a stored formula is longer. A stored
/// reference grows the most as the shortest one to another sheet, `` `s!r,c` ``, written with a
/// name quoted and full of quotes and with the longest cell.
const MAX_CHARS: usize = MAX_FORMULA_UTF16.div_ceil("`s!r,c`".len())
    * (2 * MAX_SHEET_NAME_UTF16 + "!$XFD$1048576".len());
/// The lexer looks past a number or a quoted name by calling itself, once for each that follows.
const MAX_CHAIN: usize = 8;
/// The lexer counts a column name in an `i32`, which seven letters overflow.
const MAX_COLUMN_LETTERS: usize = 6;
/// The lexer copies the rest of the text at each `#`.
pub const MAX_HASHES: usize = 1_024;

/// One token and its bytes in the text.
pub(crate) struct Lexed {
    pub range: Range<usize>,
    pub token: TokenType,
}

/// The tokens of a formula in IronCalc's English locale, or `None` for a text the lexer must not
/// see. The engine never gets such a text, so it calculates to an error.
///
/// A word the lexer would read as a column too long to count is hidden from it, so that the
/// references around it are still found. The names in the tokens are the author's.
pub(crate) fn lex(formula: &str) -> Option<Vec<Lexed>> {
    let code = unquoted(formula)?;
    if !readable(&code) {
        return None;
    }
    let hidden = long_columns(&code);
    let given: Cow<'_, str> = if hidden.is_empty() {
        Cow::Borrowed(formula)
    } else {
        // `_` starts no column, and one character for one keeps the lexer's offsets.
        let mut hidden = hidden.iter().peekable();
        Cow::Owned(
            formula
                .chars()
                .enumerate()
                .map(|(at, c)| match hidden.next_if(|next| **next == at) {
                    Some(_) => '_',
                    None => c,
                })
                .collect(),
        )
    };
    // The lexer counts characters.
    let offsets: Vec<usize> = formula.char_indices().map(|(at, _)| at).collect();
    let byte = |index: i32| {
        let index = usize::try_from(index).ok()?;
        Some(offsets.get(index).copied().unwrap_or(formula.len()))
    };
    get_tokens(&given)
        .into_iter()
        .map(|marked| {
            let end = byte(marked.end)?;
            // A span starts with the blanks before its token.
            let text = formula.get(byte(marked.start)?..end)?.trim_start();
            Some(Lexed {
                range: end - text.len()..end,
                token: authored(marked.token, text),
            })
        })
        .collect()
}

/// The token with the names as `text` spells them, not as the lexer was given them.
fn authored(mut token: TokenType, text: &str) -> TokenType {
    match &mut token {
        TokenType::Ident(name) => text.clone_into(name),
        // Nothing is hidden inside quotes.
        TokenType::Reference { sheet, .. } | TokenType::Range { sheet, .. }
            if !text.starts_with('\'') =>
        {
            *sheet = text.split_once('!').map(|(name, _)| name.to_owned());
        }
        _ => {}
    }
    token
}

/// Whether the lexer reads the whole of a typed formula. An open string or sheet name is not read.
#[must_use]
pub fn readable_formula(formula: &str) -> bool {
    lex(formula).is_some_and(|lexed| {
        !lexed
            .iter()
            .any(|one| matches!(one.token, TokenType::Illegal(_)))
    })
}

/// Whether the lexer's own reading of the formula would count a column past what it can hold, so
/// the engine must not get it.
pub(crate) fn has_long_column(formula: &str) -> bool {
    unquoted(formula).is_some_and(|code| !long_columns(&code).is_empty())
}

fn readable(code: &[char]) -> bool {
    // `[` opens a table reference, which reads quotes as plain text and would hide them from here.
    // The workbook has no tables.
    !code.contains(&'[')
        && code.iter().filter(|c| **c == '#').count() <= MAX_HASHES
        && !long_chain(code)
}

/// The text with each string and quoted name blank after its quote, so that each character keeps
/// its place; `None` for a text longer than the lexer is given.
fn unquoted(formula: &str) -> Option<Vec<char>> {
    if formula.chars().nth(MAX_CHARS).is_some() {
        return None;
    }
    let mut chars = formula.chars().peekable();
    let mut code = Vec::with_capacity(formula.len());
    while let Some(c) = chars.next() {
        code.push(c);
        if matches!(c, '"' | '\'') {
            while let Some(inner) = chars.next() {
                code.push(' ');
                if inner == c {
                    // A doubled quote is one quote of the content.
                    if chars.next_if_eq(&c).is_none() {
                        break;
                    }
                    code.push(' ');
                }
            }
        }
    }
    Some(code)
}

/// Whether more than [`MAX_CHAIN`] numbers and quoted names stand with only blanks between them.
fn long_chain(code: &[char]) -> bool {
    let mut rest = code;
    let mut chain = 0;
    while let Some(first) = rest.first() {
        let mut length = 1;
        // A number may start with its point.
        if first.is_ascii_digit() || *first == '.' {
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

/// The place in the formula of the first character of each word that the lexer reads as a column,
/// after `$`, `!` or `:` or before `$`, and that has too many letters.
fn long_columns(code: &[char]) -> Vec<usize> {
    let mut at = 0_usize;
    code.chunk_by(|a, b| in_word(*a) && in_word(*b))
        .filter_map(|word| {
            let start = at;
            let before = start.checked_sub(1).and_then(|last| code.get(last));
            at += word.len();
            let column = matches!(before, Some('$' | '!' | ':')) || code.get(at) == Some(&'$');
            let long = word.split(|c| !c.is_ascii_alphanumeric()).any(|run| {
                run.iter().filter(|c| c.is_ascii_alphabetic()).count() > MAX_COLUMN_LETTERS
            });
            (column && long).then_some(start)
        })
        .collect()
}
