#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Quote notifications (`chat_quote_reply` from `message.quoted`) and their dedupe: a mention in the
//! same transaction wins, and a quoted replier gets the quote rather than a thread reply.

use achilles_message::SendMessageInput;
use achilles_notify::{Draft, SourceAction};
use serde_json::Value;
use uuid::Uuid;

use super::support::{Fixture, OutboxRow, on_event, outbox_rows};

/// The `Notify` drafts in `actions`.
fn drafts(actions: &[SourceAction]) -> Vec<&Draft> {
    actions
        .iter()
        .filter_map(|action| match action {
            SourceAction::Notify(draft) => Some(draft),
            _ => None,
        })
        .collect()
}

/// The rows of `rows` whose payload names `message` as `messageId`.
fn about(rows: Vec<OutboxRow>, message: Uuid) -> Vec<OutboxRow> {
    rows.into_iter()
        .filter(|r| r.payload["messageId"] == Value::String(message.to_string()))
        .collect()
}

/// Sends a quote reply through `MessageService`, with optional thread root and mentions.
async fn quote(
    fx: &Fixture,
    sender: Uuid,
    conversation: Uuid,
    target: Uuid,
    body: &str,
    root: Option<Uuid>,
    mentions: Vec<Uuid>,
) -> Uuid {
    fx.msgs
        .send_message_quoting_outcome(
            &fx.caller(sender),
            conversation,
            SendMessageInput {
                body: body.to_owned(),
                idempotency_key: Some(Uuid::now_v7().to_string()),
                thread_root_id: root.map(|id| id.to_string()),
                mention_user_ids: mentions.iter().map(Uuid::to_string).collect(),
                ..Default::default()
            },
            Vec::new(),
            Some(target.to_string()),
        )
        .await
        .unwrap()
        .message
        .id
}

#[tokio::test]
async fn a_quote_notifies_the_quoted_author_once_about_the_quoting_message() {
    let fx = Fixture::new("Quote Notify Org", &["Owner", "Author", "Bystander"]).await;
    let (owner, author, bystander) = (fx.users[0], fx.users[1], fx.users[2]);
    let channel = fx.channel(owner, &[author, bystander]).await;
    let original = fx.send(author, channel, "my question").await;
    let reply = quote(
        &fx,
        owner,
        channel,
        original.id,
        "the answer",
        None,
        Vec::new(),
    )
    .await;

    let rows = about(outbox_rows(fx.pool(), "message.quoted").await, reply);
    assert_eq!(rows.len(), 1, "one message.quoted for one quote");
    let actions = on_event(fx.pool(), &fx.source, &rows[0]).await;
    let drafts = drafts(&actions);
    assert_eq!(drafts.len(), 1);
    let draft = drafts[0];
    assert_eq!(draft.kind, "chat_quote_reply");
    assert_eq!(draft.recipient, fx.recipient(author));
    assert_eq!(draft.actor_id, Some(owner));
    assert_eq!(draft.target.target_type, "message");
    assert_eq!(draft.target.id, reply);
    assert_eq!(draft.target.parent_id, Some(channel));
    assert_eq!(draft.preview.as_deref(), Some("the answer"));
    assert!(draft.group_key.is_none() && !draft.once);
}

#[tokio::test]
async fn a_mention_of_the_author_in_the_same_transaction_wins_over_the_quote() {
    let fx = Fixture::new("Quote Mention Org", &["Owner", "Author"]).await;
    let (owner, author) = (fx.users[0], fx.users[1]);
    let channel = fx.channel(owner, &[author]).await;
    let original = fx.send(author, channel, "question").await;
    let reply = quote(
        &fx,
        owner,
        channel,
        original.id,
        "@Author answer",
        None,
        vec![author],
    )
    .await;

    let quoted = about(outbox_rows(fx.pool(), "message.quoted").await, reply);
    assert_eq!(quoted.len(), 1);
    assert!(drafts(&on_event(fx.pool(), &fx.source, &quoted[0]).await).is_empty());

    let mentioned = about(outbox_rows(fx.pool(), "message.mentioned").await, reply);
    assert_eq!(mentioned.len(), 1);
    let drafts_of_mention = on_event(fx.pool(), &fx.source, &mentioned[0]).await;
    let drafts_of_mention = drafts(&drafts_of_mention);
    assert_eq!(drafts_of_mention.len(), 1);
    assert_eq!(drafts_of_mention[0].kind, "chat_mention");
    assert_eq!(drafts_of_mention[0].recipient, fx.recipient(author));
}

#[tokio::test]
async fn in_a_thread_the_quoted_replier_gets_the_quote_and_no_thread_reply() {
    let fx = Fixture::new("Quote Thread Org", &["Root", "Replier", "Quoter"]).await;
    let (root_author, replier, quoter) = (fx.users[0], fx.users[1], fx.users[2]);
    let channel = fx.channel(root_author, &[replier, quoter]).await;
    let root = fx.send(root_author, channel, "root post").await;
    let earlier = fx
        .send_with(
            replier,
            channel,
            "earlier reply",
            vec![],
            Some(root.id),
            vec![],
        )
        .await;
    let reply = quote(
        &fx,
        quoter,
        channel,
        earlier.id,
        "quoting the earlier reply",
        Some(root.id),
        Vec::new(),
    )
    .await;

    // The quoted replier gets chat_quote_reply once.
    let quoted = about(outbox_rows(fx.pool(), "message.quoted").await, reply);
    assert_eq!(quoted.len(), 1);
    let quote_drafts = on_event(fx.pool(), &fx.source, &quoted[0]).await;
    assert_eq!(drafts(&quote_drafts)[0].kind, "chat_quote_reply");

    // Of the thread rows, the quoted replier's is dropped and the root author still gets the reply.
    let mut thread_recipients = Vec::new();
    for row in about(outbox_rows(fx.pool(), "message.replied").await, reply) {
        let recipient = row.target.expect("a targeted row").user_id;
        let actions = on_event(fx.pool(), &fx.source, &row).await;
        for draft in drafts(&actions) {
            assert_eq!(draft.kind, "chat_thread_reply");
            thread_recipients.push(recipient);
        }
    }
    assert_eq!(thread_recipients, vec![root_author]);
}
