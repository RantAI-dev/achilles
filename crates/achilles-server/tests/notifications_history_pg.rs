#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL test for `ChatNotificationSource::visible` with the W2-13 history cut (`--features
//! pg-tests`): a message target the viewer's cut hides is not visible, and the same target stays
//! visible to a member the cut does not hide.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::request_id::RequestId;
use achilles_message::{
    Caller as ChatCaller, CreateChannelInput, MessageService, SendMessageInput,
};
use achilles_notify::{TargetRef, Viewer};
use achilles_perm::PgPermissionService;
use achilles_server::notifications::chat_source_for_test;
use pg::TestDb;
use tokio::sync::Notify;
use uuid::Uuid;

async fn insert_user(db: &TestDb, org_id: Uuid, name: &str, role: &str) -> Uuid {
    let uid = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(uid)
    .bind(name)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(uid)
        .bind(role)
        .execute(&db.pool)
        .await
        .unwrap();
    uid
}

fn chat_caller(org_id: Uuid, user_id: Uuid, role: OrgRole) -> ChatCaller {
    ChatCaller {
        user_id,
        org_id,
        role,
        request_id: Some(RequestId::from_header(Some("req-chat-history-notify"))),
    }
}

#[tokio::test]
async fn a_message_target_hidden_by_the_viewers_cut_is_not_visible() {
    let db = TestDb::new().await;
    let org_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'History Notify Org')")
        .bind(org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let owner = insert_user(&db, org_id, "Owner", "owner").await;
    let early = insert_user(&db, org_id, "Early", "member").await;
    let late = insert_user(&db, org_id, "Late", "member").await;

    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let svc = MessageService::new(db.pool.clone(), perm.clone(), Arc::new(Notify::new()));
    let owner_c = chat_caller(org_id, owner, OrgRole::Owner);
    let early_c = chat_caller(org_id, early, OrgRole::Member);
    let channel = svc
        .create_channel(
            &owner_c,
            CreateChannelInput {
                is_external: false,
                name: "history".to_owned(),
                description: String::new(),
                member_ids: vec![early.to_string()],
            },
        )
        .await
        .unwrap();
    let message = svc
        .send_message(
            &early_c,
            channel.id,
            SendMessageInput {
                body: "before the join".to_owned(),
                idempotency_key: Some("notify-history-1".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    svc.set_history_visibility(&owner_c, channel.id, false)
        .await
        .unwrap();
    svc.add_members(&owner_c, channel.id, &[late.to_string()])
        .await
        .unwrap();

    let source = chat_source_for_test(perm, db.pool.clone());
    let target = TargetRef {
        target_type: "message".to_owned(),
        id: message.id,
        parent_id: Some(channel.id),
    };
    let viewer = |user_id: Uuid| Viewer {
        org_id,
        user_id,
        is_guest: false,
    };
    let late_view = source
        .visible(&viewer(late), std::slice::from_ref(&target))
        .await
        .unwrap();
    assert_eq!(
        late_view,
        vec![false],
        "the late joiner's cut hides the message"
    );
    let early_view = source
        .visible(&viewer(early), std::slice::from_ref(&target))
        .await
        .unwrap();
    assert_eq!(
        early_view,
        vec![true],
        "a member the cut does not hide still sees it"
    );

    db.finish().await;
}
