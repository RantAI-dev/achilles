//! Which formulas IronCalc may be given. It calls itself once for each level of a formula, and a
//! stack that runs out stops the process.

use achilles_sheet_codec::limits::{MAX_FORMULA_DEPTH, MAX_FORMULA_UTF16, MAX_REF_ROW};
use ironcalc_base::expressions::token::TokenType;

use crate::lex::{Lexed, has_long_column, lex};

/// A level of a formula takes at least one token, and a stored formula has fewer tokens than it
/// may have characters. The stack of the calculation is sized for this many.
pub(crate) const MAX_TOKENS: usize = MAX_FORMULA_UTF16;

/// What the engine gets in place of a formula it may not have.
pub(crate) const REFUSED: &str = "=#NAME?";

/// The A1 text itself, or [`REFUSED`].
#[cfg(test)]
pub(crate) fn engine_text(a1: String) -> String {
    engine_text_within(a1, usize::MAX)
}

/// [`engine_text`] for a stack that holds `max_nesting` levels of a formula.
pub(crate) fn engine_text_within(a1: String, max_nesting: usize) -> String {
    let taken = a1
        .strip_prefix('=')
        .is_some_and(|body| !body.trim().is_empty())
        && !has_long_column(&a1)
        && lex(&a1).is_some_and(|lexed| {
            takes(&lexed) && calls_are_safe(&lexed) && nesting(&lexed) <= max_nesting
        });
    if taken { a1 } else { REFUSED.to_owned() }
}

/// The most levels the engine's tree of a formula can have: in one argument, one for each token
/// that is no value and those of the deepest bracket in it; one more for the bracket around it.
/// Arguments stand beside one another. The first token is the `=`.
fn nesting(lexed: &[Lexed]) -> usize {
    #[derive(Default)]
    struct Open {
        operators: usize,
        inner: usize,
        earlier: usize,
    }
    impl Open {
        fn deepest(&self) -> usize {
            self.earlier.max(self.operators + self.inner)
        }
    }
    let mut outer: Vec<Open> = Vec::new();
    let mut now = Open::default();
    let close = |outer: &mut Vec<Open>, now: &mut Open| {
        let levels = now.deepest() + 1;
        if let Some(mut around) = outer.pop() {
            around.inner = around.inner.max(levels);
            *now = around;
        }
    };
    for one in lexed.iter().skip(1) {
        match one.token {
            TokenType::Number(_)
            | TokenType::String(_)
            | TokenType::Boolean(_)
            | TokenType::Error(_)
            | TokenType::Ident(_)
            | TokenType::Reference { .. }
            | TokenType::Range { .. } => {}
            TokenType::LeftParenthesis | TokenType::LeftBrace => {
                outer.push(std::mem::take(&mut now));
            }
            TokenType::RightParenthesis | TokenType::RightBrace => close(&mut outer, &mut now),
            TokenType::Comma | TokenType::Semicolon => {
                now.earlier = now.deepest();
                now.operators = 0;
                now.inner = 0;
            }
            _ => now.operators += 1,
        }
    }
    // The engine closes a bracket that was left open.
    while !outer.is_empty() {
        close(&mut outer, &mut now);
    }
    now.deepest()
}

fn takes(lexed: &[Lexed]) -> bool {
    let mut depth = 0_usize;
    lexed.len() <= MAX_TOKENS
        && lexed.iter().all(|one| match &one.token {
            // The parser drops what follows the last expression it reads, so an illegal token may
            // go unseen.
            TokenType::Illegal(_) => false,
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
        // A LAMBDA can call itself with no end, and the engine sets no bound.
        && !calls(lexed).any(|(name, _)| is_function(name, "LAMBDA"))
}

/// The name of each call, with the tokens from its `(` on. A name no `(` follows is no call: it
/// may be a defined name.
fn calls(lexed: &[Lexed]) -> impl Iterator<Item = (&str, &[Lexed])> {
    lexed.iter().enumerate().filter_map(|(at, one)| {
        let TokenType::Ident(name) = &one.token else {
            return None;
        };
        let after = lexed.get(at + 1..)?;
        matches!(after.first()?.token, TokenType::LeftParenthesis).then_some((name.as_str(), after))
    })
}

/// Whether `name` calls `function`, with or without a file format's prefixes. The engine strips
/// each as often as it repeats.
fn is_function(name: &str, function: &str) -> bool {
    let mut bare = name;
    while let Some(rest) = ["_xlfn.", "_xlws.", "_xlpm."].iter().find_map(|prefix| {
        let (start, rest) = bare.split_at_checked(prefix.len())?;
        start.eq_ignore_ascii_case(prefix).then_some(rest)
    }) {
        bare = rest;
    }
    bare.eq_ignore_ascii_case(function)
}

/// Functions of IronCalc 0.9.1 that panic on some value they are handed, some only where overflow
/// is checked. Made by reading it for unchecked date, width, count, index and slice arithmetic, and
/// by calling its functions with extreme values. The search was not exhaustive: make it again when
/// the engine changes.
pub(crate) const PANICS_ON_A_VALUE: &[&str] = &[
    "BASE",
    "BESSELI",
    "BESSELJ",
    "BETAINV",
    "CHOOSECOLS",
    "CHOOSEROWS",
    "DATE",
    "DAVERAGE",
    "DB",
    "DCOUNT",
    "DCOUNTA",
    "DGET",
    "DMAX",
    "DMIN",
    "DOLLAR",
    "DPRODUCT",
    "DROP",
    "DSTDEV",
    "DSTDEVP",
    "DSUM",
    "DVAR",
    "DVARP",
    "EDATE",
    "EXPAND",
    "F.DIST.RT",
    "FDIST",
    "FIXED",
    "MULTINOMIAL",
    "OFFSET",
    "PERMUT",
    "TAKE",
    "TEXT",
    "TEXTAFTER",
    "TEXTBEFORE",
    "TEXTSPLIT",
];

/// Whether `a1` calls one of [`PANICS_ON_A_VALUE`]. A name in a string is no call.
pub(crate) fn calls_a_panicking_function(a1: &str) -> bool {
    lex(a1).is_some_and(|lexed| {
        calls(&lexed).any(|(name, _)| {
            PANICS_ON_A_VALUE
                .iter()
                .any(|function| is_function(name, function))
        })
    })
}

/// Calls the engine panics on, or takes all memory for. `WRAPCOLS` and `WRAPROWS` make a list as
/// long as the count they are given, so a number no larger than a column is tall is the only count
/// they get: `WRAPCOLS(.., B1)` is refused, as a count from a cell can ask for any length. `XNPV`
/// reads a third argument it does not ask for.
fn calls_are_safe(lexed: &[Lexed]) -> bool {
    calls(lexed).all(|(name, after)| {
        if is_function(name, "WRAPCOLS") || is_function(name, "WRAPROWS") {
            let count = arguments(after).and_then(|all| all.get(1).copied());
            matches!(
                count,
                Some([Lexed { token: TokenType::Number(count), .. }])
                    if *count <= f64::from(MAX_REF_ROW)
            )
        } else {
            !is_function(name, "XNPV") || arguments(after).is_some_and(|all| all.len() == 3)
        }
    })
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
