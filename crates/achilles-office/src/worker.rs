//! Runs one Office task in a process of its own. A file from another person can make the parse or
//! the calculation use all memory, run for hours or abort, which nothing inside the server stops.

use std::path::PathBuf;
use std::time::Duration;

use crate::error::OfficeError;

/// The subcommand of the program that runs one task.
pub const SUBCOMMAND: &str = "office-worker";

/// What one child may use.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChildLimits {
    /// Wall time from the start of the child.
    pub wall: Duration,
    /// Memory the task may use, without the stacks and what the program itself needs.
    pub heap_bytes: u64,
    /// The most bytes the child may answer.
    pub output_bytes: u64,
}

/// Starts the children.
#[derive(Clone, Debug)]
pub struct OfficeWorker {
    program: PathBuf,
}

impl OfficeWorker {
    /// The running binary as the program, also after a deploy replaced its file.
    ///
    /// # Errors
    ///
    /// [`OfficeError::Internal`] when the platform cannot name the running binary.
    pub fn from_current_process() -> Result<Self, OfficeError> {
        if cfg!(target_os = "linux") {
            // Not `/proc/self`: in the child that would be the shell that sets the limits.
            return Ok(Self::with_program(format!(
                "/proc/{}/exe",
                std::process::id()
            )));
        }
        std::env::current_exe()
            .map(Self::with_program)
            .map_err(|error| OfficeError::Internal(error.to_string()))
    }

    /// Another program, for tests. The path is absolute: the child's working directory is `/`.
    #[must_use]
    pub fn with_program(path: impl Into<PathBuf>) -> Self {
        Self {
            program: path.into(),
        }
    }

    /// Runs `task` with `args` on `input` and returns what the child wrote to standard output.
    ///
    /// `hold` is dropped once the child is gone, also when the caller drops this future first. Pass
    /// the [`crate::OfficePermit`] of the job, or an `Arc` of it: the runner takes none.
    ///
    /// # Errors
    ///
    /// The task's own [`OfficeError::Invalid`], [`OfficeError::PayloadTooLarge`],
    /// [`OfficeError::UnsupportedMediaType`] or [`OfficeError::UnsafeXml`];
    /// [`OfficeError::PayloadTooLarge`] also when a limit ends the child;
    /// [`OfficeError::Overloaded`] when somebody else killed it; else [`OfficeError::Internal`].
    pub async fn run(
        &self,
        hold: impl Send + 'static,
        task: &str,
        args: &[&str],
        input: Vec<u8>,
        limits: ChildLimits,
    ) -> Result<Vec<u8>, OfficeError> {
        let _ = (&self.program, task, args, input, limits);
        drop(hold);
        Err(OfficeError::Internal(
            "the office child is not built yet".to_owned(),
        ))
    }
}
