//! The limit on the names formulas look up, added up over a workbook before the importer and the
//! formula parser see it.

use achilles_office::OfficeError;
use achilles_sheet_codec::limits::MAX_REF_COL;

use crate::xlsx_tokens::{Words, weight, words};

/// The most columns of the tables of a workbook: four tables as wide as a sheet.
const MAX_TABLE_COLUMNS: u64 = 65_536;
/// Words times names: twice what 100,000 formulas of two names ask of 500 names.
const MAX_LOOKUPS: u64 = 150_000_000;

/// What a lookup can go through, and what the formulas so far asked of it. A long name counts
/// for more.
#[derive(Default)]
pub(crate) struct Lookups {
    names: u64,
    tables: u64,
    /// The columns of all tables, which a word in brackets may go through.
    columns: u64,
    asked: u64,
}

impl Lookups {
    pub(crate) fn name(&mut self, name: &str) {
        self.names += weight(name);
    }

    /// Takes up a table. A workbook holds only so many columns in its tables.
    pub(crate) fn table(&mut self, name: &str, columns: u64) -> Result<(), OfficeError> {
        self.tables += weight(name);
        self.columns = self.columns.saturating_add(columns);
        if columns > u64::from(MAX_REF_COL) || self.columns > MAX_TABLE_COLUMNS {
            return Err(OfficeError::PayloadTooLarge);
        }
        Ok(())
    }

    /// Takes up a formula the importer parses, which knows the names and the tables. `false` for
    /// one over the limit, which then asks nothing.
    pub(crate) fn importer(&mut self, formula: &str) -> bool {
        self.ask(formula, self.names + self.tables, self.columns)
    }

    /// The same for the formula of one cell as the reader parses it, which knows the tables.
    pub(crate) fn reader(&mut self, formula: &str) -> bool {
        self.ask(formula, self.tables, self.columns)
    }

    fn ask(&mut self, formula: &str, names: u64, columns: u64) -> bool {
        if names == 0 && columns == 0 {
            return true;
        }
        let Some(Words {
            names: outside,
            columns: inside,
        }) = words(formula)
        else {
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

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "tests")]

    use super::*;

    #[test]
    fn the_most_columns_of_the_tables() {
        let mut lookups = Lookups::default();
        assert!(lookups.table("Wide", 16_385).is_err());
        let mut lookups = Lookups::default();
        for _ in 0..4 {
            assert!(lookups.table("Full", 16_384).is_ok());
        }
        assert!(lookups.table("One", 1).is_err());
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
        lookups.table("Sales", 16_000).unwrap();
        let formula = vec!["x"; 1_000].join("+");
        let taken = (0..1_000).filter(|_| lookups.importer(&formula)).count();
        assert_eq!(taken as u64, MAX_LOOKUPS / (1_000 * 1_001));
        // A column in brackets goes through the columns, whatever the names are.
        let columns = vec!["[@Qty]"; 1_000].join("+");
        let mut lookups = Lookups::default();
        lookups.table("Sales", 16_000).unwrap();
        let taken = (0..1_000).filter(|_| lookups.importer(&columns)).count();
        assert_eq!(taken as u64, MAX_LOOKUPS / (1_000 * 16_000));
        // Both readers go through the columns.
        assert!(!lookups.reader(&columns));
        assert!(lookups.reader("A1+b"));
    }
}
