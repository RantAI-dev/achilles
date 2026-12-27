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

/// How deeply one formula may nest in [`evaluate_here`]: a level for each operator of an argument
/// and for each bracket around it. The stack of a browser holds far fewer than [`evaluate`]'s does.
pub const HERE_MAX_NESTING: usize = 256;

/// How far the engine follows a chain of cells in [`evaluate_here`] before it unwinds and goes on
/// from there, which changes no value. Each cell of a chain also takes the browser's own stack,
/// which no limit of the engine counts, and the formula at the end of it may be nested as far as
/// [`HERE_MAX_NESTING`]. With the engine's own limits a Web Worker of Chromium ran out at half the
/// nesting that one formula alone had.
const HERE_CHAIN_CELLS: usize = 16;
const HERE_CHAIN_BYTES: usize = 64 * 1024;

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

/// [`evaluate`] for a build without threads and with a small stack, such as WebAssembly: it
/// calculates on the calling thread and catches nothing, so a panic reaches the caller. A formula
/// nested past [`HERE_MAX_NESTING`] shows `#NAME?`. A chain of cells that read one another has no
/// bound: the engine unwinds and replays it.
///
/// With `careful`, a formula that calls a function known to panic shows `#NUM!`, as in the second
/// calculation of [`evaluate`]: for the next try after a panic.
///
/// # Errors
///
/// [`CalcError`] when the engine takes no model of this workbook.
pub fn evaluate_here(workbook: &Workbook, careful: bool) -> Result<Values, CalcError> {
    calculate(workbook, careful, true)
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
            .spawn_scoped(scope, move || calculate(workbook, refuse_panicking, false));
        match spawned {
            Ok(running) => running.join().ok(),
            Err(error) => Some(Err(CalcError::NoThread(error.to_string()))),
        }
    })
}

fn calculate(workbook: &Workbook, refuse_panicking: bool, here: bool) -> Result<Values, CalcError> {
    let max_nesting = if here { HERE_MAX_NESTING } else { usize::MAX };
    let mut model = build(workbook, refuse_panicking, max_nesting).map_err(CalcError::Engine)?;
    if here {
        model.set_max_evaluation_depth(HERE_CHAIN_CELLS);
        model.set_max_evaluation_stack(HERE_CHAIN_BYTES);
    }
    model.evaluate();
    read(workbook, &model).map_err(CalcError::Engine)
}
