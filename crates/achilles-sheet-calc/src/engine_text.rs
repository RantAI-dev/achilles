//! Which formulas IronCalc may be given. It calls itself once for each level of a formula, and a
//! stack that runs out stops the process.

use achilles_sheet_codec::limits::{MAX_FORMULA_DEPTH, MAX_FORMULA_UTF16, MAX_REF_ROW};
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
        && lex(&a1).is_some_and(|lexed| takes(&lexed) && calls_are_safe(&lexed));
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
            TokenType::Ident(name) => !is_function(name, "LAMBDA"),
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

/// Whether `name` calls `function`, with or without a file format's prefix such as `_xlfn.`.
fn is_function(name: &str, function: &str) -> bool {
    name.rsplit('.')
        .next()
        .is_some_and(|last| last.eq_ignore_ascii_case(function))
}

/// Calls the engine panics on. `WRAPCOLS` and `WRAPROWS` make a list as long as the count they are
/// given, so a number no larger than a column is tall is the only count they get. `XNPV` reads a
/// third argument it does not ask for.
fn calls_are_safe(lexed: &[Lexed]) -> bool {
    let mut rest = lexed;
    while let Some((first, after)) = rest.split_first() {
        rest = after;
        let TokenType::Ident(name) = &first.token else {
            continue;
        };
        if is_function(name, "WRAPCOLS") || is_function(name, "WRAPROWS") {
            let count = arguments(after).and_then(|all| all.get(1).copied());
            if !matches!(
                count,
                Some([Lexed { token: TokenType::Number(count), .. }])
                    if *count <= f64::from(MAX_REF_ROW)
            ) {
                return false;
            }
        } else if is_function(name, "XNPV") && arguments(after).is_none_or(|all| all.len() != 3) {
            return false;
        }
    }
    true
}

/// The tokens of each argument of the call whose `(` starts `lexed`.
fn arguments(lexed: &[Lexed]) -> Option<Vec<&[Lexed]>> {
    let mut depth = 0_usize;
    let mut start = 1;
    let mut found = Vec::new();
    for (at, one) in lexed.iter().enumerate() {
        match one.token {
            TokenType::LeftParenthesis | TokenType::LeftBrace => depth += 1,
            TokenType::Comma if depth == 1 => {
                found.push(lexed.get(start..at)?);
                start = at + 1;
            }
            TokenType::RightParenthesis | TokenType::RightBrace => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    found.push(lexed.get(start..at)?);
                    return Some(found);
                }
            }
            _ => {}
        }
    }
    // The engine closes a last bracket that was left open.
    None
}
