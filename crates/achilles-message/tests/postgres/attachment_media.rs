//! W4-24: a voice message's `durationMs` and `waveform` as a send stores them, and as every reader
//! returns them: the send response, history, a thread reply and the `message.created` payload. Also
//! the refusals, which write nothing, and the idempotency rules for media.

use achilles_auth::OrgRole;
use achilles_message::{
    Attachment, AttachmentField, AttachmentInput, Caller, Conversation, CreateChannelInput,
    MessageError, MessageListParams, SendMessageInput,
};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{Fixture, caller};

const WAVEFORM: [u8; 4] = [0, 128, 200, 255];

/// A ready blob that `uploader` may view, declared as `content_type`, 3 bytes long.
async fn ready_blob(
    f: &Fixture,
    org_id: Uuid,
    uploader: Uuid,
    filename: &str,
    content_type: &str,
) -> Uuid {
    let blob_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO permission_tuples \
         (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
         VALUES ($1, $2, 'blob', $3, 'viewer', 'user', $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(blob_id)
    .bind(uploader)
    .execute(&f.db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, status, storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 3, $4, $5, 'ready', $6, now() + interval '1 day', now())",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(vec![9_u8; 32])
    .bind(content_type)
    .bind(filename)
    .bind(format!("key-{blob_id}"))
    .execute(&f.db.pool)
    .await
    .unwrap();
    blob_id
}

async fn channel(f: &Fixture, owner: &Caller, members: &[Uuid]) -> Conversation {
    f.service
        .create_channel(
            owner,
            CreateChannelInput {
                name: "voice".to_owned(),
                description: String::new(),
                member_ids: members.iter().map(Uuid::to_string).collect(),
                is_external: false,
            },
        )
        .await
        .unwrap()
}

fn text(body: &str, key: &str) -> SendMessageInput {
    SendMessageInput {
        body: body.to_owned(),
        idempotency_key: Some(key.to_owned()),
        ..Default::default()
    }
}

/// A send whose one attachment is `blob`, with the given media, as `attachments` sends it.
fn with_media(
    blob: Uuid,
    body: &str,
    key: &str,
    duration_ms: Option<i32>,
    waveform: Option<Vec<u8>>,
) -> SendMessageInput {
    SendMessageInput {
        attachment_ids: vec![AttachmentInput {
            field: AttachmentField::Object(0),
            blob_id: Some(blob),
            duration_ms,
            waveform,
        }],
        ..text(body, key)
    }
}

fn voice(blob: Uuid, duration_ms: Option<i32>, waveform: Option<Vec<u8>>) -> Attachment {
    Attachment {
        blob_id: blob,
        filename: "voice.webm".to_owned(),
        content_type: "audio/webm".to_owned(),
        size_bytes: 3,
        duration_ms,
        waveform,
    }
}

/// The `attachments` array of one `message.created` payload, read from the outbox.
async fn outbox_attachments(f: &Fixture, conversation_id: Uuid, message_id: Uuid) -> Value {
    sqlx::query_scalar::<_, Value>(
        "SELECT payload->'message'->'attachments' FROM outbox_events \
         WHERE aggregate_id = $1 AND event_type = 'message.created' \
           AND payload->'message'->>'id' = $2",
    )
    .bind(conversation_id)
    .bind(message_id.hyphenated().to_string())
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

async fn count(f: &Fixture, sql: &'static str, conversation_id: Uuid) -> i64 {
    sqlx::query_scalar::<_, i64>(sql)
        .bind(conversation_id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_voice_send_returns_its_media_on_history_replies_and_the_outbox() {
    let f = Fixture::new().await;
    let org = f.create_org("Voice Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    let blob = ready_blob(&f, org, member, "voice.webm", "audio/webm").await;
    let root = f
        .service
        .send_message(&member_c, room.id, text("root", "root-1"))
        .await
        .unwrap();

    let media = Some(WAVEFORM.to_vec());
    let sent = f
        .service
        .send_message(
            &member_c,
            room.id,
            with_media(blob, "", "voice-1", Some(14_250), media.clone()),
        )
        .await
        .unwrap();
    let expected = vec![voice(blob, Some(14_250), media.clone())];
    assert_eq!(sent.attachments, expected);

    let history = f
        .service
        .list_messages(&owner_c, room.id, &MessageListParams::default())
        .await
        .unwrap();
    let listed = history.data.iter().find(|m| m.id == sent.id).unwrap();
    assert_eq!(listed.attachments, expected);

    let reply = f
        .service
        .send_message(
            &member_c,
            room.id,
            SendMessageInput {
                thread_root_id: Some(root.id.to_string()),
                ..with_media(blob, "", "voice-2", Some(9_000), media.clone())
            },
        )
        .await
        .unwrap();
    let page = f
        .service
        .list_replies(&owner_c, room.id, root.id, &MessageListParams::default())
        .await
        .unwrap();
    let replied = page.data.iter().find(|m| m.id == reply.id).unwrap();
    assert_eq!(
        replied.attachments,
        vec![voice(blob, Some(9_000), media.clone())]
    );

    assert_eq!(
        outbox_attachments(&f, room.id, sent.id).await,
        json!([{
            "blobId": blob.to_string(),
            "filename": "voice.webm",
            "contentType": "audio/webm",
            "sizeBytes": 3,
            "durationMs": 14_250,
            "waveform": [0, 128, 200, 255],
        }])
    );

    f.finish().await;
}

#[tokio::test]
async fn an_attachment_without_media_keeps_exactly_four_keys() {
    let f = Fixture::new().await;
    let org = f.create_org("Plain Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    let blob = ready_blob(&f, org, member, "voice.webm", "audio/webm").await;

    let sent = f
        .service
        .send_message(
            &member_c,
            room.id,
            with_media(blob, "", "plain-1", None, None),
        )
        .await
        .unwrap();
    let response = serde_json::to_value(&sent.attachments[0]).unwrap();
    assert_eq!(response.as_object().unwrap().len(), 4, "{response}");

    let payload = outbox_attachments(&f, room.id, sent.id).await;
    assert_eq!(payload[0].as_object().unwrap().len(), 4, "{payload}");

    f.finish().await;
}

#[tokio::test]
async fn a_non_audio_blob_with_media_is_refused_and_writes_nothing() {
    let f = Fixture::new().await;
    let org = f.create_org("Refuse Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    let notes = ready_blob(&f, org, member, "notes.txt", "text/plain").await;

    let messages_before = count(
        &f,
        "SELECT COUNT(*) FROM messages WHERE conversation_id = $1",
        room.id,
    )
    .await;
    let outbox_before = count(
        &f,
        "SELECT COUNT(*) FROM outbox_events WHERE aggregate_id = $1",
        room.id,
    )
    .await;

    let err = f
        .service
        .send_message(
            &member_c,
            room.id,
            with_media(notes, "", "refused-1", Some(5_000), None),
        )
        .await
        .unwrap_err();
    let MessageError::Invalid(errors) = err else {
        panic!("expected a field error, got {err:?}");
    };
    let fields: Vec<(&str, &str)> = errors
        .iter()
        .map(|e| (e.field.as_str(), e.code.as_str()))
        .collect();
    assert_eq!(fields, vec![("/attachments/0", "invalid")]);

    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM messages WHERE conversation_id = $1",
            room.id
        )
        .await,
        messages_before
    );
    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM outbox_events WHERE aggregate_id = $1",
            room.id
        )
        .await,
        outbox_before
    );
    assert_eq!(
        count(
            &f,
            "SELECT COUNT(*) FROM message_attachments WHERE conversation_id = $1",
            room.id
        )
        .await,
        0
    );

    // Without media the same text blob is an ordinary attachment.
    let plain = f
        .service
        .send_message(
            &member_c,
            room.id,
            with_media(notes, "", "plain-2", None, None),
        )
        .await
        .unwrap();
    assert_eq!(plain.attachments[0].duration_ms, None);

    f.finish().await;
}

#[tokio::test]
async fn a_replay_with_the_same_media_is_the_original_and_other_media_conflicts() {
    let f = Fixture::new().await;
    let org = f.create_org("Replay Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    let blob = ready_blob(&f, org, member, "voice.webm", "audio/webm").await;

    let first = f
        .service
        .send_message(
            &member_c,
            room.id,
            with_media(blob, "", "replay-1", Some(14_250), Some(WAVEFORM.to_vec())),
        )
        .await
        .unwrap();
    let again = f
        .service
        .send_message(
            &member_c,
            room.id,
            with_media(blob, "", "replay-1", Some(14_250), Some(WAVEFORM.to_vec())),
        )
        .await
        .unwrap();
    assert_eq!(again.id, first.id);
    assert_eq!(again.attachments, first.attachments);

    let other_duration = with_media(blob, "", "replay-1", Some(14_251), Some(WAVEFORM.to_vec()));
    let other_wave = with_media(
        blob,
        "",
        "replay-1",
        Some(14_250),
        Some(vec![0, 128, 200, 254]),
    );
    let without_media = with_media(blob, "", "replay-1", None, None);
    for conflicting in [other_duration, other_wave, without_media] {
        let err = f
            .service
            .send_message(&member_c, room.id, conflicting)
            .await
            .unwrap_err();
        assert!(matches!(err, MessageError::Conflict(_)), "{err:?}");
    }

    f.finish().await;
}

#[tokio::test]
async fn attachment_objects_and_the_id_list_replay_under_one_key() {
    let f = Fixture::new().await;
    let org = f.create_org("Forms Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    let blob = ready_blob(&f, org, member, "voice.webm", "audio/webm").await;

    let first = f
        .service
        .send_message(
            &member_c,
            room.id,
            with_media(blob, "files", "forms-1", None, None),
        )
        .await
        .unwrap();
    let by_id = SendMessageInput {
        attachment_ids: vec![AttachmentInput {
            field: AttachmentField::Id(0),
            blob_id: Some(blob),
            duration_ms: None,
            waveform: None,
        }],
        ..text("files", "forms-1")
    };
    let again = f
        .service
        .send_message(&member_c, room.id, by_id)
        .await
        .unwrap();
    assert_eq!(again.id, first.id);

    f.finish().await;
}
