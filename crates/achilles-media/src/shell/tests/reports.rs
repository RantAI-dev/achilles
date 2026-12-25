//! What is made of the reports of an engine that is ending, or that answers late. The engine is a
//! script here, and the API server is the one of the tests for webhooks.

use std::sync::Arc;
use std::time::Duration;

use crabkit_proto as pb;
use pb::participant_info::State;

use super::webhooks::{Product, TAKEN};
use crate::command::Command;
use crate::shell::reports::Reports;
use crate::shell::webhook::Deliverer;
use crate::{EngineHandle, EventReceiver, HostEvent, budget};

const PATIENCE: Duration = Duration::from_secs(20);

fn room() -> pb::Room {
    pb::Room {
        name: "standup".into(),
        sid: "RM_1".into(),
        ..Default::default()
    }
}

fn person() -> pb::ParticipantInfo {
    pb::ParticipantInfo {
        sid: "PA_1".into(),
        identity: "rina".into(),
        state: State::Active as i32,
        ..Default::default()
    }
}

fn webhook(event: &str, participant: Option<pb::ParticipantInfo>) -> HostEvent {
    HostEvent::Webhook(Box::new(pb::WebhookEvent {
        event: event.into(),
        id: format!("EV_{event}"),
        room: Some(room()),
        participant,
        ..Default::default()
    }))
}

/// Everything that turns the reports of `engine` into webhooks for `product`.
fn reports(product: &Product, engine: EngineHandle) -> (Reports, Arc<Deliverer>) {
    let clock: crate::shell::Clock = Arc::new(|| 1_766_570_400);
    let webhooks = product.hooks(|_| {}).unwrap().start(clock.clone());
    let reports = Reports {
        changes: Arc::default(),
        engine,
        webhooks: Some(webhooks.clone()),
        clock,
    };
    (reports, webhooks)
}

/// The last word of the engine is that events are missing. Nobody can say any more which, and the
/// rooms are over all the same.
#[tokio::test]
async fn an_engine_that_has_ended_is_not_waited_for() {
    for hangs in [false, true] {
        let product = Product::start(|_, _| TAKEN).await;
        let (commands, inbox) = tokio::sync::mpsc::channel(8);
        // One that hangs still has its queue, and takes nothing from it.
        let _queue = hangs.then_some(inbox);
        let engine = EngineHandle::new(commands, Arc::default(), PATIENCE * 10, PATIENCE);
        let (reports, webhooks) = reports(&product, engine);
        let (events, heard) = budget::channel(8, 1 << 20);
        for event in [webhook("room_started", None), HostEvent::Lost { count: 3 }] {
            events.try_send(1, || event).unwrap();
        }
        drop(events);
        let follow = reports.follow(EventReceiver::new(heard));
        let ended = tokio::time::timeout(PATIENCE, follow).await;
        ended.expect("it ends with the engine");
        webhooks.emptied().await;
        assert_eq!(product.events(), ["room_started", "room_finished"]);
    }
}

/// The engine has somebody in its list, and its report about them comes a moment after the list.
#[tokio::test]
async fn somebody_the_engine_reports_late_is_told_once() {
    let product = Product::start(|_, _| TAKEN).await;
    let (commands, mut asked) = tokio::sync::mpsc::channel(8);
    let engine = EngineHandle::new(commands, Arc::default(), PATIENCE, PATIENCE);
    let (reports, webhooks) = reports(&product, engine);
    let (events, heard) = budget::channel(8, 1 << 20);
    events.try_send(1, || HostEvent::Lost { count: 1 }).unwrap();
    let engine = async move {
        while let Some(command) = asked.recv().await {
            match command {
                Command::ListRooms { reply, .. } => {
                    let _ = reply.send(Ok(vec![room()]));
                }
                Command::ListParticipants { reply, .. } => {
                    let _ = reply.send(Ok(vec![person()]));
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    let joined = webhook("participant_joined", Some(person()));
                    events.try_send(1, || joined).unwrap();
                }
                Command::Stats { reply } => {
                    let _ = reply.send(Ok(Default::default()));
                    // Until it has been heard, so that the end does not come first.
                    while events.items() > 0 {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    return;
                }
                _ => panic!("not asked for"),
            }
        }
    };
    let both = async { tokio::join!(engine, reports.follow(EventReceiver::new(heard))) };
    let ended = tokio::time::timeout(PATIENCE, both).await;
    ended.expect("it ends with the engine");
    webhooks.emptied().await;
    assert_eq!(product.events(), ["participant_joined", "room_finished"]);
}
