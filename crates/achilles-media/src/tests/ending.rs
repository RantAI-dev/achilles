//! What is still heard when something ends: a signalling connection, or the engine thread.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

use std::time::Duration;

use crabkit_proto as pb;

use super::{ROOM, ended, join_params, quiet_config, started, stats_until};
use crate::{HostError, HostEvent, Started};

fn room(name: &str) -> pb::CreateRoomRequest {
    pb::CreateRoomRequest {
        name: name.into(),
        ..Default::default()
    }
}

/// Everything an engine reports whose shell reads nothing before the thread has ended, with room
/// for `events` of them.
async fn read_after_the_end(events: usize) -> Vec<HostEvent> {
    let mut config = quiet_config();
    config.limits.events = events;
    config.limits.shutdown_drain = Duration::from_millis(200);
    let Started {
        handle,
        mut events,
        thread,
    } = started(config);
    handle.create_room(room("retro")).await.unwrap();
    handle.shutdown().await;
    ended(thread);
    let mut read = Vec::new();
    while let Some(event) = events.recv().await {
        read.push(event);
    }
    assert_eq!(events.recv().await, None, "the end is the end");
    read
}

#[tokio::test]
async fn a_shell_that_reads_after_the_end_hears_how_much_is_missing() {
    let all = read_after_the_end(64).await;
    let is_notice = |event: &HostEvent| matches!(event, HostEvent::Lost { .. });
    assert!(!all.iter().any(is_notice), "nothing is missing: {all:?}");
    assert!(all.len() > 2, "{all:?}");

    let some = read_after_the_end(2).await;
    let missing = u64::try_from(all.len() - 2).unwrap();
    assert_eq!(some.len(), 3, "{some:?}");
    assert_eq!(some.last(), Some(&HostEvent::Lost { count: missing }));
}

/// The one place in the queue is taken and commands are paused, so the news of a closed
/// connection does not get in. The shell then drops the session, and that says the same.
#[tokio::test]
async fn a_closed_connection_is_noticed_also_when_the_queue_is_full() {
    let mut config = quiet_config();
    config.limits.commands = 1;
    // Longer than a loaded machine needs for a command.
    config.limits.command_wait = Duration::from_secs(1);
    // Commands pause at two events: the first room, and the one of the join.
    config.limits.events = 4;
    let Started {
        handle,
        mut events,
        thread,
    } = started(config);
    handle.create_room(room("retro")).await.unwrap();
    let nadia = handle.join(join_params(ROOM, "nadia")).await.unwrap();

    let waiting = handle.list_rooms(Vec::new()).await;
    assert!(matches!(waiting, Err(HostError::Busy)), "{waiting:?}");
    let closed = handle.signal_closed(nadia.id).await;
    assert!(matches!(closed, Err(HostError::Busy)), "{closed:?}");
    drop(nadia);

    let gone = async {
        loop {
            let event = events.recv().await.expect("the engine runs");
            if let HostEvent::Webhook(hook) = event
                && hook.event == "participant_connection_aborted"
            {
                return hook.participant.expect("a participant");
            }
        }
    };
    let gone = tokio::time::timeout(Duration::from_secs(10), gone)
        .await
        .expect("the engine hears that the connection is gone");
    assert_eq!(gone.identity, "nadia");
    assert_eq!(gone.disconnect_reason(), pb::DisconnectReason::SignalClose);
    drop(events);
    stats_until(&handle, "nobody is left", |stats| {
        (
            stats.engine.participants,
            stats.sessions,
            stats.signal_tasks,
        ) == (0, 0, 0)
    })
    .await;
    handle.shutdown().await;
    ended(thread);
}
