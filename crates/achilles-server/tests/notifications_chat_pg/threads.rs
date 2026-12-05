#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Thread reply notifications: `chat_thread_reply` from `message.replied` in a channel and from
//! `message.created` in a DM.

use achilles_notify::SourceAction;
use serde_json::Value;
use uuid::Uuid;

use super::support::{Fixture, OutboxRow, on_event, outbox_rows, thread_draft};

/// The rows of `rows` that name `message` in their payload's `messageId`.
fn replied_for(rows: &[OutboxRow], message: Uuid) -> Vec<&OutboxRow> {
    rows.iter()
        .filter(|r| r.payload["messageId"] == Value::String(message.to_string()))
        .collect()
}

#[tokio::test]
async fn channel_reply_notifies_root_author_and_earlier_repliers_not_the_sender() {
    let fx = Fixture::new("Channel Thread Org", &["Root", "Earlier", "Sender"]).await;
    let (root_author, earlier, sender) = (fx.users[0], fx.users[1], fx.users[2]);
    let channel = fx.channel(root_author, &[earlier, sender]).await;
    let root = fx.send(root_author, channel, "root post").await;
    let first = fx
        .send_with(
            earlier,
            channel,
            "first reply",
            vec![],
            Some(root.id),
            vec![],
        )
        .await;
    // The sender mentions the root author: that person gets the mention, not a thread reply.
    let second = fx
        .send_with(
            sender,
            channel,
            "second reply",
            vec![],
            Some(root.id),
            vec![root_author],
        )
        .await;

    let replied = outbox_rows(fx.pool(), "message.replied").await;

    // The first reply reaches only the root author: the earlier replier is not one yet.
    let first_rows = replied_for(&replied, first.id);
    assert_eq!(first_rows.len(), 1);
    assert_eq!(first_rows[0].target, Some(fx.recipient(root_author)));
    assert_eq!(
        on_event(fx.pool(), &fx.source, first_rows[0]).await,
        vec![thread_draft(
            fx.recipient(root_author),
            earlier,
            channel,
            root.id,
            first.seq,
            Some("first reply"),
        )]
    );

    // The second reply reaches the root author and the earlier replier. The root author was
    // mentioned in the same transaction, so mention wins and gives no thread draft.
    let second_rows = replied_for(&replied, second.id);
    assert_eq!(second_rows.len(), 2);
    assert!(
        second_rows
            .iter()
            .all(|r| r.target.map(|t| t.user_id) != Some(sender))
    );
    let to_root = second_rows
        .iter()
        .find(|r| r.target == Some(fx.recipient(root_author)))
        .unwrap();
    assert_eq!(on_event(fx.pool(), &fx.source, to_root).await, Vec::new());
    let to_earlier = second_rows
        .iter()
        .find(|r| r.target == Some(fx.recipient(earlier)))
        .unwrap();
    assert_eq!(
        on_event(fx.pool(), &fx.source, to_earlier).await,
        vec![thread_draft(
            fx.recipient(earlier),
            sender,
            channel,
            root.id,
            second.seq,
            Some("second reply"),
        )]
    );

    fx.db.finish().await;
}

#[tokio::test]
async fn dm_reply_notifies_as_thread_reply_and_never_as_dm() {
    let fx = Fixture::new("DM Thread Org", &["Alice", "Bob"]).await;
    let (alice, bob) = (fx.users[0], fx.users[1]);
    let dm = fx.dm(alice, bob).await;
    let root = fx.send(alice, dm, "hello").await;
    let reply = fx
        .send_with(bob, dm, "reply in thread", vec![], Some(root.id), vec![])
        .await;

    // A top-level DM message still makes chat_dm, as before.
    let created = outbox_rows(fx.pool(), "message.created").await;
    let row_of = |id: Uuid| {
        created
            .iter()
            .find(|r| r.payload["message"]["id"] == Value::String(id.to_string()))
            .unwrap()
    };
    let root_actions = on_event(fx.pool(), &fx.source, row_of(root.id)).await;
    assert_eq!(root_actions.len(), 1);
    assert!(matches!(&root_actions[0], SourceAction::Notify(d) if d.kind == "chat_dm"));

    // The reply makes one thread reply for the other member and no chat_dm.
    let reply_actions = on_event(fx.pool(), &fx.source, row_of(reply.id)).await;
    assert_eq!(
        reply_actions,
        vec![thread_draft(
            fx.recipient(alice),
            bob,
            dm,
            root.id,
            reply.seq,
            Some("reply in thread"),
        )]
    );

    // message.replied exists for the DM reply too, and makes nothing.
    let replied = outbox_rows(fx.pool(), "message.replied").await;
    let rows = replied_for(&replied, reply.id);
    assert_eq!(rows.len(), 1);
    assert_eq!(on_event(fx.pool(), &fx.source, rows[0]).await, Vec::new());

    fx.db.finish().await;
}

#[tokio::test]
async fn retried_channel_reply_skips_a_reader_who_already_read_it() {
    let fx = Fixture::new("Retry Thread Org", &["Root", "Replier"]).await;
    let (root_author, replier) = (fx.users[0], fx.users[1]);
    let channel = fx.channel(root_author, &[replier]).await;
    let root = fx.send(root_author, channel, "root post").await;
    let reply = fx
        .send_with(
            replier,
            channel,
            "late reply",
            vec![],
            Some(root.id),
            vec![],
        )
        .await;
    let replied = outbox_rows(fx.pool(), "message.replied").await;
    let row = replied_for(&replied, reply.id)[0];

    // The first attempt failed and the root author read the channel before the retry.
    sqlx::query(
        "INSERT INTO notification_ingest_failures (id, event_id, attempts, next_attempt_at) \
         VALUES ($1, $2, 1, now())",
    )
    .bind(Uuid::now_v7())
    .bind(row.id)
    .execute(fx.pool())
    .await
    .unwrap();
    sqlx::query(
        "UPDATE conversation_members SET last_read_seq = $1 \
         WHERE conversation_id = $2 AND user_id = $3",
    )
    .bind(reply.seq)
    .bind(channel)
    .bind(root_author)
    .execute(fx.pool())
    .await
    .unwrap();

    assert_eq!(on_event(fx.pool(), &fx.source, row).await, Vec::new());
    fx.db.finish().await;
}

#[tokio::test]
async fn retried_channel_reply_skips_a_reader_who_left() {
    let fx = Fixture::new("Retry Left Org", &["Root", "Replier"]).await;
    let (root_author, replier) = (fx.users[0], fx.users[1]);
    let channel = fx.channel(root_author, &[replier]).await;
    let root = fx.send(root_author, channel, "root post").await;
    let reply = fx
        .send_with(
            replier,
            channel,
            "late reply",
            vec![],
            Some(root.id),
            vec![],
        )
        .await;
    let replied = outbox_rows(fx.pool(), "message.replied").await;
    let row = replied_for(&replied, reply.id)[0];

    // The first attempt failed and the root author left the channel before the retry.
    sqlx::query(
        "INSERT INTO notification_ingest_failures (id, event_id, attempts, next_attempt_at) \
         VALUES ($1, $2, 1, now())",
    )
    .bind(Uuid::now_v7())
    .bind(row.id)
    .execute(fx.pool())
    .await
    .unwrap();
    sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
        .bind(channel)
        .bind(root_author)
        .execute(fx.pool())
        .await
        .unwrap();

    assert_eq!(on_event(fx.pool(), &fx.source, row).await, Vec::new());
    fx.db.finish().await;
}
