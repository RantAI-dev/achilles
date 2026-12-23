//! Runs one Office task in a process of its own. A file from another person can make the parse or
//! the calculation use all memory, run for hours or abort, which nothing inside the server stops.

mod exit;
mod shell;
mod supervise;

use std::ops::Deref;
use std::path::PathBuf;
use std::time::Duration;

use tokio::sync::oneshot;

use crate::error::OfficeError;
pub use exit::exit_code;

/// The subcommand of the program that runs one task.
pub const SUBCOMMAND: &str = "office-worker";

/// Where the program writes its result. Not standard output, which the child sends to nowhere:
/// a library that prints a line there would corrupt the result.
pub const RESULT_PATH: &str = "/dev/fd/3";

/// What one child may use. The limits bound that one process. A task starts no process of its own,
/// which neither the kill nor the limits would reach. Outside Linux the address space has no limit.
/// The child also asks to be ended first when the machine runs out of memory, which is a preference
/// and no limit: the program starts without it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChildLimits {
    /// Wall time from the start of the child.
    pub wall: Duration,
    /// Memory the task may use, without the stacks and what the program itself needs.
    pub heap_bytes: u64,
    /// The most bytes the child may answer.
    pub output_bytes: u64,
}

/// Starts the children. A child keeps the server alive through a file that makes a task use too
/// much, run too long or abort. It is no wall against a task whose code is taken over: it runs as
/// the server's user and reaches what that user reaches, `/proc` and the network included.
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

    /// Runs `task` with `args` on `input` and returns what the child wrote to [`RESULT_PATH`].
    ///
    /// `hold` is dropped once the child is gone, also when the caller drops this future first. Pass
    /// the [`crate::OfficePermit`] of the job, or an `Arc` of it: the runner takes none. Only when
    /// the runtime itself shuts down is the child killed without anybody waiting for it.
    ///
    /// `input` is a `Vec<u8>`, or a shared one such as `Arc<Vec<u8>>` for a caller that needs the
    /// bytes again. The limits say what one process may use, and nothing of what it may reach (see
    /// [`OfficeWorker`]).
    ///
    /// # Errors
    ///
    /// The task's own [`OfficeError::Invalid`], [`OfficeError::PayloadTooLarge`],
    /// [`OfficeError::UnsupportedMediaType`] or [`OfficeError::UnsafeXml`];
    /// [`OfficeError::PayloadTooLarge`] also when a limit ends the child;
    /// [`OfficeError::Overloaded`] when somebody else killed it or the machine could not start it;
    /// else [`OfficeError::Internal`].
    pub async fn run(
        &self,
        hold: impl Send + 'static,
        task: &str,
        args: &[&str],
        input: impl Deref<Target: AsRef<[u8]>> + Send + 'static,
        limits: ChildLimits,
    ) -> Result<Vec<u8>, OfficeError> {
        let args: Vec<String> = args.iter().map(|&arg| arg.to_owned()).collect();
        let command = shell::command(&self.program, task, &args, limits);
        let (reply, answer) = oneshot::channel();
        // A task of its own holds the child, so a caller that goes away leaves none behind.
        tokio::spawn(supervise::supervise(
            command,
            hold,
            task.to_owned(),
            input,
            limits,
            reply,
        ));
        answer.await.unwrap_or_else(|_| {
            Err(OfficeError::Internal(
                "the office child's task ended without an answer".to_owned(),
            ))
        })
    }
}
