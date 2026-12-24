//! The limit on the names formulas look up. For a word of a formula that may be a name, the
//! importer and the formula parser go through the defined names and the tables one by one, so what
//! the formulas of a workbook ask for is added up and bounded before either of them sees it.

use achilles_sheet_codec::limits::MAX_NAME_LEN;

use crate::xlsx_sheet::position;

/// Words times names: twice what 100,000 formulas of two names ask of 500 names.
const MAX_LOOKUPS: u64 = 150_000_000;
/// The bytes of a word or a name that are compared for the price of one.
const BYTES_OF_ONE: usize = 32;

/// What a lookup can go through, and what the formulas so far asked of it. Each name counts by its
/// length, as each comparison reads it.
#[derive(Default)]
pub(crate) struct Lookups {
    names: u64,
    tables: u64,
    /// The columns of the widest table, which a word in brackets goes through.
    columns: u64,
    asked: u64,
}

fn weight(text: &str) -> u64 {
    1 + (text.len() / BYTES_OF_ONE) as u64
}

impl Lookups {
    pub(crate) fn name(&mut self, name: &str) {
        self.names += weight(name);
    }

    pub(crate) fn table(&mut self, name: &str, columns: u64) {
        self.tables += weight(name);
        self.columns = self.columns.max(columns);
    }

    /// Takes up a formula the importer parses, which knows the names and the tables. `false` for
    /// one over the limit, which then asks nothing.
    pub(crate) fn importer(&mut self, formula: &str) -> bool {
        self.ask(formula, self.names + self.tables, self.columns)
    }

    /// The same for the formula of one cell as the reader parses it, which knows the tables.
    pub(crate) fn reader(&mut self, formula: &str) -> bool {
        self.ask(formula, self.tables, 0)
    }

    fn ask(&mut self, formula: &str, names: u64, columns: u64) -> bool {
        if names == 0 && columns == 0 {
            return true;
        }
        let Some((outside, inside)) = words(formula) else {
            return false;
        };
        let cost = outside
            .saturating_mul(names)
            .saturating_add(inside.saturating_mul(columns));
        let asked = self.asked.saturating_add(cost);
        if asked > MAX_LOOKUPS {
            return false;
        }
        self.asked = asked;
        true
    }
}

/// The words of `formula` that may be looked up, by weight: those outside brackets, which may be
/// names, and those inside, which may be columns. `None` when one is longer than a name.
fn words(formula: &str) -> Option<(u64, u64)> {
    let starts = |c: char| c.is_alphabetic() || matches!(c, '_' | '$');
    let goes_on = |c: char| c.is_alphanumeric() || matches!(c, '_' | '.' | '$');
    let (mut outside, mut inside, mut depth) = (0_u64, 0_u64, 0_u32);
    let mut chars = formula.char_indices();
    while let Some((at, c)) = chars.next() {
        match c {
            // A text, or the quoted name of a sheet.
            '"' | '\'' if depth == 0 => {
                chars.find(|(_, end)| *end == c);
            }
            // In brackets an apostrophe takes the next character as it is.
            '\'' => {
                chars.next();
            }
            '[' => depth += 1,
            ']' => depth = depth.saturating_sub(1),
            c if starts(c) => {
                let rest = formula.get(at..).unwrap_or_default();
                let end = rest.find(|c| !goes_on(c)).unwrap_or(rest.len());
                let (word, after) = rest.split_at_checked(end).unwrap_or((rest, ""));
                for _ in word.chars().skip(1) {
                    chars.next();
                }
                // A function, a sheet or a cell is no name.
                if after.starts_with(['(', '!']) || position(word).is_some() {
                    continue;
                }
                for piece in word.split('$').filter(|piece| !piece.is_empty()) {
                    if piece.chars().count() > MAX_NAME_LEN {
                        return None;
                    }
                    if depth == 0 {
                        outside += weight(piece);
                    } else {
                        inside += weight(piece);
                    }
                }
            }
            _ => {}
        }
    }
    Some((outside, inside))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_words_a_formula_may_look_up() {
        for (formula, found) in [
            ("Rate*A1+$B$2", (1, 0)),
            ("SUM(Rate,Other!C3)&\"not this\"", (1, 0)),
            ("'My sheet'!A1+Tax_2", (1, 0)),
            ("SUM(Table1[Amount])", (1, 1)),
            ("[@Unit]*[@['#Qty]]", (0, 2)),
            ("A:A+rate", (3, 0)),
        ] {
            assert_eq!(words(formula), Some(found), "{formula}");
        }
        assert_eq!(words(&"n".repeat(MAX_NAME_LEN + 1)), None);
    }

    #[test]
    fn an_honest_workbook_stays_within() {
        let mut lookups = Lookups::default();
        (0..500).for_each(|n| lookups.name(&format!("name_{n}")));
        for row in 0..100_000 {
            assert!(lookups.importer("name_1*name_499+A1"), "{row}");
        }
    }

    #[test]
    fn the_formulas_of_a_workbook_stop_at_the_limit() {
        let mut lookups = Lookups::default();
        (0..1_000).for_each(|n| lookups.name(&format!("n{n}")));
        lookups.table("Sales", 16_000);
        let formula = vec!["x"; 1_000].join("+");
        let taken = (0..1_000).filter(|_| lookups.importer(&formula)).count();
        assert_eq!(taken as u64, MAX_LOOKUPS / (1_000 * 1_001));
        // A column in brackets goes through the columns, whatever the names are.
        let columns = vec!["[@Qty]"; 1_000].join("+");
        let mut lookups = Lookups::default();
        lookups.table("Sales", 16_000);
        let taken = (0..1_000).filter(|_| lookups.importer(&columns)).count();
        assert_eq!(taken as u64, MAX_LOOKUPS / (1_000 * 16_000));
        assert!(lookups.reader(&columns));
    }
}
