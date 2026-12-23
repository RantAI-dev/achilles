//! One child from start to end: its pipes, its limits and what its end means.

use std::process::ExitStatus;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::oneshot;
use tokio::time::Instant;

use super::{ChildLimits, exit};
use crate::error::OfficeError;
use crate::semaphore::QUEUE_WAIT_TIMEOUT;

type Reply = oneshot::Sender<Result<Vec<u8>, OfficeError>>;

/// How a run ended.
enum End {
    Exited(ExitStatus, Vec<u8>),
    TimeOver,
    TooMuchOutput,
    CallerGone,
    Broken(std::io::Error),
}

/// Runs the child to its end, then drops `hold`, logs the one line of the run and answers.
pub(super) async fn supervise(
    mut command: Command,
    hold: impl Send + 'static,
    task: String,
    input: Vec<u8>,
    limits: ChildLimits,
    mut reply: Reply,
) {
    let started = Instant::now();
    let input_bytes = input.len();
    let end = if reply.is_closed() {
        End::CallerGone
    } else {
        match command.spawn() {
            Ok(child) => watch(child, input, limits, started, &mut reply).await,
            Err(error) => End::Broken(error),
        }
    };
    let output_bytes = match &end {
        End::Exited(_, output) => output.len(),
        _ => 0,
    };
    let (outcome, result) = judge(end);
    // Before the answer: whoever gets it finds the slot free.
    drop(hold);
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    // A caller that goes away is no fault.
    if outcome != "cancelled"
        && matches!(
            result,
            Err(OfficeError::Internal(_) | OfficeError::Overloaded { .. })
        )
    {
        tracing::warn!(
            task,
            outcome,
            duration_ms,
            input_bytes,
            output_bytes,
            "office child ended"
        );
    } else {
        tracing::info!(
            task,
            outcome,
            duration_ms,
            input_bytes,
            output_bytes,
            "office child ended"
        );
    }
    // Nobody listens when the caller is gone.
    let _ = reply.send(result);
}

/// Feeds and reads the child until it ends, a limit is reached or the caller goes away. The child
/// is dead and reaped when this returns.
async fn watch(
    mut child: Child,
    input: Vec<u8>,
    limits: ChildLimits,
    started: Instant,
    reply: &mut Reply,
) -> End {
    let end = tokio::select! {
        end = exchange(&mut child, input, limits.output_bytes) => end,
        () = tokio::time::sleep_until(started + limits.wall) => End::TimeOver,
        () = reply.closed() => End::CallerGone,
    };
    if !matches!(end, End::Exited(..)) {
        // Kills and waits. It fails only for a child that is already reaped.
        let _ = child.kill().await;
    }
    end
}

async fn exchange(child: &mut Child, input: Vec<u8>, output_limit: u64) -> End {
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    // Both at once: with one after the other a full pipe blocks both sides.
    let feed = async {
        if let Some(mut pipe) = stdin {
            // A child may end without reading it all. Its exit code says what happened.
            let _ = pipe.write_all(&input).await;
        }
        Ok(())
    };
    let collect = async {
        let mut output = Vec::new();
        if let Some(pipe) = stdout {
            pipe.take(output_limit.saturating_add(1))
                .read_to_end(&mut output)
                .await
                .map_err(End::Broken)?;
        }
        if u64::try_from(output.len()).is_ok_and(|length| length <= output_limit) {
            Ok(output)
        } else {
            Err(End::TooMuchOutput)
        }
    };
    match tokio::try_join!(feed, collect) {
        Ok(((), output)) => match child.wait().await {
            Ok(status) => End::Exited(status, output),
            Err(error) => End::Broken(error),
        },
        Err(end) => end,
    }
}

/// The word for the log and the answer for the caller.
fn judge(end: End) -> (&'static str, Result<Vec<u8>, OfficeError>) {
    match end {
        End::Exited(status, output) => match status.code() {
            Some(0) => ("done", Ok(output)),
            Some(code) => {
                let error = exit::error_of(code);
                (error.code(), Err(error))
            }
            None => by_signal(signal_of(status)),
        },
        End::TimeOver => ("time_over", Err(OfficeError::PayloadTooLarge)),
        End::TooMuchOutput => ("output_over", Err(OfficeError::PayloadTooLarge)),
        End::CallerGone => ("cancelled", Err(internal("the caller went away"))),
        End::Broken(error) => ("broken", Err(internal(&error.to_string()))),
    }
}

fn by_signal(signal: Option<i32>) -> (&'static str, Result<Vec<u8>, OfficeError>) {
    // The numbers of Linux and the BSDs.
    const ABORT: i32 = 6;
    const KILL: i32 = 9;
    const CPU: i32 = 24;
    match signal {
        // An allocation was refused or a stack used up.
        Some(ABORT) => ("aborted", Err(OfficeError::PayloadTooLarge)),
        Some(CPU) => ("cpu_over", Err(OfficeError::PayloadTooLarge)),
        // Not by us: the machine ran out of memory.
        Some(KILL) => (
            "killed",
            Err(OfficeError::Overloaded {
                retry_after_secs: QUEUE_WAIT_TIMEOUT.as_secs(),
            }),
        ),
        _ => (
            "signal",
            Err(internal(&format!(
                "office child ended by signal {signal:?}"
            ))),
        ),
    }
}

#[cfg(unix)]
fn signal_of(status: ExitStatus) -> Option<i32> {
    std::os::unix::process::ExitStatusExt::signal(&status)
}

#[cfg(not(unix))]
fn signal_of(_status: ExitStatus) -> Option<i32> {
    None
}

fn internal(cause: &str) -> OfficeError {
    OfficeError::Internal(cause.to_owned())
}
