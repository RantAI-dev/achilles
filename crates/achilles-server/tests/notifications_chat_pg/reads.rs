#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Read closures: `conversation.read` closes chat rows and thread replies up to the read seq;
//! `conversation.left` asks for a recount of the leaver's badge.

use achilles_notify::SourceAction;

use super::support::{Fixture, on_event, outbox_rows};

#[tokio::test]
async fn conversation_read_closes_dm_rows_and_thread_replies_up_to_the_read_seq() {
    let fx = Fixture::new("Read Org", &["Alice", "Bob"]).await;
    let (alice, bob) = (fx.users[0], fx.users[1]);
    let dm = fx.dm(alice, bob).await;
    let msg = fx.send(alice, dm, "hello").await;
    fx.msgs
        .mark_read(&fx.caller(bob), dm, msg.seq)
        .await
        .unwrap();

    let rows = outbox_rows(fx.pool(), "conversation.read").await;
    let row = rows
        .iter()
        .find(|r| r.target == Some(fx.recipient(bob)))
        .unwrap();
    assert_eq!(
        on_event(fx.pool(), &fx.source, row).await,
        vec![
            SourceAction::MarkRead {
                recipient: fx.recipient(bob),
                kind: "chat_dm",
                group_key: dm.to_string(),
                up_to_seq: msg.seq,
            },
            SourceAction::MarkReadByParent {
                recipient: fx.recipient(bob),
                kind: "chat_thread_reply",
                parent_id: dm,
                up_to_seq: msg.seq,
            },
        ]
    );

    fx.db.finish().await;
}

#[tokio::test]
async fn conversation_left_asks_for_a_recount_of_the_leaver() {
    let fx = Fixture::new("Left Org", &["Owner", "Leaver"]).await;
    let (owner, leaver) = (fx.users[0], fx.users[1]);
    let channel = fx.channel(owner, &[leaver]).await;
    fx.msgs
        .leave_conversation(&fx.caller(leaver), channel)
        .await
        .unwrap();

    let rows = outbox_rows(fx.pool(), "conversation.left").await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].target, Some(fx.recipient(leaver)));
    assert_eq!(
        on_event(fx.pool(), &fx.source, &rows[0]).await,
        vec![SourceAction::Recount {
            recipient: fx.recipient(leaver),
        }]
    );

    fx.db.finish().await;
}
