//! A typed formula moved to a new structure of the workbook.

use achilles_sheet_codec::Workbook;
use ironcalc_base::expressions::token::TokenType;

use crate::lex::lex;
use crate::{Stabilizer, to_a1};

/// The typed `text` of a formula on the sheet `sheet`, finished or not, with each reference the
/// lexer finds moved from `before` to `after`: the same cells by the names and positions they have
/// now, and `#REF!` once they are gone. A reference that reads the same in both stays as typed, and
/// so does every other character, all of a text the lexer does not read included.
///
/// `caret` and the caret returned are bytes into the text. It stays beside its characters, and goes
/// to the end of a reference it stood in that changed.
#[must_use]
pub fn retarget(
    text: &str,
    caret: usize,
    sheet: &str,
    before: &Workbook,
    after: &Workbook,
) -> (String, usize) {
    let own = |workbook: &Workbook| {
        let found = workbook.sheets.iter().position(|one| one.id == sheet);
        found.unwrap_or(workbook.sheets.len())
    };
    let (typed_on, moved_to) = (own(before), own(after));
    let stabilizer = Stabilizer::new(before);
    let (old, new) = (before.resolver(), after.resolver());
    let caret = caret.min(text.len());
    let mut out = String::with_capacity(text.len());
    let mut to = caret;
    let mut from = 0;
    for one in lex(text).unwrap_or_default() {
        if !matches!(
            one.token,
            TokenType::Reference { .. } | TokenType::Range { .. }
        ) {
            continue;
        }
        let range = one.range;
        let (Some(kept), Some(typed)) = (text.get(from..range.start), text.get(range.clone()))
        else {
            continue;
        };
        let Ok(stored) = stabilizer.to_stable(&format!("={typed}"), typed_on) else {
            continue;
        };
        let now = to_a1(&stored, &new, moved_to);
        if now == to_a1(&stored, &old, typed_on) {
            continue;
        }
        let now = now.strip_prefix('=').unwrap_or(&now);
        out.push_str(kept);
        out.push_str(now);
        if caret > range.end {
            to = out.len() + (caret - range.end);
        } else if caret > range.start {
            to = out.len();
        }
        from = range.end;
    }
    out.push_str(text.get(from..).unwrap_or_default());
    (out, to)
}
