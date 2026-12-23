//! A stored formula to A1 text, for display and for the calculation.

use achilles_sheet_codec::Resolver;

/// The A1 form of a stored formula on the sheet at index `sheet` of the resolver's workbook (an
/// index past the last sheet for a workbook-wide name). Every token becomes what it resolves to,
/// spelled as IronCalc spells it, or `#REF!`.
///
/// Text outside a token that IronCalc's lexer reads as a reference would not follow inserts, so it
/// reads as `#REF!` too and never as that cell.
#[expect(clippy::todo, reason = "the body comes with the build")]
#[must_use]
pub fn to_a1(formula: &str, resolver: &Resolver<'_>, sheet: usize) -> String {
    let _ = (formula, resolver, sheet);
    todo!()
}
