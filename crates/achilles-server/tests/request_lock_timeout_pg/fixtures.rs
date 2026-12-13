#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! One case per request path: the HTTP request, the blocker statements that hold its first lock,
//! and probes of its target rows. Every case owns its org, users and conversations, so no case
//! waits for another case's row.

use std::sync::Arc;

use achilles_auth::{AuthService, OrgRole};
use achilles_core::request_id::RequestId;
use achilles_message::{
    Caller as ChatCaller, CreateChannelInput, MessageService, SendMessageInput,
};
use achilles_perm::PgPermissionService;
use axum::Router;
use serde_json::{Value, json};
use tokio::sync::Notify;
use uuid::Uuid;

use super::support::{Case, SharedDb, execute_case, invite_member, make_org, session_id_for};

struct ChatWorld {
    org_id: Uuid,
    owner_cookie: String,
    sender_id: Uuid,
    sender_cookie: String,
    reader_id: Uuid,
    reader_cookie: String,
    conv_id: Uuid,
    seed_msg_id: Uuid,
    seed_seq: i64,
}

fn chat_caller(user_id: Uuid, org_id: Uuid, role: OrgRole) -> ChatCaller {
    ChatCaller {
        user_id,
        org_id,
        role,
        request_id: Some(RequestId::from_header(Some("req-lock-timeout-test"))),
    }
}

/// An org with a channel (owner, sender, reader) and one seeded message from the sender.
async fn chat_world(db: &SharedDb, auth_svc: &AuthService, tag: &str) -> ChatWorld {
    let org = make_org(db, auth_svc, tag).await;
    let (sender_id, sender_cookie) = invite_member(
        db,
        auth_svc,
        org.org_id,
        org.owner_id,
        &format!("{tag}-sender@acme.test"),
        "Sender",
    )
    .await;
    let (reader_id, reader_cookie) = invite_member(
        db,
        auth_svc,
        org.org_id,
        org.owner_id,
        &format!("{tag}-reader@acme.test"),
        "Reader",
    )
    .await;
    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let msgs = MessageService::new(db.pool.clone(), perm, Arc::new(Notify::new()));
    let channel = msgs
        .create_channel(
            &chat_caller(org.owner_id, org.org_id, OrgRole::Owner),
            CreateChannelInput {
                is_external: false,
                name: "lock-test".to_owned(),
                description: String::new(),
                member_ids: vec![sender_id.to_string(), reader_id.to_string()],
            },
        )
        .await
        .expect("create channel");
    let seed = msgs
        .send_message(
            &chat_caller(sender_id, org.org_id, OrgRole::Member),
            channel.id,
            SendMessageInput {
                body: "seed message".to_owned(),
                idempotency_key: Some(Uuid::now_v7().to_string()),
                ..Default::default()
            },
        )
        .await
        .expect("seed message");
    ChatWorld {
        org_id: org.org_id,
        owner_cookie: org.owner_cookie,
        sender_id,
        sender_cookie,
        reader_id,
        reader_cookie,
        conv_id: channel.id,
        seed_msg_id: seed.id,
        seed_seq: seed.seq,
    }
}

/// Inserts one unread notification row for `user_id`.
pub async fn insert_notification(db: &SharedDb, org_id: Uuid, user_id: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO notifications \
         (id, org_id, recipient_id, source, kind, target_type, target_id, source_event_id, is_silent, occurred_at) \
         VALUES ($1, $2, $3, 'manual', 'test_notice', 'message', $4, $5, false, now())",
    )
    .bind(id)
    .bind(org_id)
    .bind(user_id)
    .bind(Uuid::now_v7())
    .bind(Uuid::now_v7())
    .execute(&db.pool)
    .await
    .expect("insert notification");
    id
}

