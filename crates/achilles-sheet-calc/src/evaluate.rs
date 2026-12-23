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
    /// The thread of the calculation cannot be had, as when its stack no longer fits the address
    /// space.
    #[error("the calculation thread cannot be started")]
    NoThread(String),
}

/// Calculates every sheet of the workbook, on a thread of its own with a large stack.
///
/// A value can make the engine panic, which no reading of a formula shows. The workbook is then
/// calculated a second time with `#NUM!` for every formula that calls a function known to do so, so
/// that the other cells keep their values. A panic that list misses happens again and is an error
/// of the whole workbook. The process's panic hook still prints each panic to standard error, and a
/// message can quote the text of a cell.
///
/// The time zone is taken as UTC, whatever `workbook.time_zone` says. The engine reads the system
/// clock, which only `NOW` and `TODAY` let into a result.
///
/// # Errors
///
/// [`CalcError::Engine`] when the engine takes no model of this workbook or panics the second time
/// too, [`CalcError::NoThread`] when the thread cannot be had.
pub fn evaluate(workbook: &Workbook) -> Result<Values, CalcError> {
    attempt(workbook, false)
        .or_else(|| attempt(workbook, true))
        .unwrap_or_else(|| Err(CalcError::Engine("the engine stopped".to_owned())))
}

/// One calculation, or `None` when the engine panicked.
pub(crate) fn attempt(
    workbook: &Workbook,
    refuse_panicking: bool,
) -> Option<Result<Values, CalcError>> {
    thread::scope(|scope| {
        let spawned = thread::Builder::new()
            .name("sheet-calc".to_owned())
            .stack_size(STACK_BYTES)
            .spawn_scoped(scope, move || calculate(workbook, refuse_panicking));
        match spawned {
            Ok(running) => running.join().ok(),
            Err(error) => Some(Err(CalcError::NoThread(error.to_string()))),
        }
    })
}

fn calculate(workbook: &Workbook, refuse_panicking: bool) -> Result<Values, CalcError> {
    let mut model = build(workbook, refuse_panicking).map_err(CalcError::Engine)?;
    model.evaluate();
    read(workbook, &model).map_err(CalcError::Engine)
}
