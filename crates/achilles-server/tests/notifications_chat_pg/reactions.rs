#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Reaction notifications: `chat_reaction` from `message.reacted`, one per reactor and message.

use achilles_notify::{Draft, SourceAction, TargetRef};

use super::support::{Fixture, on_event, outbox_rows};

#[tokio::test]
async fn reaction_notifies_the_author_once_with_the_emoji_and_message_preview() {
    let fx = Fixture::new("Reaction Org", &["Author", "Reactor"]).await;
    let (author, reactor) = (fx.users[0], fx.users[1]);
    let channel = fx.channel(author, &[reactor]).await;
    let msg = fx.send(author, channel, "ship it").await;

    fx.msgs
        .react(&fx.caller(reactor), channel, msg.id, "👍")
        .await
        .unwrap();

    let rows = outbox_rows(fx.pool(), "message.reacted").await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].target, Some(fx.recipient(author)));
    assert_eq!(
        on_event(fx.pool(), &fx.source, &rows[0]).await,
        vec![SourceAction::Notify(Draft {
            recipient: fx.recipient(author),
            kind: "chat_reaction",
            actor_id: Some(reactor),
            target: TargetRef {
                target_type: "message".to_owned(),
                id: msg.id,
                parent_id: Some(channel),
            },
            preview: Some("👍 ship it".to_owned()),
            group_key: Some(format!("reaction:{}:{reactor}", msg.id)),
            group_seq: None,
            once: true,
        })]
    );

    fx.db.finish().await;
}
