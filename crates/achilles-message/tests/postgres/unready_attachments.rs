//! A send refuses a blob that is not `ready` as an attachment, one uploaded in parts included.

use achilles_auth::OrgRole;
use achilles_message::{
    AttachmentField, AttachmentInput, CreateChannelInput, MessageError, SendMessageInput,
};

use super::unready::{Unready, unready_blob};
use super::{Fixture, caller};

#[tokio::test]
async fn a_send_refuses_every_unready_blob() {
    let f = Fixture::new().await;
    let org = f.create_org("Parts Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let room = f
        .service
        .create_channel(
            &owner_c,
            CreateChannelInput {
                name: "files".to_owned(),
                description: String::new(),
                member_ids: Vec::new(),
                is_external: false,
            },
        )
        .await
        .unwrap();

    for kind in Unready::ALL {
        let blob = unready_blob(&f.db.pool, org, owner, kind).await;
        let sent = f
            .service
            .send_message(
                &owner_c,
                room.id,
                SendMessageInput {
                    body: "photo".to_owned(),
                    idempotency_key: Some(format!("unready-{kind:?}")),
                    attachment_ids: vec![AttachmentInput {
                        field: AttachmentField::Object(0),
                        blob_id: Some(blob),
                        duration_ms: None,
                        waveform: None,
                    }],
                    ..Default::default()
                },
            )
            .await;
        assert!(
            matches!(sent, Err(MessageError::Invalid(_))),
            "{kind:?}: {sent:?}"
        );
    }

    let messages: i64 =
        sqlx::query_scalar("SELECT count(*) FROM messages WHERE conversation_id = $1")
            .bind(room.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(messages, 0);
    f.finish().await;
}
