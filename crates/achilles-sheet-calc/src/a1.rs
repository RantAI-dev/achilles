//! A stored formula to A1 text, for display and for the calculation.

use std::collections::HashSet;
use std::fmt::Write as _;

use achilles_sheet_codec::formula::{Reference, Token, tokens};
use achilles_sheet_codec::{Resolved, Resolver};
use ironcalc_base::expressions::token::TokenType;
use ironcalc_base::expressions::utils::{number_to_column, quote_name};

use crate::lex::lex;

const BROKEN: &str = "#REF!";

/// The A1 form of a stored formula on the sheet at index `sheet` of the resolver's workbook (an
/// index past the last sheet for a workbook-wide name). Every token becomes what it resolves to,
/// spelled as IronCalc spells it, or `#REF!`.
///
/// Text outside a token that IronCalc's lexer reads as a reference would not follow inserts, so it
/// reads as `#REF!` too and never as that cell.
#[must_use]
pub fn to_a1(formula: &str, resolver: &Resolver<'_>, sheet: usize) -> String {
    let sheets = &resolver.workbook().sheets;
    write_a1(formula, resolver, sheet, &|index| {
        sheets.get(index).map(|sheet| sheet.name.as_str())
    })
    .text
}

/// A stored formula in A1 text.
pub(crate) struct A1 {
    pub text: String,
    /// Whether the formula held a reference outside any token, now written `#REF!`.
    pub bare: bool,
}

/// [`to_a1`] with the sheet names of the caller's choice.
pub(crate) fn write_a1<'n>(
    formula: &str,
    resolver: &Resolver<'_>,
    sheet: usize,
    name_of: &dyn Fn(usize) -> Option<&'n str>,
) -> A1 {
    let mut text = String::with_capacity(formula.len());
    let mut written = HashSet::new();
    let mut from = 0;
    // A text that is no stored form has no tokens, and its references are all bare.
    for token in tokens(formula).unwrap_or_default() {
        text.push_str(formula.get(from..token.range.start).unwrap_or_default());
        let start = text.len();
        let spelled = spell(resolver, sheet, &token, name_of);
        text.push_str(spelled.as_deref().unwrap_or(BROKEN));
        written.insert((start, text.len()));
        from = token.range.end;
    }
    text.push_str(formula.get(from..).unwrap_or_default());
    break_bare(text, &written)
}

/// Writes `#REF!` over each reference the lexer reads that is not exactly what a token wrote. A
/// text the lexer must not see stays: the engine never gets it either.
fn break_bare(text: String, written: &HashSet<(usize, usize)>) -> A1 {
    let bare: Vec<_> = lex(&text)
        .unwrap_or_default()
        .into_iter()
        .filter(|lexed| {
            matches!(
                lexed.token,
                TokenType::Reference { .. } | TokenType::Range { .. }
            ) && !written.contains(&(lexed.range.start, lexed.range.end))
        })
        .map(|lexed| lexed.range)
        .collect();
    if bare.is_empty() {
        return A1 { text, bare: false };
    }
    let mut masked = String::with_capacity(text.len());
    let mut from = 0;
    for range in bare {
        masked.push_str(text.get(from..range.start).unwrap_or_default());
        masked.push_str(BROKEN);
        from = range.end;
    }
    masked.push_str(text.get(from..).unwrap_or_default());
    A1 {
        text: masked,
        bare: true,
    }
}

/// What a token points at, or `None` when that is gone.
fn spell<'n>(
    resolver: &Resolver<'_>,
    own: usize,
    token: &Token,
    name_of: &dyn Fn(usize) -> Option<&'n str>,
) -> Option<String> {
    let (sheet, ends) = match resolver.resolve(own, token) {
        Resolved::Ref => return None,
        Resolved::Cell { sheet, at } => {
            let Reference::Cell(one) = &token.reference else {
                return None;
            };
            let row = Some((at.row, one.row.absolute));
            (sheet, corner(row, Some((at.col, one.col.absolute)))?)
        }
        Resolved::Area { sheet, area } => {
            // A `$` stays with its end when the ends changed places.
            let (rows_swapped, cols_swapped) = resolver.ends_swapped(own, token);
            let marks = |swapped: bool, first: bool, last: bool| {
                if swapped {
                    (last, first)
                } else {
                    (first, last)
                }
            };
            let (first, last) = match &token.reference {
                Reference::Range(first, last) => {
                    let (top, bottom) = marks(rows_swapped, first.row.absolute, last.row.absolute);
                    let (left, right) = marks(cols_swapped, first.col.absolute, last.col.absolute);
                    (
                        corner(Some((area.top, top)), Some((area.left, left)))?,
                        corner(Some((area.bottom, bottom)), Some((area.right, right)))?,
                    )
                }
                Reference::Columns(first, last) => {
                    let (left, right) = marks(cols_swapped, first.absolute, last.absolute);
                    (
                        corner(None, Some((area.left, left)))?,
                        corner(None, Some((area.right, right)))?,
                    )
                }
                Reference::Rows(first, last) => {
                    let (top, bottom) = marks(rows_swapped, first.absolute, last.absolute);
                    (
                        corner(Some((area.top, top)), None)?,
                        corner(Some((area.bottom, bottom)), None)?,
                    )
                }
                Reference::Cell(_) => return None,
            };
            (sheet, format!("{first}:{last}"))
        }
    };
    if token.sheet.is_none() {
        return Some(ends);
    }
    Some(format!("{}!{ends}", quote_name(name_of(sheet)?)))
}

/// `[$]column[$]row`, either of the two left out for a whole row or column. Each is a number and
/// whether it is absolute.
fn corner(row: Option<(u32, bool)>, col: Option<(u32, bool)>) -> Option<String> {
    let mark = |absolute: bool| if absolute { "$" } else { "" };
    let mut text = String::new();
    if let Some((number, absolute)) = col {
        let letters = number_to_column(i32::try_from(number).ok()?)?;
        write!(text, "{}{letters}", mark(absolute)).ok()?;
    }
    if let Some((number, absolute)) = row {
        write!(text, "{}{number}", mark(absolute)).ok()?;
    }
    Some(text)
}