/// A ready blob the sender may view, inserted directly so no object store completes an upload.
async fn insert_ready_blob(db: &SharedDb, org_id: Uuid, sender_id: Uuid) -> Uuid {
    let blob_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO permission_tuples \
         (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
         VALUES ($1, $2, 'blob', $3, 'viewer', 'user', $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(blob_id)
    .bind(sender_id)
    .execute(&db.pool)
    .await
    .expect("insert blob viewer tuple");
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 5, 'text/plain', 'notes.txt', $4, 'ready', $5, now() + interval '1 day', now())",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(vec![7_u8; 32])
    .bind(sender_id)
    .bind(format!("key-{blob_id}"))
    .execute(&db.pool)
    .await
    .expect("insert ready blob");
    blob_id
}

pub fn base_case(name: &'static str, method: &'static str, uri: String) -> Case {
    Case {
        name,
        method,
        uri,
        cookie: None,
        body: None,
        headers: Vec::new(),
        expect_status: 200,
        locks: Vec::new(),
        probes: Vec::new(),
    }
}

/// Every Test 1 case, with its fixtures committed. Lock statements name the first lock each
/// request path waits on (traced in `crates/achilles-*/src`), on rows no other case touches.
pub async fn build_cases(db: &SharedDb, auth_svc: &AuthService, app: &Router) -> Vec<Case> {
    let mut cases: Vec<Case> = Vec::new();

    // Login: the session insert's foreign-key check on the user row (and its org row).
    {
        let org = make_org(db, auth_svc, "login").await;
        let (user_id, _cookie) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "login-user@acme.test",
            "Login User",
        )
        .await;
        let mut case = base_case("login", "POST", "/v1/auth/login".to_owned());
        case.body =
            Some(json!({ "email": "login-user@acme.test", "password": "strong-password-1234" }));
        case.expect_status = 200;
        case.locks = vec![
            format!("SELECT id FROM users WHERE id = '{user_id}' FOR UPDATE"),
            format!(
                "SELECT id FROM organizations WHERE id = '{}' FOR UPDATE",
                org.org_id
            ),
        ];
        case.probes = vec![(
            "sessions for login user".to_owned(),
            format!("SELECT count(*)::text FROM sessions WHERE user_id = '{user_id}'"),
        )];
        cases.push(case);
    }

    // Logout: the session row update.
    {
        let org = make_org(db, auth_svc, "logout").await;
        let (user_id, cookie) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "logout-user@acme.test",
            "Logout User",
        )
        .await;
        let session_id = session_id_for(db, org.org_id, user_id).await;
        let mut case = base_case("logout", "POST", "/v1/auth/logout".to_owned());
        case.cookie = Some(cookie);
        case.expect_status = 204;
        case.locks = vec![format!(
            "SELECT id FROM sessions WHERE id = '{session_id}' FOR UPDATE"
        )];
        case.probes = vec![(
            "logout session revoked".to_owned(),
            format!(
                "SELECT (revoked_at IS NOT NULL)::text FROM sessions WHERE id = '{session_id}'"
            ),
        )];
        cases.push(case);
    }

    // Notification settings: the upsert's update of the existing settings row.
    {
        let org = make_org(db, auth_svc, "notifsettings").await;
        let (user_id, cookie) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "settings-user@acme.test",
            "Settings User",
        )
        .await;
        sqlx::query(
            "INSERT INTO notification_settings (id, org_id, user_id, is_dnd_enabled) VALUES ($1, $2, $3, false)",
        )
        .bind(Uuid::now_v7())
        .bind(org.org_id)
        .bind(user_id)
        .execute(&db.pool)
        .await
        .expect("insert notification settings");
        let mut case = base_case(
            "put notification settings",
            "PUT",
            "/v1/notification-settings".to_owned(),
        );
        case.cookie = Some(cookie);
        case.body = Some(json!({ "isDndEnabled": true, "dndEndsAt": null }));
        case.expect_status = 200;
        case.locks = vec![format!(
            "SELECT id FROM notification_settings WHERE org_id = '{}' AND user_id = '{user_id}' FOR UPDATE",
            org.org_id
        )];
        case.probes = vec![(
            "settings dnd enabled".to_owned(),
            format!(
                "SELECT is_dnd_enabled::text FROM notification_settings WHERE org_id = '{}' AND user_id = '{user_id}'",
                org.org_id
            ),
        )];
        cases.push(case);
    }

    // Mark one notification read: its `FOR UPDATE` select.
    {
        let org = make_org(db, auth_svc, "notifread").await;
        let (user_id, cookie) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "notifread-user@acme.test",
            "Notify User",
        )
        .await;
        let notification_id = insert_notification(db, org.org_id, user_id).await;
        let mut case = base_case(
            "mark notification read",
            "POST",
            format!("/v1/notifications/{notification_id}/read"),
        );
        case.cookie = Some(cookie);
        case.expect_status = 204;
        case.locks = vec![format!(
            "SELECT id FROM notifications WHERE id = '{notification_id}' FOR UPDATE"
        )];
        case.probes = vec![(
            "notification read".to_owned(),
            format!(
                "SELECT (read_at IS NOT NULL)::text FROM notifications WHERE id = '{notification_id}'"
            ),
        )];
        cases.push(case);
    }

    // Send a chat message: the conversation counter row.
    {
        let world = chat_world(db, auth_svc, "send").await;
        let mut case = base_case(
            "send chat message",
            "POST",
            format!("/v1/conversations/{}/messages", world.conv_id),
        );
        case.cookie = Some(world.sender_cookie.clone());
        case.headers = vec![(
            "idempotency-key".to_owned(),
            "lock-timeout-send-1".to_owned(),
        )];
        case.body = Some(json!({ "body": "blocked hello" }));
        case.expect_status = 201;
        case.locks = vec![format!(
            "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = '{}' FOR UPDATE",
            world.conv_id
        )];
        case.probes = vec![
            (
                "messages in send conversation".to_owned(),
                format!(
                    "SELECT count(*)::text FROM messages WHERE conversation_id = '{}'",
                    world.conv_id
                ),
            ),
            (
                "send counter last_seq".to_owned(),
                format!(
                    "SELECT last_seq::text FROM chat_channel_counters WHERE conversation_id = '{}'",
                    world.conv_id
                ),
            ),
        ];
        cases.push(case);
    }

    // Send a chat message with an attachment: the blob row, waited on only by the attachment
    // insert's foreign-key check. The plain send above locks the counter; this case locks
    // nothing the plain send waits for.
    {
        let world = chat_world(db, auth_svc, "attach").await;
        let blob_id = insert_ready_blob(db, world.org_id, world.sender_id).await;
        let mut case = base_case(
            "send message with attachment",
            "POST",
            format!("/v1/conversations/{}/messages", world.conv_id),
        );
        case.cookie = Some(world.sender_cookie.clone());
        case.headers = vec![(
            "idempotency-key".to_owned(),
            "lock-timeout-attach-1".to_owned(),
        )];
        case.body = Some(json!({
            "body": "see attachment",
            "attachmentIds": [blob_id.to_string()],
        }));
        case.expect_status = 201;
        case.locks = vec![format!(
            "SELECT id FROM blobs WHERE id = '{blob_id}' FOR UPDATE"
        )];
        case.probes = vec![
            (
                "messages in attach conversation".to_owned(),
                format!(
                    "SELECT count(*)::text FROM messages WHERE conversation_id = '{}'",
                    world.conv_id
                ),
            ),
            (
                "attachments for blob".to_owned(),
                format!(
                    "SELECT count(*)::text FROM message_attachments WHERE blob_id = '{blob_id}'"
                ),
            ),
            (
                "attach counter last_seq".to_owned(),
                format!(
                    "SELECT last_seq::text FROM chat_channel_counters WHERE conversation_id = '{}'",
                    world.conv_id
                ),
            ),
        ];
        cases.push(case);
    }

    // Mark a conversation read: the caller's conversation_members row.
    {
        let world = chat_world(db, auth_svc, "convread").await;
        let mut case = base_case(
            "mark conversation read",
            "PUT",
            format!("/v1/conversations/{}/read", world.conv_id),
        );
        case.cookie = Some(world.reader_cookie.clone());
        case.body = Some(json!({ "lastReadSeq": world.seed_seq }));
        case.expect_status = 200;
        case.locks = vec![format!(
            "SELECT last_read_seq FROM conversation_members \
             WHERE conversation_id = '{}' AND org_id = '{}' AND user_id = '{}' FOR UPDATE",
            world.conv_id, world.org_id, world.reader_id
        )];
        case.probes = vec![(
            "reader last_read_seq".to_owned(),
            format!(
                "SELECT last_read_seq::text FROM conversation_members \
                 WHERE conversation_id = '{}' AND user_id = '{}'",
                world.conv_id, world.reader_id
            ),
        )];
        cases.push(case);
    }

    // Dissolve a conversation: the conversation counter row, first in its transaction.
    {
        let world = chat_world(db, auth_svc, "dissolve").await;
        let mut case = base_case(
            "dissolve conversation",
            "POST",
            format!("/v1/conversations/{}/dissolve", world.conv_id),
        );
        case.cookie = Some(world.owner_cookie.clone());
        case.expect_status = 204;
        case.locks = vec![format!(
            "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = '{}' FOR UPDATE",
            world.conv_id
        )];
        case.probes = vec![
            (
                "conversation dissolved".to_owned(),
                format!(
                    "SELECT (dissolved_at IS NOT NULL)::text FROM conversations WHERE id = '{}'",
                    world.conv_id
                ),
            ),
            (
                "dissolve roster rows".to_owned(),
                format!(
                    "SELECT count(*)::text FROM conversation_members WHERE conversation_id = '{}'",
                    world.conv_id
                ),
            ),
        ];
        cases.push(case);
    }

    // Add a reaction: the message row.
    {
        let world = chat_world(db, auth_svc, "react").await;
        let mut case = base_case(
            "add reaction",
            "PUT",
            format!(
                "/v1/conversations/{}/messages/{}/reactions/%F0%9F%91%8D",
                world.conv_id, world.seed_msg_id
            ),
        );
        case.cookie = Some(world.sender_cookie.clone());
        case.expect_status = 200;
        case.locks = vec![format!(
            "SELECT id FROM messages WHERE id = '{}' FOR UPDATE",
            world.seed_msg_id
        )];
        case.probes = vec![(
            "reactions on seed message".to_owned(),
            format!(
                "SELECT count(*)::text FROM message_reactions WHERE message_id = '{}'",
                world.seed_msg_id
            ),
        )];
        cases.push(case);
    }

    // Pin a message: the conversation counter row, first in its transaction.
    {
        let world = chat_world(db, auth_svc, "pin").await;
        let mut case = base_case(
            "pin message",
            "PUT",
            format!(
                "/v1/conversations/{}/messages/{}/pin",
                world.conv_id, world.seed_msg_id
            ),
        );
        case.cookie = Some(world.sender_cookie.clone());
        case.expect_status = 200;
        case.locks = vec![format!(
            "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = '{}' FOR UPDATE",
            world.conv_id
        )];
        case.probes = vec![(
            "seed message pinned".to_owned(),
            format!(
                "SELECT (pinned_at IS NOT NULL)::text FROM messages WHERE id = '{}'",
                world.seed_msg_id
            ),
        )];
        cases.push(case);
    }

    cases.extend(build_org_cases(db, auth_svc, app).await);
    cases
}

