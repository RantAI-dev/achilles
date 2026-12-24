//! `office-worker <task> [args]`: the child in which the server reads and writes Office files, under
//! the limits of `achilles_office::OfficeWorker`. Standard input is the file, descriptor 3 takes
//! the result and the exit code says what went wrong. No runtime, no logging and no configuration.

use std::ffi::OsString;
use std::fs::OpenOptions;
use std::io::{self, Read, Write};
use std::panic::{self, AssertUnwindSafe};
use std::process::ExitCode;

use achilles_office::{OfficeError, RESULT_PATH, exit_code};

type Task = fn(&[String], &mut dyn Read) -> Result<Vec<u8>, OfficeError>;

fn task(name: &str) -> Option<Task> {
    match name {
        achilles_office::docx::EXPORT_DOCX => Some(achilles_office::docx::export_docx),
        achilles_sheet_files::EXPORT_CSV => Some(achilles_sheet_files::export_csv),
        achilles_sheet_files::IMPORT_SHEET => Some(achilles_sheet_files::import_sheet),
        _ => None,
    }
}

pub fn run_cli(args: &[OsString]) -> ExitCode {
    match answer(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => ExitCode::from(exit_code(&error)),
    }
}

fn answer(args: &[OsString]) -> Result<(), OfficeError> {
    let args: Vec<String> = args
        .iter()
        .map(|arg| arg.to_str().map(str::to_owned))
        .collect::<Option<_>>()
        .ok_or_else(|| internal("an argument is not UTF-8"))?;
    let [name, rest @ ..] = args.as_slice() else {
        return Err(internal("no task"));
    };
    let task = task(name).ok_or_else(|| internal("unknown task"))?;
    let result = guarded(task, rest, &mut io::stdin().lock())?;
    OpenOptions::new()
        .write(true)
        .open(RESULT_PATH)
        .and_then(|mut pipe| pipe.write_all(&result))
        .map_err(|error| internal(&error.to_string()))
}

/// The library a task reads a file with panics on some files it is given, so a panic is taken to be
/// the file's fault.
fn guarded(task: Task, args: &[String], input: &mut dyn Read) -> Result<Vec<u8>, OfficeError> {
    panic::catch_unwind(AssertUnwindSafe(|| task(args, input))).unwrap_or(Err(OfficeError::Invalid))
}

fn internal(cause: &str) -> OfficeError {
    OfficeError::Internal(cause.to_owned())
}

#[cfg(test)]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn a_task_that_panics_ends_as_an_invalid_file() {
        let panics: Task = |_, _| panic!("a file the library panics on");

        assert_eq!(
            guarded(panics, &[], &mut io::empty()),
            Err(OfficeError::Invalid)
        );
    }
}
