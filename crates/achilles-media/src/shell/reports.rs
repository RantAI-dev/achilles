//! Reads what the engine reports, and passes it on: changes to the connections of the person
//! they are about, and webhooks to the API server.
//!
//! Nothing here waits for anybody, because the engine pauses the commands of everybody when its
//! reports are not read. Webhooks wait in a queue of their own ([`super::webhook`]).

use std::sync::Arc;
use std::time::Duration;

use crabkit_proto as pb;
use tokio::task::{JoinHandle, JoinSet};

use super::Clock;
use super::fresh::Changes;
use super::webhook::{Deliverer, Ledger, Picture};
use crate::{ApiError, EngineHandle, EventReceiver, HostError, HostEvent};

/// The pause before the engine is asked for its rooms again when it had no time to answer.
const LOOK_AGAIN: Duration = Duration::from_secs(1);

pub(super) struct Reports {
    pub(super) changes: Arc<Changes>,
    pub(super) engine: EngineHandle,
    pub(super) webhooks: Option<Arc<Deliverer>>,
    pub(super) clock: Clock,
}

/// The webhooks of a shell that has stopped. Dropping it leaves what waits to its fate.
pub struct Outgoing {
    pub(super) reports: JoinHandle<()>,
    pub(super) webhooks: Option<Arc<Deliverer>>,
}

impl Outgoing {
    /// Delivers the events that are left, for at most the configured time. Call it once the
    /// engine has shut down, because that is when the last rooms end.
    pub async fn finish(self) {
        let Some(webhooks) = self.webhooks else {
            return;
        };
        webhooks.close();
        let all = async {
            // The engine's last reports are read first.
            let _ = self.reports.await;
            webhooks.emptied().await;
        };
        let _ = tokio::time::timeout(webhooks.time_to_close(), all).await;
        webhooks.report_rest();
    }
}

impl Reports {
    /// Reads until the engine has ended.
    pub(super) async fn follow(self, mut events: EventReceiver) {
        let mut ledger = Ledger::default();
        // At most one question is open.
        let mut looking: JoinSet<Option<Picture>> = JoinSet::new();
        loop {
            let seen = tokio::select! {
                event = events.recv() => {
                    let Some(event) = event else { break };
                    if self.hear(event, &mut ledger) {
                        looking = self.look();
                    }
                    continue;
                }
                Some(seen) = looking.join_next() => seen.ok().flatten(),
            };
            // What the engine reported before it answered is in the channel by now.
            let mut lost_more = false;
            while let Some(event) = events.try_recv() {
                lost_more |= self.hear(event, &mut ledger);
            }
            if lost_more {
                looking = self.look();
            } else if let Some(picture) = seen {
                self.tell_missing(ledger.compare(picture, (self.clock)()));
            }
        }
        // Before a shutdown the engine closes every room. If it had no time to say so for one of
        // them, that room is over all the same.
        if self.webhooks.is_some() {
            self.tell_missing(ledger.end_all((self.clock)()));
        }
    }

    /// Passes a report on. `true` when some are missing before it, and it matters which.
    fn hear(&self, event: HostEvent, ledger: &mut Ledger) -> bool {
        self.changes.hear(&event);
        match event {
            HostEvent::Lost { count } => {
                tracing::warn!(count, "events of the media engine were lost");
                if self.webhooks.is_some() {
                    ledger.ask();
                    return true;
                }
            }
            HostEvent::Webhook(event) => {
                if let Some(webhooks) = &self.webhooks {
                    if let Some(before) = ledger.note(&event, (self.clock)()) {
                        webhooks.take(&before);
                    }
                    webhooks.take(&event);
                }
            }
            HostEvent::ClaimsChanged { .. } | HostEvent::RoomClosed { .. } => {}
        }
        false
    }

    fn tell_missing(&self, missing: Vec<pb::WebhookEvent>) {
        let Some(webhooks) = &self.webhooks else {
            return;
        };
        if !missing.is_empty() {
            let count = missing.len();
            tracing::warn!(count, "telling the API server what the engine did not");
        }
        for event in &missing {
            webhooks.take(event);
        }
    }

    /// Asks the engine what is there, beside the reading of its reports: it may have paused its
    /// commands until they are read. There is no picture when the engine has ended, and then every
    /// room is over anyway.
    fn look(&self) -> JoinSet<Option<Picture>> {
        let engine = self.engine.clone();
        let mut looking = JoinSet::new();
        looking.spawn(async move {
            loop {
                match picture(&engine).await {
                    Ok(picture) => return Some(picture),
                    Err(HostError::Stopped) => return None,
                    Err(_) => tokio::time::sleep(LOOK_AGAIN).await,
                }
            }
        });
        looking
    }
}

async fn picture(engine: &EngineHandle) -> Result<Picture, HostError> {
    let mut picture = Picture::new();
    for room in engine.list_rooms(Vec::new()).await? {
        match engine.list_participants(room.name.clone()).await {
            Ok(people) => picture.push((room, people)),
            // It ended after the list was made, and the engine reports that.
            Err(HostError::Api(ApiError::NotFound(_))) => {}
            Err(error) => return Err(error),
        }
    }
    // The engine hands on its reports before it takes the next command. So one more answer means
    // that everything it had to report before this picture has been handed on.
    engine.stats().await?;
    Ok(picture)
}
