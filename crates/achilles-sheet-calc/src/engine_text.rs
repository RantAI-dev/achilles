//! Which formulas IronCalc may be given. It calls itself once for each level of a formula, and a
//! stack that runs out stops the process.

use achilles_sheet_codec::limits::{MAX_FORMULA_DEPTH, MAX_FORMULA_UTF16};
use ironcalc_base::expressions::token::TokenType;

use crate::lex::{Lexed, lex};

/// A level of a formula takes at least one token, and a stored formula has fewer tokens than it
/// may have characters. The stack of the calculation is sized for this many.
pub(crate) const MAX_TOKENS: usize = MAX_FORMULA_UTF16;

/// What the engine gets in place of a formula it may not have.
pub(crate) const REFUSED: &str = "=#NAME?";

/// The A1 text itself, or [`REFUSED`].
pub(crate) fn engine_text(a1: String) -> String {
    let taken = a1
        .strip_prefix('=')
        .is_some_and(|body| !body.trim().is_empty())
        && lex(&a1).is_some_and(|lexed| takes(&lexed));
    if taken { a1 } else { REFUSED.to_owned() }
}

fn takes(lexed: &[Lexed]) -> bool {
    let mut depth = 0_usize;
    lexed.len() <= MAX_TOKENS
        && lexed.iter().all(|one| match &one.token {
            // The parser drops what follows the last expression it reads, so an illegal token may
            // go unseen.
            TokenType::Illegal(_) => false,
            // A LAMBDA can call itself with no end, and the engine sets no bound.
            TokenType::Ident(name) => !name
                .rsplit('.')
                .next()
                .is_some_and(|last| last.eq_ignore_ascii_case("LAMBDA")),
            TokenType::LeftParenthesis | TokenType::LeftBrace => {
                depth += 1;
                depth <= MAX_FORMULA_DEPTH
            }
            TokenType::RightParenthesis | TokenType::RightBrace => {
                depth = depth.saturating_sub(1);
                true
            }
            _ => true,
        })
}
