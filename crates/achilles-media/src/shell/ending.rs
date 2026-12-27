//! The end of the process: every phase of it within one limit.

use std::time::Duration;

use super::Serving;
use crate::{EngineHandle, EngineThread};

/// The whole shutdown.
///
/// Each phase has a limit of its own, and together they stay below this one. This one holds
/// whatever a phase does, also when the engine thread hangs. An orchestrator should wait a little
/// longer: docs/media-server.md says 20 seconds.
const LIMIT: Duration = Duration::from_secs(15);

/// How long the engine has before it is the turn of the webhooks. They go on waiting for its last
/// events, so an engine that takes longer loses nothing, and one that hangs does not take their
/// time.
const ENGINE: Duration = Duration::from_secs(4);

/// The exit code of a process whose shutdown was cut off. One that cannot start ends with 1.
pub const CUT_OFF_EXIT_CODE: u8 = 3;

/// How a shutdown went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ending {
    /// Every phase came to its end, the engine thread among them.
    Complete,
    /// The time ran out.
    TimeUp,
    /// Somebody asked a second time, and did not want to wait.
    AskedAgain,
}

/// Ends everything: the clients, then the engine, then the webhooks. `again` ends when the process
/// shall not wait any longer. After anything but [`Ending::Complete`] parts of it still run, and
/// only the end of the process ends them.
pub async fn end(
    serving: Serving,
    engine: EngineHandle,
    thread: EngineThread,
    again: impl Future<Output = ()>,
) -> Ending {
    let phases = async {
        // The clients first, while the engine can still say what it has to say to them.
        let outgoing = serving.stop().await;
        let _ = tokio::time::timeout(ENGINE, engine.shutdown()).await;
        outgoing.finish().await;
        // The only call that waits for a thread blocks.
        while !thread.is_finished() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    let ending = within(LIMIT, phases, again).await;
    match ending {
        Ending::Complete => tracing::info!("the shutdown is complete"),
        Ending::TimeUp | Ending::AskedAgain => {
            tracing::error!(why = ?ending, "the shutdown was cut off");
        }
    }
    ending
}

async fn within(
    limit: Duration,
    phases: impl Future<Output = ()>,
    again: impl Future<Output = ()>,
) -> Ending {
    tokio::select! {
        biased;
        () = phases => Ending::Complete,
        () = again => Ending::AskedAgain,
        () = tokio::time::sleep(limit) => Ending::TimeUp,
    }
}

#[cfg(test)]
mod tests {
    use std::future::pending;

    use tokio::time::{Instant, sleep};

    use super::*;
    use crate::shell::limits::ShellLimits;
    use crate::shell::webhook::WebhookLimits;

    #[tokio::test(start_paused = true)]
    async fn a_shutdown_has_one_limit_whatever_its_phases_do() {
        let start = Instant::now();
        assert_eq!(within(LIMIT, pending(), pending()).await, Ending::TimeUp);
        assert_eq!(start.elapsed().as_secs(), 15);

        let start = Instant::now();
        let phases = sleep(Duration::from_secs(14));
        assert_eq!(within(LIMIT, phases, pending()).await, Ending::Complete);
        assert_eq!(start.elapsed().as_secs(), 14);
    }

    #[tokio::test(start_paused = true)]
    async fn somebody_who_asks_again_does_not_wait() {
        let start = Instant::now();
        let again = sleep(Duration::from_secs(2));
        assert_eq!(within(LIMIT, pending(), again).await, Ending::AskedAgain);
        assert_eq!(start.elapsed().as_secs(), 2);
    }

    /// So the last phase can still say what it could not deliver.
    #[test]
    fn the_limits_of_the_phases_leave_some_time() {
        let (clients, webhooks) = (ShellLimits::default(), WebhookLimits::default());
        assert!(clients.shutdown + ENGINE + webhooks.shutdown < LIMIT);
        assert!(LIMIT < Duration::from_secs(20));
    }
}
