//! The values of a workbook, calculated by IronCalc.

use std::thread;

use achilles_sheet_codec::Workbook;

use crate::Values;
use crate::model::build;
use crate::read::read;

/// The stack of the calculation. The engine calls itself for each level of a formula, up to
/// [`crate::engine_text::MAX_TOKENS`] of them, which no default stack holds. The memory is only
/// reserved: a page is used once the calculation reaches it.
const STACK_BYTES: usize = 256 << 20;

/// Why a workbook was not calculated. A formula that cannot be parsed or calculated is not one of
/// these: its cell shows an error.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CalcError {
    #[error("the calculation engine refused the workbook")]
    Engine(String),
}

/// Calculates every sheet of the workbook once, on a thread of its own with a large stack.
///
/// The time zone is taken as UTC, whatever `workbook.time_zone` says. The engine reads the system
/// clock, which only `NOW` and `TODAY` let into a result.
///
/// # Errors
///
/// [`CalcError`] when the engine takes no model of this workbook, or the thread cannot be had.
pub fn evaluate(workbook: &Workbook) -> Result<Values, CalcError> {
    thread::scope(|scope| {
        thread::Builder::new()
            .name("sheet-calc".to_owned())
            .stack_size(STACK_BYTES)
            .spawn_scoped(scope, || calculate(workbook))
            .map_err(|error| CalcError::Engine(error.to_string()))?
            .join()
            .unwrap_or_else(|_| Err(CalcError::Engine("the engine stopped".to_owned())))
    })
}

fn calculate(workbook: &Workbook) -> Result<Values, CalcError> {
    let mut model = build(workbook).map_err(CalcError::Engine)?;
    model.evaluate();
    read(workbook, &model).map_err(CalcError::Engine)
}
