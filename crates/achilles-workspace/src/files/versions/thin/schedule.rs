//! When the passes run: the waits between them, where each one starts, and the end at shutdown.

use std::time::Duration;

use tokio::sync::watch;

use super::{FileVersionThinningCursor, FileVersionThinningOutcome};
use crate::error::WorkspaceError;
use crate::storage::wait_for_shutdown;

/// How long the loop waits after a failed pass.
const RETRY_DELAY: Duration = Duration::from_secs(900);

/// How long the loop waits after a pass that reached its limit.
const RESUME_DELAY: Duration = Duration::from_secs(60);

/// Calls `pass` with the file to go on after, first after `first_delay`, until `shutdown` signals.
pub(super) async fn run<P, F>(
    mut pass: P,
    first_delay: Duration,
    interval: Duration,
    mut shutdown: watch::Receiver<bool>,
) where
    P: FnMut(Option<FileVersionThinningCursor>) -> F,
    F: Future<Output = Result<FileVersionThinningOutcome, WorkspaceError>>,
{
    let mut after = None;
    let mut wait = first_delay;
    loop {
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            () = tokio::time::sleep(wait) => {}
        }
        // Dropping the pass at shutdown rolls its open transaction back.
        let outcome = tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            outcome = pass(after) => outcome,
        };
        (wait, after) = match outcome {
            Ok(FileVersionThinningOutcome::Finished(_)) => (interval, None),
            Ok(FileVersionThinningOutcome::LimitReached { resume_after, .. }) => {
                (RESUME_DELAY.min(interval), Some(resume_after))
            }
            // Another server runs the pass.
            Ok(FileVersionThinningOutcome::Skipped) => (interval, after),
            Err(err) => {
                tracing::warn!(error = %err, "file version thinning pass failed");
                (RETRY_DELAY.min(interval), after)
            }
        };
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    use tokio::time::Instant;
    use uuid::Uuid;

    use super::super::{
        FILE_VERSION_THINNING_FIRST_DELAY, FILE_VERSION_THINNING_INTERVAL,
        FileVersionThinningReport,
    };
    use super::*;

    type Pass = Result<FileVersionThinningOutcome, WorkspaceError>;
    /// The seconds since the loop began, and where the pass was told to go on.
    type Start = (u64, Option<FileVersionThinningCursor>);

    fn at(n: u128) -> FileVersionThinningCursor {
        FileVersionThinningCursor {
            org_id: Uuid::from_u128(n),
            asset_id: Uuid::from_u128(n),
        }
    }

    /// Runs the loop on a paused clock until `passes` are used up, with the server's own delays.
    async fn starts(passes: Vec<Pass>, interval: Duration) -> Vec<Start> {
        let (stop, stopped) = watch::channel(false);
        let began = Instant::now();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let passes = Mutex::new(VecDeque::from(passes));
        let pass = |after| {
            seen.lock()
                .unwrap()
                .push((began.elapsed().as_secs(), after));
            let mut passes = passes.lock().unwrap();
            let outcome = passes.pop_front().unwrap();
            if passes.is_empty() {
                stop.send(true).unwrap();
            }
            std::future::ready(outcome)
        };
        run(pass, FILE_VERSION_THINNING_FIRST_DELAY, interval, stopped).await;
        seen.lock().unwrap().clone()
    }

    #[tokio::test(start_paused = true)]
    async fn each_outcome_has_its_wait_and_its_position() {
        let report = FileVersionThinningReport::default();
        let limit = |n| {
            Ok(FileVersionThinningOutcome::LimitReached {
                report,
                resume_after: at(n),
            })
        };
        let finished = || Ok(FileVersionThinningOutcome::Finished(report));
        let failed = || Err(WorkspaceError::NotFound);

        let seen = starts(
            vec![
                finished(),
                limit(1),
                failed(),
                Ok(FileVersionThinningOutcome::Skipped),
                limit(2),
                finished(),
                finished(),
            ],
            FILE_VERSION_THINNING_INTERVAL,
        )
        .await;

        assert_eq!(
            seen,
            [
                (600, None),
                // An hour after a pass that went through every file.
                (600 + 3_600, None),
                // A minute after the limit, behind the file it stopped at.
                (4_200 + 60, Some(at(1))),
                // A quarter of an hour after a failure, at the same place.
                (4_260 + 900, Some(at(1))),
                // An hour after another server's pass.
                (5_160 + 3_600, Some(at(1))),
                (8_760 + 60, Some(at(2))),
                (8_820 + 3_600, None),
            ]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn the_short_waits_are_never_longer_than_the_interval() {
        let limit = Ok(FileVersionThinningOutcome::LimitReached {
            report: FileVersionThinningReport::default(),
            resume_after: at(1),
        });
        let last = Ok(FileVersionThinningOutcome::Skipped);

        let seen = starts(
            vec![limit, Err(WorkspaceError::NotFound), last],
            Duration::from_secs(5),
        )
        .await;

        assert_eq!(seen, [(600, None), (605, Some(at(1))), (610, Some(at(1)))]);
    }

    #[tokio::test(start_paused = true)]
    async fn shutdown_ends_the_loop_in_the_middle_of_a_pass() {
        let (stop, stopped) = watch::channel(false);
        let began = Arc::new(tokio::sync::Notify::new());
        let looping = tokio::spawn({
            let began = began.clone();
            let pass = move |_| {
                began.notify_one();
                std::future::pending::<Pass>()
            };
            run(
                pass,
                Duration::ZERO,
                FILE_VERSION_THINNING_INTERVAL,
                stopped,
            )
        });
        began.notified().await;

        stop.send(true).unwrap();

        tokio::time::timeout(Duration::from_secs(1), looping)
            .await
            .unwrap()
            .unwrap();
    }
}
