//! W2-17 quote reply against the database: the summary of each reader on a mixed page, the outbox
//! payload narrowed per recipient, `quoted_thread_seq`, `message.quoted` (channel only, never the
//! sender, never a DM) and the refusal of a quote target. Uses the parent module's fixture.

use achilles_auth::OrgRole;
use achilles_message::{
    Caller, Conversation, ConversationOutcome, CreateChannelInput, Message, MessageError,
    MessageListParams, SendMessageInput,
};
use sqlx::Row;
use uuid::Uuid;

use super::{Fixture, RecordingFanout, caller};

fn text(body: &str, key: &str) -> SendMessageInput {
    SendMessageInput {
        body: body.to_owned(),
        idempotency_key: Some(key.to_owned()),
        ..Default::default()
    }
}

async fn channel(f: &Fixture, owner: &Caller, members: &[Uuid]) -> Conversation {
    f.service
        .create_channel(
            owner,
            CreateChannelInput {
                name: "quotes".to_owned(),
                description: String::new(),
                member_ids: members.iter().map(Uuid::to_string).collect(),
                is_external: false,
            },
        )
        .await
        .unwrap()
}

/// A quote reply sent through the HTTP entry point (`replyToMessageId`).
async fn quote(
    f: &Fixture,
    who: &Caller,
    conversation_id: Uuid,
    target: Uuid,
    body: &str,
    key: &str,
) -> Result<Message, MessageError> {
    f.service
        .send_message_quoting_outcome(
            who,
            conversation_id,
            text(body, key),
            Vec::new(),
            Some(target.to_string()),
        )
        .await
        .map(|outcome| outcome.message)
}

async fn list(f: &Fixture, who: &Caller, conversation_id: Uuid) -> Vec<Message> {
    f.service
        .list_messages(who, conversation_id, &MessageListParams::default())
        .await
        .unwrap()
        .data
}

