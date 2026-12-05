#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Previews of attachment-only messages (docs/notifications.md) through every chat kind that
//! previews a message: a DM, a thread reply, and a reaction on the reply.

use achilles_notify::{Draft, SourceAction, TargetRef};
use serde_json::Value;

use super::support::{Fixture, on_event, outbox_rows, thread_draft};

#[tokio::test]
async fn attachment_only_dm_previews_the_file() {
    let fx = Fixture::new("Attachment DM Org", &["Alice", "Bob"]).await;
    let (alice, bob) = (fx.users[0], fx.users[1]);
    let dm = fx.dm(alice, bob).await;
    let blob = fx.ready_blob(alice, "plan.pdf", "application/pdf").await;
    let msg = fx.send_with(alice, dm, "", vec![blob], None, vec![]).await;

    let created = outbox_rows(fx.pool(), "message.created").await;
    let row = created
        .iter()
        .find(|r| r.payload["message"]["id"] == Value::String(msg.id.to_string()))
        .unwrap();
    assert_eq!(
        on_event(fx.pool(), &fx.source, row).await,
        vec![SourceAction::Notify(Draft {
            recipient: fx.recipient(bob),
            kind: "chat_dm",
            actor_id: Some(alice),
            target: TargetRef {
                target_type: "conversation".to_owned(),
                id: dm,
                parent_id: None,
            },
            preview: Some("Sent a file: plan.pdf".to_owned()),
            group_key: Some(dm.to_string()),
            group_seq: Some(msg.seq),
            once: false,
        })]
    );

    fx.db.finish().await;
}

#[tokio::test]
async fn attachment_only_reply_and_a_reaction_on_it_use_the_file_preview() {
    let fx = Fixture::new("Attachment Thread Org", &["Root", "Replier", "Reactor"]).await;
    let (root_author, replier, reactor) = (fx.users[0], fx.users[1], fx.users[2]);
    let channel = fx.channel(root_author, &[replier, reactor]).await;
    let root = fx.send(root_author, channel, "root post").await;
    let blob = fx.ready_blob(replier, "plan.pdf", "application/pdf").await;
    let reply = fx
        .send_with(replier, channel, "", vec![blob], Some(root.id), vec![])
        .await;

    let replied = outbox_rows(fx.pool(), "message.replied").await;
    let row = replied
        .iter()
        .find(|r| r.payload["messageId"] == Value::String(reply.id.to_string()))
        .unwrap();
    assert_eq!(
        on_event(fx.pool(), &fx.source, row).await,
        vec![thread_draft(
            fx.recipient(root_author),
            replier,
            channel,
            root.id,
            reply.seq,
            Some("Sent a file: plan.pdf"),
        )]
    );

    fx.msgs
        .react(&fx.caller(reactor), channel, reply.id, "👍")
        .await
        .unwrap();
    let reacted = outbox_rows(fx.pool(), "message.reacted").await;
    assert_eq!(reacted.len(), 1);
    assert_eq!(
        on_event(fx.pool(), &fx.source, &reacted[0]).await,
        vec![SourceAction::Notify(Draft {
            recipient: fx.recipient(replier),
            kind: "chat_reaction",
            actor_id: Some(reactor),
            target: TargetRef {
                target_type: "message".to_owned(),
                id: reply.id,
                parent_id: Some(channel),
            },
            preview: Some("👍 Sent a file: plan.pdf".to_owned()),
            group_key: Some(format!("reaction:{}:{reactor}", reply.id)),
            group_seq: None,
            once: true,
        })]
    );

    fx.db.finish().await;
}