async fn build_org_cases(db: &SharedDb, auth_svc: &AuthService, app: &Router) -> Vec<Case> {
    let mut cases: Vec<Case> = Vec::new();

    // Create a department: the per-org advisory lock, first in its transaction.
    {
        let org = make_org(db, auth_svc, "dept").await;
        let mut case = base_case("create department", "POST", "/v1/departments".to_owned());
        case.cookie = Some(org.owner_cookie.clone());
        case.body = Some(json!({ "name": "Engineering" }));
        case.expect_status = 201;
        case.locks = vec![format!(
            "SELECT pg_advisory_xact_lock(hashtextextended('org_departments:' || '{}'::text, 0))",
            org.org_id
        )];
        case.probes = vec![(
            "departments in org".to_owned(),
            format!(
                "SELECT count(*)::text FROM departments WHERE org_id = '{}'",
                org.org_id
            ),
        )];
        cases.push(case);
    }

    // Accept an external contact: the contact-pair advisory lock, before the row lock.
    {
        let org_a = make_org(db, auth_svc, "exta").await;
        let (user_a, cookie_a) = invite_member(
            db,
            auth_svc,
            org_a.org_id,
            org_a.owner_id,
            "ext-a@acme.test",
            "External A",
        )
        .await;
        let org_b = make_org(db, auth_svc, "extb").await;
        let (user_b, cookie_b) = invite_member(
            db,
            auth_svc,
            org_b.org_id,
            org_b.owner_id,
            "ext-b@acme.test",
            "External B",
        )
        .await;
        let mut setup = base_case(
            "setup external request",
            "POST",
            "/v1/contacts/external".to_owned(),
        );
        setup.cookie = Some(cookie_a);
        setup.body = Some(json!({ "email": "ext-b@acme.test" }));
        let created = execute_case(app, &setup).await;
        assert_eq!(
            created.status.as_u16(),
            202,
            "external request setup: {}",
            created.body
        );
        let incoming_id: Uuid = sqlx::query_scalar(
            "SELECT id FROM contact_connections \
             WHERE org_id = $1 AND user_id = $2 AND direction = 'incoming' AND status = 'pending'",
        )
        .bind(org_b.org_id)
        .bind(user_b)
        .fetch_one(&db.pool)
        .await
        .expect("incoming contact row");
        let mut case = base_case(
            "accept external contact",
            "POST",
            format!("/v1/contacts/external/{incoming_id}/accept"),
        );
        case.cookie = Some(cookie_b);
        case.expect_status = 200;
        case.locks = vec![format!(
            "SELECT pg_advisory_xact_lock(hashtextextended('contact:' || least('{user_a}'::uuid, '{user_b}'::uuid)::text || ':' || greatest('{user_a}'::uuid, '{user_b}'::uuid)::text, 0))"
        )];
        case.probes = vec![
            (
                "incoming contact status".to_owned(),
                format!("SELECT status FROM contact_connections WHERE id = '{incoming_id}'"),
            ),
            (
                "outgoing contact status".to_owned(),
                format!(
                    "SELECT status FROM contact_connections WHERE org_id = '{}' AND user_id = '{user_a}' AND direction = 'outgoing'",
                    org_a.org_id
                ),
            ),
        ];
        cases.push(case);
    }

    // Change a team: the team row.
    {
        let org = make_org(db, auth_svc, "team").await;
        let mut setup = base_case("setup create team", "POST", "/v1/teams".to_owned());
        setup.cookie = Some(org.owner_cookie.clone());
        setup.body = Some(json!({
            "handle": "lock-team",
            "name": "Lock Team",
            "description": "",
            "leadId": org.owner_id.to_string(),
            "memberIds": [],
        }));
        let created = execute_case(app, &setup).await;
        assert_eq!(created.status.as_u16(), 201, "team setup: {}", created.body);
        let team_body: Value = serde_json::from_str(&created.body).expect("team setup json");
        let team_id = team_body["id"].as_str().expect("team id").to_owned();
        let mut case = base_case("change team", "PATCH", format!("/v1/teams/{team_id}"));
        case.cookie = Some(org.owner_cookie.clone());
        case.body = Some(json!({ "name": "Renamed Team" }));
        case.expect_status = 200;
        case.locks = vec![format!(
            "SELECT id FROM teams WHERE id = '{team_id}' FOR UPDATE"
        )];
        case.probes = vec![(
            "team name".to_owned(),
            format!("SELECT name FROM teams WHERE id = '{team_id}'"),
        )];
        cases.push(case);
    }

    // Deactivate a member: the target membership row.
    {
        let org = make_org(db, auth_svc, "deactivate").await;
        let (target_id, _cookie) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "deactivate-target@acme.test",
            "Target",
        )
        .await;
        let mut case = base_case(
            "deactivate member",
            "POST",
            format!("/v1/admin/users/{target_id}/deactivate"),
        );
        case.cookie = Some(org.owner_cookie.clone());
        case.expect_status = 200;
        case.locks = vec![format!(
            "SELECT id FROM org_members WHERE org_id = '{}' AND user_id = '{target_id}' FOR UPDATE",
            org.org_id
        )];
        case.probes = vec![(
            "target deactivated".to_owned(),
            format!(
                "SELECT (deactivated_at IS NOT NULL)::text FROM org_members \
                 WHERE org_id = '{}' AND user_id = '{target_id}'",
                org.org_id
            ),
        )];
        cases.push(case);
    }

    // Deactivate a channel owner: the roster row the chat membership hook locks while handing
    // over owned channels. Only that roster row is locked, never the org_members row the plain
    // deactivation above waits on, so a 503 here comes out of the hook.
    {
        let org = make_org(db, auth_svc, "deactivatechat").await;
        let (target_id, _cookie) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "deactivate-chat-target@acme.test",
            "Chat Target",
        )
        .await;
        let (reader_id, _reader_cookie) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "deactivate-chat-reader@acme.test",
            "Chat Reader",
        )
        .await;
        // The target creates the channel, so the target owns it.
        let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
        let msgs = MessageService::new(db.pool.clone(), perm, Arc::new(Notify::new()));
        let channel = msgs
            .create_channel(
                &chat_caller(target_id, org.org_id, OrgRole::Member),
                CreateChannelInput {
                    is_external: false,
                    name: "owned-by-target".to_owned(),
                    description: String::new(),
                    member_ids: vec![reader_id.to_string()],
                },
            )
            .await
            .expect("create target-owned channel");
        let mut case = base_case(
            "deactivate member, chat hook",
            "POST",
            format!("/v1/admin/users/{target_id}/deactivate"),
        );
        case.cookie = Some(org.owner_cookie.clone());
        case.expect_status = 200;
        case.locks = vec![format!(
            "SELECT id FROM conversation_members \
             WHERE conversation_id = '{}' AND org_id = '{}' AND user_id = '{target_id}' FOR UPDATE",
            channel.id, org.org_id
        )];
        case.probes = vec![
            (
                "chat-hook target deactivated".to_owned(),
                format!(
                    "SELECT (deactivated_at IS NOT NULL)::text FROM org_members \
                     WHERE org_id = '{}' AND user_id = '{target_id}'",
                    org.org_id
                ),
            ),
            (
                "chat-hook target roster role".to_owned(),
                format!(
                    "SELECT role FROM conversation_members \
                     WHERE conversation_id = '{}' AND user_id = '{target_id}'",
                    channel.id
                ),
            ),
        ];
        cases.push(case);
    }

    // Create a blob: the insert's foreign-key check on the organization row. Presigning is
    // local, so this path reaches the lock with no object store call.
    {
        let org = make_org(db, auth_svc, "blob").await;
        let (_user_id, cookie) = invite_member(
            db,
            auth_svc,
            org.org_id,
            org.owner_id,
            "blob-user@acme.test",
            "Blob User",
        )
        .await;
        let mut case = base_case("create blob", "POST", "/v1/blobs".to_owned());
        case.cookie = Some(cookie);
        case.body = Some(json!({
            "filename": "notes.txt",
            "contentType": "text/plain",
            "sizeBytes": 5,
            "sha256": "a".repeat(64),
        }));
        case.expect_status = 201;
        case.locks = vec![format!(
            "SELECT id FROM organizations WHERE id = '{}' FOR UPDATE",
            org.org_id
        )];
        case.probes = vec![(
            "blobs in org".to_owned(),
            format!(
                "SELECT count(*)::text FROM blobs WHERE org_id = '{}'",
                org.org_id
            ),
        )];
        cases.push(case);
    }

    cases
}
