//! W2-13 chat history visibility against the database: the join rule, the toggle and its reset,
//! leave and rejoin, the add-versus-send race, and the reads that hide messages at or below a cut.
//! Uses the parent module's fixture (`super::Fixture`).

use achilles_auth::OrgRole;
use achilles_message::{
    AttachmentField, AttachmentInput, Caller, Conversation, CreateChannelInput, MessageError,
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

fn reply(body: &str, key: &str, root: Uuid) -> SendMessageInput {
    SendMessageInput {
        thread_root_id: Some(root.to_string()),
        ..text(body, key)
    }
}

async fn channel(f: &Fixture, owner: &Caller, members: &[Uuid]) -> Conversation {
    f.service
        .create_channel(
            owner,
            CreateChannelInput {
                name: "history".to_owned(),
                description: String::new(),
                member_ids: members.iter().map(Uuid::to_string).collect(),
                is_external: false,
            },
        )
        .await
        .unwrap()
}

async fn visible_seqs(f: &Fixture, who: &Caller, conversation_id: Uuid) -> Vec<i64> {
    f.service
        .list_messages(who, conversation_id, &MessageListParams::default())
        .await
        .unwrap()
        .data
        .iter()
        .map(|m| m.seq)
        .collect()
}

async fn cut_of(f: &Fixture, user_id: Uuid, conversation_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT hidden_through_seq FROM conversation_members \
         WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conversation_id)
    .bind(user_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

async fn roster_snapshot(f: &Fixture, conversation_id: Uuid) -> Vec<(Uuid, i64, i64)> {
    sqlx::query_as::<_, (Uuid, i64, i64)>(
        "SELECT user_id, last_read_seq, hidden_through_seq FROM conversation_members \
         WHERE conversation_id = $1 ORDER BY user_id",
    )
    .bind(conversation_id)
    .fetch_all(&f.db.pool)
    .await
    .unwrap()
}

async fn audit_count(f: &Fixture, conversation_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM audit_logs \
         WHERE action = 'conversation.history_visibility_changed' AND object_id = $1",
    )
    .bind(conversation_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn an_internal_add_while_off_starts_the_newcomer_after_the_history() {
    let f = Fixture::new().await;
    let org = f.create_org("Cut Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let newcomer = f.create_user(org, "member", "Newcomer").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let newcomer_c = caller(org, newcomer, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;

    f.service
        .send_message(&member_c, room.id, text("one", "k1"))
        .await
        .unwrap();
    f.service
        .send_message(&member_c, room.id, text("two", "k2"))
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

    assert_eq!(cut_of(&f, newcomer, room.id).await, 2);
    let view = f
        .service
        .get_conversation(&newcomer_c, room.id)
        .await
        .unwrap();
    assert_eq!(view.hidden_through_seq, 2);
    assert_eq!(view.unread_count, 0);
    assert!(view.last_message.is_none());
    assert!(visible_seqs(&f, &newcomer_c, room.id).await.is_empty());

    f.service
        .send_message(&member_c, room.id, text("three", "k3"))
        .await
        .unwrap();
    assert_eq!(visible_seqs(&f, &newcomer_c, room.id).await, vec![3]);
    let view = f
        .service
        .get_conversation(&newcomer_c, room.id)
        .await
        .unwrap();
    assert_eq!(view.unread_count, 1);
    assert_eq!(view.last_message.map(|m| m.seq), Some(3));

    // The owner who turned the setting off keeps no cut: full history.
    assert_eq!(cut_of(&f, owner, room.id).await, 0);
    f.finish().await;
}

#[tokio::test]
async fn assign_owner_newcomer_gets_full_history_even_while_off() {
    let f = Fixture::new().await;
    let org = f.create_org("Admin Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let admin = f.create_user(org, "admin", "Org Admin").await;
    let newowner = f.create_user(org, "member", "New Owner").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let admin_c = caller(org, admin, OrgRole::Admin);
    let newowner_c = caller(org, newowner, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    f.service
        .send_message(&member_c, room.id, text("before", "k1"))
        .await
        .unwrap();
    f.service
        .set_history_visibility(&owner_c, room.id, false)
        .await
        .unwrap();

    // assign-owner only runs on an orphaned group: its owner is deactivated.
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE user_id = $1")
        .bind(owner)
        .execute(&f.db.pool)
        .await
        .unwrap();
    f.service
        .assign_owner(&admin_c, room.id, newowner)
        .await
        .unwrap();

    assert_eq!(cut_of(&f, newowner, room.id).await, 0);
    assert_eq!(visible_seqs(&f, &newowner_c, room.id).await, vec![1]);
    f.finish().await;
}

#[tokio::test]
async fn turning_the_setting_on_resets_every_cut_and_off_writes_no_roster_row() {
    let f = Fixture::new().await;
    let org = f.create_org("Toggle Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let early = f.create_user(org, "member", "Early").await;
    let late = f.create_user(org, "member", "Late").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let early_c = caller(org, early, OrgRole::Member);
    let late_c = caller(org, late, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    f.service
        .send_message(&member_c, room.id, text("one", "k1"))
        .await
        .unwrap();

    // off: nothing is written to the roster.
    let before = roster_snapshot(&f, room.id).await;
    let off = f
        .service
        .set_history_visibility(&owner_c, room.id, false)
        .await
        .unwrap();
    assert!(!off.history_visible_to_new_members);
    assert_eq!(roster_snapshot(&f, room.id).await, before);
    assert_eq!(audit_count(&f, room.id).await, 1);

    // A member added while off is cut at the counter (1).
    f.service
        .add_members(&owner_c, room.id, &[early.to_string()])
        .await
        .unwrap();
    assert_eq!(cut_of(&f, early, room.id).await, 1);
    f.service
        .send_message(&member_c, room.id, text("two", "k2"))
        .await
        .unwrap();

    // on: every cut goes to 0, the early member sees the whole history again.
    let on = f
        .service
        .set_history_visibility(&owner_c, room.id, true)
        .await
        .unwrap();
    assert!(on.history_visible_to_new_members);
    assert_eq!(on.hidden_through_seq, 0);
    assert_eq!(cut_of(&f, early, room.id).await, 0);
    assert_eq!(cut_of(&f, member, room.id).await, 0);
    assert_eq!(visible_seqs(&f, &early_c, room.id).await, vec![1, 2]);
    assert_eq!(audit_count(&f, room.id).await, 2);

    // off again: members present at the last "on" keep full history; a later joiner is cut.
    f.service
        .set_history_visibility(&owner_c, room.id, false)
        .await
        .unwrap();
    assert_eq!(cut_of(&f, early, room.id).await, 0);
    f.service
        .add_members(&owner_c, room.id, &[late.to_string()])
        .await
        .unwrap();
    assert_eq!(cut_of(&f, late, room.id).await, 2);
    assert!(visible_seqs(&f, &late_c, room.id).await.is_empty());
    assert_eq!(visible_seqs(&f, &early_c, room.id).await, vec![1, 2]);
    assert_eq!(audit_count(&f, room.id).await, 3);

    // An unchanged value is a 200 with no write and no audit row.
    f.service
        .set_history_visibility(&owner_c, room.id, false)
        .await
        .unwrap();
    assert_eq!(audit_count(&f, room.id).await, 3);
    f.finish().await;
}

#[tokio::test]
async fn only_owners_and_admins_may_change_the_setting() {
    let f = Fixture::new().await;
    let org = f.create_org("Role Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;

    let refused = f
        .service
        .set_history_visibility(&member_c, room.id, false)
        .await;
    assert!(
        matches!(refused, Err(MessageError::PermissionDenied)),
        "a member must not change the setting, got {refused:?}"
    );
    f.finish().await;
}

#[tokio::test]
async fn leave_and_rejoin_cut_from_the_latest_join_in_both_states() {
    let f = Fixture::new().await;
    let org = f.create_org("Rejoin Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let rejoiner = f.create_user(org, "member", "Rejoiner").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let rejoin_c = caller(org, rejoiner, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member, rejoiner]).await;
    f.service
        .send_message(&member_c, room.id, text("one", "k1"))
        .await
        .unwrap();

    // off: the cut follows each join, not the first one.
    f.service
        .set_history_visibility(&owner_c, room.id, false)
        .await
        .unwrap();
    f.service
        .leave_conversation(&rejoin_c, room.id)
        .await
        .unwrap();
    f.service
        .send_message(&member_c, room.id, text("two", "k2"))
        .await
        .unwrap();
    f.service
        .add_members(&owner_c, room.id, &[rejoiner.to_string()])
        .await
        .unwrap();
    assert_eq!(cut_of(&f, rejoiner, room.id).await, 2);
    assert!(visible_seqs(&f, &rejoin_c, room.id).await.is_empty());

    // on: a rejoin sees everything.
    f.service
        .set_history_visibility(&owner_c, room.id, true)
        .await
        .unwrap();
    f.service
        .leave_conversation(&rejoin_c, room.id)
        .await
        .unwrap();
    f.service
        .add_members(&owner_c, room.id, &[rejoiner.to_string()])
        .await
        .unwrap();
    assert_eq!(cut_of(&f, rejoiner, room.id).await, 0);
    assert_eq!(visible_seqs(&f, &rejoin_c, room.id).await, vec![1, 2]);
    f.finish().await;
}

#[tokio::test]
async fn an_add_racing_concurrent_sends_shows_exactly_the_messages_after_its_cut() {
    let f = Fixture::new().await;
    let org = f.create_org("Race Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let newcomer = f.create_user(org, "member", "Newcomer").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let newcomer_c = caller(org, newcomer, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    f.service
        .set_history_visibility(&owner_c, room.id, false)
        .await
        .unwrap();

    let mut sends = Vec::new();
    for i in 0..12 {
        let svc = f.service.clone();
        let who = member_c.clone();
        let cid = room.id;
        sends.push(tokio::spawn(async move {
            svc.send_message(&who, cid, text(&format!("race {i}"), &format!("race-{i}")))
                .await
        }));
    }
    let svc = f.service.clone();
    let add_caller = owner_c.clone();
    let newcomer_id = newcomer.to_string();
    let cid = room.id;
    let add = tokio::spawn(async move { svc.add_members(&add_caller, cid, &[newcomer_id]).await });
    for send in sends {
        send.await.unwrap().unwrap();
    }
    add.await.unwrap().unwrap();

    let cut = cut_of(&f, newcomer, room.id).await;
    let all: Vec<i64> =
        sqlx::query_scalar("SELECT seq FROM messages WHERE conversation_id = $1 ORDER BY seq")
            .bind(room.id)
            .fetch_all(&f.db.pool)
            .await
            .unwrap();
    let expected: Vec<i64> = all.iter().copied().filter(|seq| *seq > cut).collect();
    assert_eq!(visible_seqs(&f, &newcomer_c, room.id).await, expected);
    f.finish().await;
}

#[tokio::test]
async fn a_reply_to_a_hidden_root_is_hidden_everywhere_it_is_read() {
    let f = Fixture::new().await;
    let org = f.create_org("Thread Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let newcomer = f.create_user(org, "member", "Newcomer").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let newcomer_c = caller(org, newcomer, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;

    let root = f
        .service
        .send_message(&member_c, room.id, text("root", "k-root"))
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
    let visible = f
        .service
        .send_message(&member_c, room.id, text("visible", "k-visible"))
        .await
        .unwrap();
    let hidden_reply = f
        .service
        .send_message(&member_c, room.id, reply("reply", "k-reply", root.id))
        .await
        .unwrap();
    assert_eq!(hidden_reply.seq, 3);

    // Hidden on the list, single, replies and lastMessage; the visible message is the newest seen.
    assert_eq!(visible_seqs(&f, &newcomer_c, room.id).await, vec![2]);
    assert!(matches!(
        f.service.get_message(&newcomer_c, room.id, root.id).await,
        Err(MessageError::NotFound)
    ));
    assert!(matches!(
        f.service
            .get_message(&newcomer_c, room.id, hidden_reply.id)
            .await,
        Err(MessageError::NotFound)
    ));
    assert!(matches!(
        f.service
            .list_replies(&newcomer_c, room.id, root.id, &MessageListParams::default())
            .await,
        Err(MessageError::NotFound)
    ));
    assert!(matches!(
        f.service.react(&newcomer_c, room.id, root.id, "👍").await,
        Err(MessageError::NotFound)
    ));

    let view = f
        .service
        .get_conversation(&newcomer_c, room.id)
        .await
        .unwrap();
    assert_eq!(view.last_message.as_ref().map(|m| m.id), Some(visible.id));
    // Unread skips the hidden reply, which is the newest message: 2 unread minus 1 hidden = 1.
    assert_eq!(view.unread_count, 1);

    // Reading up to lastMessage clears the unread count, hidden tail included.
    let read = f
        .service
        .mark_read(&newcomer_c, room.id, visible.seq)
        .await
        .unwrap();
    assert_eq!(read.unread_count, 0);
    f.finish().await;
}

#[tokio::test]
async fn the_cut_row_stores_a_read_cursor_at_or_above_it() {
    let f = Fixture::new().await;
    let org = f.create_org("Cursor Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    f.service
        .send_message(&member_c, room.id, text("one", "k1"))
        .await
        .unwrap();
    f.service
        .set_history_visibility(&owner_c, room.id, false)
        .await
        .unwrap();
    let newcomer = f.create_user(org, "member", "Newcomer").await;
    f.service
        .add_members(&owner_c, room.id, &[newcomer.to_string()])
        .await
        .unwrap();
    let row = sqlx::query(
        "SELECT last_read_seq, hidden_through_seq FROM conversation_members \
         WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(room.id)
    .bind(newcomer)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(row.try_get::<i64, _>("last_read_seq").unwrap(), 1);
    assert_eq!(row.try_get::<i64, _>("hidden_through_seq").unwrap(), 1);
    f.finish().await;
}

/// A ready blob the `uploader` may view, so a send can attach it.
async fn insert_ready_blob(f: &Fixture, org_id: Uuid, uploader: Uuid, name: &str) -> Uuid {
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
         VALUES ($1, $2, $3, 3, 'text/plain', $4, 'ready', $5, now() + interval '1 day', now())",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(vec![7_u8; 32])
    .bind(name)
    .bind(format!("key-{blob_id}"))
    .execute(&f.db.pool)
    .await
    .unwrap();
    blob_id
}

fn with_attachment(body: &str, key: &str, blob: Uuid) -> SendMessageInput {
    SendMessageInput {
        attachment_ids: vec![AttachmentInput {
            field: AttachmentField::Id(0),
            blob_id: Some(blob),
            duration_ms: None,
            waveform: None,
        }],
        ..text(body, key)
    }
}

#[tokio::test]
async fn the_dispatcher_drops_a_recipient_whose_cut_hides_the_thread() {
    let f = Fixture::new().await;
    let org = f.create_org("Dispatch Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let newcomer = f.create_user(org, "member", "Newcomer").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    let root = f
        .service
        .send_message(&member_c, room.id, text("root", "d-root"))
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
    let reply_msg = f
        .service
        .send_message(
            &member_c,
            room.id,
            reply("hidden reply", "d-reply", root.id),
        )
        .await
        .unwrap();
    let plain = f
        .service
        .send_message(&member_c, room.id, text("plain", "d-plain"))
        .await
        .unwrap();

    let fanout = RecordingFanout::default();
    while achilles_message::process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}

    let events = fanout.take();
    let recipients_of = |message_id: Uuid| -> Vec<Uuid> {
        events
            .iter()
            .filter(|(_, _, e)| {
                e.event_type == "message.created"
                    && e.data["message"]["id"] == message_id.hyphenated().to_string()
            })
            .map(|(_, user, _)| *user)
            .collect()
    };
    let to_reply = recipients_of(reply_msg.id);
    assert!(
        to_reply.contains(&member),
        "the root author still gets the reply"
    );
    assert!(
        !to_reply.contains(&newcomer),
        "a reply to a hidden root must not reach the newcomer, got {to_reply:?}"
    );
    let to_plain = recipients_of(plain.id);
    assert!(
        to_plain.contains(&newcomer),
        "a visible message reaches the newcomer"
    );
    f.finish().await;
}

#[tokio::test]
async fn an_attachment_on_only_hidden_messages_is_not_found_for_the_newcomer() {
    let f = Fixture::new().await;
    let org = f.create_org("Blob Org").await;
    let owner = f.create_user(org, "owner", "Owner").await;
    let member = f.create_user(org, "member", "Member").await;
    let newcomer = f.create_user(org, "member", "Newcomer").await;
    let owner_c = caller(org, owner, OrgRole::Owner);
    let member_c = caller(org, member, OrgRole::Member);
    let newcomer_c = caller(org, newcomer, OrgRole::Member);
    let room = channel(&f, &owner_c, &[member]).await;
    let old_blob = insert_ready_blob(&f, org, member, "old.txt").await;
    let shared_blob = insert_ready_blob(&f, org, member, "shared.txt").await;
    f.service
        .send_message(
            &member_c,
            room.id,
            with_attachment("old", "b-old", old_blob),
        )
        .await
        .unwrap();
    f.service
        .send_message(
            &member_c,
            room.id,
            with_attachment("old shared", "b-shared-old", shared_blob),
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
    f.service
        .send_message(
            &member_c,
            room.id,
            with_attachment("new shared", "b-shared-new", shared_blob),
        )
        .await
        .unwrap();

    let download = |blob: Uuid| {
        let svc = f.service.clone();
        let who = newcomer_c.clone();
        async move { svc.resolve_attachment_download(&who, room.id, blob).await }
    };
    assert!(
        matches!(download(old_blob).await, Err(MessageError::NotFound)),
        "a blob only on hidden messages is not found"
    );
    assert!(
        download(shared_blob).await.is_ok(),
        "a blob that a visible message also carries downloads"
    );
    f.finish().await;
}

#[tokio::test]
async fn an_external_add_while_off_shows_the_members_added_message_and_nothing_before_it() {
    let f = Fixture::new().await;
    let org_a = f.create_org("Host Org").await;
    let org_b = f.create_org("Guest Org").await;
    let host = f.create_user(org_a, "member", "Host").await;
    let first = f.create_user(org_b, "member", "First").await;
    let second = f.create_user(org_b, "member", "Second").await;
    f.accept_external_contact(org_a, host, "host@a.test", org_b, first, "first@b.test")
        .await;
    f.accept_external_contact(org_a, host, "host@a.test", org_b, second, "second@b.test")
        .await;
    let host_c = caller(org_a, host, OrgRole::Member);
    let second_c = caller(org_b, second, OrgRole::Member);
    let room = f
        .service
        .create_channel(
            &host_c,
            CreateChannelInput {
                name: "external history".to_owned(),
                description: String::new(),
                member_ids: vec![first.to_string()],
                is_external: true,
            },
        )
        .await
        .unwrap();
    f.service
        .send_message(&host_c, room.id, text("before", "x-before"))
        .await
        .unwrap();
    f.service
        .set_history_visibility(&host_c, room.id, false)
        .await
        .unwrap();

    f.service
        .add_members(&host_c, room.id, &[second.to_string()])
        .await
        .unwrap();

    // The members_added system message is seq 2: the newcomer's cut is 1, one unread (that message).
    assert_eq!(cut_of(&f, second, room.id).await, 1);
    assert_eq!(visible_seqs(&f, &second_c, room.id).await, vec![2]);
    let view = f
        .service
        .get_conversation(&second_c, room.id)
        .await
        .unwrap();
    assert_eq!(view.unread_count, 1);
    f.finish().await;
}
