//! The values of a workbook, calculated by IronCalc.

use achilles_sheet_codec::Workbook;

use crate::Values;

/// Why a workbook was not calculated. A formula that cannot be parsed or calculated is not one of
/// these: its cell shows an error.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CalcError {
    #[error("the calculation engine refused the workbook")]
    Engine(String),
}

/// Calculates every sheet of the workbook once.
///
/// The time zone is taken as UTC, whatever `workbook.time_zone` says. The engine reads the system
/// clock, which only `NOW` and `TODAY` let into a result.
///
/// # Errors
///
/// [`CalcError`] when the engine takes no model of this workbook.
#[expect(clippy::todo, reason = "the body comes with the build")]
pub fn evaluate(workbook: &Workbook) -> Result<Values, CalcError> {
    let _ = workbook;
    todo!()
}