/// Owner, a member who wrote the original, and a newcomer who joined after it with history off, so
/// the original is hidden from the newcomer. Returns the owner's channel, the original and the
/// quote reply sent by the owner.
async fn quoted_original(f: &Fixture) -> (Uuid, Uuid, Uuid, Uuid, Uuid, Uuid) {
    let org = f.create_org("Quote Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let newcomer = f.create_user(org, "member", "Newcomer").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let room = channel(f, &owner_c, &[member]).await;
    let original = f
        .service
        .send_message(
            &member_c,
            room.id,
            text("  the original question  ", "q-original"),
        )
        .await
        .unwrap();
    f.service
        .set_history_visibility(&owner_c, room.id, false)
        .await
        .unwrap();
    f.service
        .add_members(&owner_c, room.id, &[newcomer.to_string()])
        .await
        .unwrap();
    (org, owner, member, newcomer, room.id, original.id)
}

#[tokio::test]
async fn quote_summary_is_rendered_for_each_reader_on_a_mixed_page() {
    let f = Fixture::new().await;
    let (org, owner, member, newcomer, room, original) = quoted_original(&f).await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let newcomer_c = caller(org, newcomer, OrgRole::Member);

    let reply = quote(&f, &owner_c, room, original, "the answer", "q-reply")
        .await
        .unwrap();
    let summary = reply.quoted_message.clone().expect("a quote summary");
    assert!(summary.is_available);
    assert_eq!(summary.message_id, Some(original));
    assert_eq!(summary.sender_id, Some(member));
    assert_eq!(summary.sender_display_name.as_deref(), Some("Member"));
    assert_eq!(summary.snippet.as_deref(), Some("the original question"));
    assert_eq!(summary.attachment_count, Some(0));
    assert_eq!(summary.attachment_kind, None);

    // The owner sees the original and the quote; the newcomer sees the reply, but not the original.
    let owner_page = list(&f, &owner_c, room).await;
    let owner_reply = owner_page.iter().find(|m| m.id == reply.id).unwrap();
    assert_eq!(owner_reply.quoted_message, Some(summary.clone()));
    let owner_original = owner_page.iter().find(|m| m.id == original).unwrap();
    assert!(owner_original.quoted_message.is_none());

    let newcomer_page = list(&f, &newcomer_c, room).await;
    assert_eq!(
        newcomer_page.iter().map(|m| m.id).collect::<Vec<_>>(),
        vec![reply.id]
    );
    let hidden = newcomer_page[0].quoted_message.clone().unwrap();
    assert_eq!(hidden, achilles_message::QuotedMessage::unavailable());
    f.finish().await;
}

#[tokio::test]
async fn the_dispatcher_narrows_the_quote_per_recipient_and_stores_quoted_thread_seq() {
    let f = Fixture::new().await;
    let (org, owner, _member, newcomer, room, original) = quoted_original(&f).await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let reply = quote(&f, &owner_c, room, original, "the answer", "q-reply")
        .await
        .unwrap();

    let stored: Option<i64> = sqlx::query_scalar(
        "SELECT quoted_thread_seq FROM outbox_events \
         WHERE event_type = 'message.created' AND payload->'message'->>'id' = $1",
    )
    .bind(reply.id.hyphenated().to_string())
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(stored, Some(original_seq(&f, original).await));

    let fanout = RecordingFanout::default();
    while achilles_message::process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let events = fanout.take();
    let frame_for = |user: Uuid| {
        events
            .iter()
            .find(|(_, u, e)| {
                *u == user
                    && e.event_type == "message.created"
                    && e.data["message"]["id"] == reply.id.hyphenated().to_string()
            })
            .map(|(_, _, e)| e.data["message"]["quotedMessage"].clone())
    };
    let owner_quote = frame_for(owner).expect("the owner gets the frame");
    assert_eq!(owner_quote["isAvailable"], true);
    assert_eq!(owner_quote["snippet"], "the original question");
    let newcomer_quote = frame_for(newcomer).expect("the newcomer gets the frame");
    assert_eq!(newcomer_quote["isAvailable"], false);
    assert!(newcomer_quote["messageId"].is_null());
    assert!(newcomer_quote["senderDisplayName"].is_null());
    f.finish().await;
}

async fn original_seq(f: &Fixture, original: Uuid) -> i64 {
    sqlx::query_scalar("SELECT thread_seq FROM messages WHERE id = $1")
        .bind(original)
        .fetch_one(&f.db.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_reaction_on_a_quoting_message_renders_the_quote_for_each_reader_on_message_updated() {
    let f = Fixture::new().await;
    let (org, owner, _member, newcomer, room, original) = quoted_original(&f).await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let reply = quote(&f, &owner_c, room, original, "the answer", "q-reply")
        .await
        .unwrap();
    f.service
        .react(&owner_c, room, reply.id, "👍")
        .await
        .unwrap();

    let stored: Option<i64> = sqlx::query_scalar(
        "SELECT quoted_thread_seq FROM outbox_events \
         WHERE event_type = 'message.updated' AND payload->'message'->>'id' = $1 \
         ORDER BY id DESC LIMIT 1",
    )
    .bind(reply.id.hyphenated().to_string())
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(stored, Some(original_seq(&f, original).await));

    let fanout = RecordingFanout::default();
    while achilles_message::process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let events = fanout.take();
    let updated_for = |user: Uuid| {
        events
            .iter()
            .rfind(|(_, u, e)| {
                *u == user
                    && e.event_type == "message.updated"
                    && e.data["message"]["id"] == reply.id.hyphenated().to_string()
            })
            .map(|(_, _, e)| e.data["message"]["quotedMessage"].clone())
    };
    assert_eq!(updated_for(owner).unwrap()["isAvailable"], true);
    assert_eq!(updated_for(newcomer).unwrap()["isAvailable"], false);
    f.finish().await;
}

#[tokio::test]
async fn a_channel_quote_writes_message_quoted_for_the_author_and_never_for_the_sender() {
    let f = Fixture::new().await;
    let org = f.create_org("Quoted Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    let original = f
        .service
        .send_message(&member_c, room.id, text("question", "cq-original"))
        .await
        .unwrap();
    let reply = quote(&f, &owner_c, room.id, original.id, "the answer", "cq-reply")
        .await
        .unwrap();

    let rows = quoted_rows(&f).await;
    assert_eq!(rows.len(), 1, "one message.quoted for one quote: {rows:?}");
    let (target, payload) = &rows[0];
    assert_eq!(*target, Some(member));
    assert_eq!(payload["messageId"], reply.id.hyphenated().to_string());
    assert_eq!(
        payload["quotedMessageId"],
        original.id.hyphenated().to_string()
    );
    assert_eq!(payload["preview"], "the answer");

    // A member quoting their own message writes nothing.
    quote(&f, &member_c, room.id, original.id, "mine", "cq-self")
        .await
        .unwrap();
    assert_eq!(quoted_rows(&f).await.len(), 1);
    f.finish().await;
}

async fn quoted_rows(f: &Fixture) -> Vec<(Option<Uuid>, serde_json::Value)> {
    sqlx::query("SELECT target_user_id, payload FROM outbox_events WHERE event_type = 'message.quoted' ORDER BY id")
        .fetch_all(&f.db.pool)
        .await
        .unwrap()
        .iter()
        .map(|row| (row.get("target_user_id"), row.get("payload")))
        .collect()
}

#[tokio::test]
async fn a_quote_in_a_dm_writes_no_message_quoted() {
    let f = Fixture::new().await;
    let org = f.create_org("Dm Quote Org").await;
    let owner = f.create_user(org, "member", "Owner").await;
    let peer = f.create_user(org, "member", "Peer").await;
    let owner_c = caller(org, owner, OrgRole::Member);
    let peer_c = caller(org, peer, OrgRole::Member);
    let dm = match f
        .service
        .create_or_get_dm(&owner_c, Some(&peer.to_string()))
        .await
        .unwrap()
    {
        ConversationOutcome::Created(c) | ConversationOutcome::Existing(c) => c,
    };
    let original = f
        .service
        .send_message(&peer_c, dm.id, text("dm question", "dq-original"))
        .await
        .unwrap();
    let reply = quote(&f, &owner_c, dm.id, original.id, "dm answer", "dq-reply")
        .await
        .unwrap();
    assert!(reply.quoted_message.is_some_and(|q| q.is_available));
    assert!(quoted_rows(&f).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn every_refused_quote_target_is_one_field_error_and_writes_nothing() {
    let f = Fixture::new().await;
    let org = f.create_org("Refuse Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    let root = f
        .service
        .send_message(&member_c, room.id, text("root", "rf-root"))
        .await
        .unwrap();
    let other_root = f
        .service
        .send_message(&member_c, room.id, text("other root", "rf-other"))
        .await
        .unwrap();
    let other_reply = f
        .service
        .send_message(
            &member_c,
            room.id,
            SendMessageInput {
                thread_root_id: Some(other_root.id.to_string()),
                ..text("reply elsewhere", "rf-elsewhere")
            },
        )
        .await
        .unwrap();

    let before = list(&f, &owner_c, room.id).await.len();
    let mut refusals = Vec::new();
    let unknown = quote(&f, &owner_c, room.id, Uuid::now_v7(), "x", "rf-1").await;
    refusals.push(unknown);
    // A thread reply of `root` may not quote a reply of another root.
    let out_of_scope = f
        .service
        .send_message_quoting_outcome(
            &owner_c,
            room.id,
            SendMessageInput {
                thread_root_id: Some(root.id.to_string()),
                ..text("x", "rf-2")
            },
            Vec::new(),
            Some(other_reply.id.to_string()),
        )
        .await
        .map(|o| o.message);
    refusals.push(out_of_scope);

    let shapes: Vec<String> = refusals
        .iter()
        .map(|r| match r {
            Err(MessageError::Invalid(errors)) => {
                format!("{}|{}|{}", errors.len(), errors[0].field, errors[0].code)
            }
            other => panic!("expected a field error, got {other:?}"),
        })
        .collect();
    assert!(
        shapes.iter().all(|s| s == "1|/replyToMessageId|invalid"),
        "{shapes:?}"
    );
    assert_eq!(list(&f, &owner_c, room.id).await.len(), before);
    f.finish().await;
}
