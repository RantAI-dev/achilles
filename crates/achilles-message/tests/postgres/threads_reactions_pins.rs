//! PostgreSQL integration tests for threads, reactions, pins, and lock ordering (W2-1 PR2).

use super::{Fixture, RecordingFanout, caller};
use achilles_auth::OrgRole;
use achilles_message::{
    ConversationOutcome, CreateChannelInput, MessageError, MessageListParams, SendMessageInput,
    process_one_outbox_row,
};
use uuid::Uuid;

#[tokio::test]
async fn thread_reply_updates_root_emits_events_and_replays_current_state() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_author = f.create_user(org_id, "member", "Author").await;
    let u_replier = f.create_user(org_id, "admin", "Replier").await;
    let u_leaver = f.create_user(org_id, "guest", "Leaver").await;
    let c_author = caller(org_id, u_author, OrgRole::Member);
    let c_replier = caller(org_id, u_replier, OrgRole::Admin);
    let c_leaver = caller(org_id, u_leaver, OrgRole::Guest);

    let room = f
        .service
        .create_channel(
            &c_author,
            CreateChannelInput {
                is_external: false,
                name: "threads".to_owned(),
                description: String::new(),
                member_ids: vec![u_replier.to_string(), u_leaver.to_string()],
            },
        )
        .await
        .unwrap();

    let root = f
        .service
        .send_message(
            &c_author,
            room.id,
            SendMessageInput {
                body: "root post".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("root-1".to_owned()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // Leaver replies once, then leaves before the next reply.
    f.service
        .send_message(
            &c_leaver,
            room.id,
            SendMessageInput {
                body: "early reply".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("r-early".to_owned()),
                thread_root_id: Some(root.id.to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    f.service
        .leave_conversation(&c_leaver, room.id)
        .await
        .unwrap();

    let fanout = RecordingFanout::default();
    while process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    fanout.take();

    let reply_body = format!("  {}  ", "z".repeat(150));
    let reply = f
        .service
        .send_message(
            &c_replier,
            room.id,
            SendMessageInput {
                body: reply_body,
                attachment_ids: Vec::new(),
                idempotency_key: Some("r-key".to_owned()),
                thread_root_id: Some(root.id.to_string().to_ascii_uppercase()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(reply.thread_root_id, Some(root.id));
    assert_eq!(reply.rev, 0);

    let fetched_root = f
        .service
        .get_message(&c_author, room.id, root.id)
        .await
        .unwrap();
    assert_eq!(fetched_root.reply_count, 2);
    assert_eq!(
        fetched_root.last_reply_at.as_deref(),
        Some(reply.created_at.as_str())
    );
    assert_eq!(fetched_root.rev, 2);

    while process_one_outbox_row(&f.db.pool, &fanout)
        .await
        .unwrap()
        .progressed()
    {}
    let events = fanout.take();

    let replied: Vec<_> = events
        .iter()
        .filter(|(_, _, ev)| ev.event_type == "message.replied")
        .collect();
    // Only the active root author receives message.replied (sender and leaver are excluded).
    assert_eq!(replied.len(), 1);
    assert_eq!(replied[0].1, u_author);
    assert_eq!(replied[0].2.data["preview"], "z".repeat(140));
    assert_eq!(replied[0].2.data["threadRootId"], root.id.to_string());

    // Reaction on the reply shows up on idempotent replay.
    f.service
        .react(&c_author, room.id, reply.id, "👍")
        .await
        .unwrap();
    let replayed = f
        .service
        .send_message(
            &c_replier,
            room.id,
            SendMessageInput {
                body: "z".repeat(150),
                attachment_ids: Vec::new(),
                idempotency_key: Some("r-key".to_owned()),
                thread_root_id: Some(root.id.to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(replayed.id, reply.id);
    assert_eq!(replayed.rev, 1);
    assert_eq!(replayed.reactions.len(), 1);
    assert_eq!(replayed.reactions[0].emoji, "👍");

    // Bad threadRootId is validated before idempotency replay.
    let bad = f
        .service
        .send_message(
            &c_replier,
            room.id,
            SendMessageInput {
                body: "z".repeat(150),
                attachment_ids: Vec::new(),
                idempotency_key: Some("r-key".to_owned()),
                thread_root_id: Some(Uuid::now_v7().to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    match bad {
        MessageError::Invalid(errs) => assert_eq!(errs[0].field, "/threadRootId"),
        other => panic!("unexpected: {other:?}"),
    }

    // Listing replies on a reply itself returns 400 on messageId.
    let reply_as_root = f
        .service
        .list_replies(&c_author, room.id, reply.id, &MessageListParams::default())
        .await
        .unwrap_err();
    match reply_as_root {
        MessageError::Invalid(errs) => assert_eq!(errs[0].field, "messageId"),
        other => panic!("unexpected: {other:?}"),
    }

    f.finish().await;
}

#[tokio::test]
async fn reaction_cap_50_user_ids_and_racing_leave_behaviour() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_author = f.create_user(org_id, "member", "Author").await;
    let u_other = f.create_user(org_id, "admin", "Other").await;
    let c_author = caller(org_id, u_author, OrgRole::Member);
    let c_other = caller(org_id, u_other, OrgRole::Admin);

    let mut member_ids = vec![u_other.to_string()];
    let mut crowd = Vec::with_capacity(51);
    for i in 0..51 {
        let uid = f.create_user(org_id, "member", &format!("U{i}")).await;
        member_ids.push(uid.to_string());
        crowd.push(caller(org_id, uid, OrgRole::Member));
    }

    let room = f
        .service
        .create_channel(
            &c_author,
            CreateChannelInput {
                is_external: false,
                name: "reactions".to_owned(),
                description: String::new(),
                member_ids,
            },
        )
        .await
        .unwrap();

    let msg = f
        .service
        .send_message(
            &c_author,
            room.id,
            SendMessageInput {
                body: "react here".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("m1".to_owned()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();

    for c in &crowd {
        f.service.react(c, room.id, msg.id, "🔥").await.unwrap();
    }
    let fetched = f
        .service
        .get_message(&c_author, room.id, msg.id)
        .await
        .unwrap();
    assert_eq!(fetched.reactions.len(), 1);
    assert_eq!(fetched.reactions[0].count, 51);
    assert_eq!(fetched.reactions[0].user_ids.len(), 50);
    assert_eq!(
        fetched.reactions[0].user_ids,
        crowd[..50].iter().map(|c| c.user_id).collect::<Vec<_>>()
    );

    // Reaction racing a leave: hold FOR UPDATE on c_other's member row, then delete it.
    let mut lock_tx = f.db.pool.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 FOR UPDATE",
    )
    .bind(room.id)
    .bind(u_other)
    .fetch_one(&mut *lock_tx)
    .await
    .unwrap();

    let svc = f.service.clone();
    let cid = room.id;
    let mid = msg.id;
    let react_handle = tokio::spawn(async move { svc.react(&c_other, cid, mid, "👍").await });

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
        .bind(room.id)
        .bind(u_other)
        .execute(&mut *lock_tx)
        .await
        .unwrap();
    lock_tx.commit().await.unwrap();

    let err = react_handle.await.unwrap().unwrap_err();
    assert!(matches!(err, MessageError::NotFound), "{err:?}");

    f.finish().await;
}

#[tokio::test]
async fn pins_enforce_guest_reply_limit_and_concurrent_writes_never_deadlock() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let u_member = f.create_user(org_id, "member", "Member").await;
    let u_admin = f.create_user(org_id, "admin", "Admin").await;
    let u_guest = f.create_user(org_id, "guest", "Guest").await;
    let c_member = caller(org_id, u_member, OrgRole::Member);
    let c_admin = caller(org_id, u_admin, OrgRole::Admin);
    let c_guest = caller(org_id, u_guest, OrgRole::Guest);

    let room = f
        .service
        .create_channel(
            &c_member,
            CreateChannelInput {
                is_external: false,
                name: "pins".to_owned(),
                description: String::new(),
                member_ids: vec![u_admin.to_string(), u_guest.to_string()],
            },
        )
        .await
        .unwrap();

    let root = f
        .service
        .send_message(
            &c_member,
            room.id,
            SendMessageInput {
                body: "root".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("root".to_owned()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // Unknown message is NotFound even for a guest (decision 13a).
    assert!(matches!(
        f.service
            .pin_message(&c_guest, room.id, Uuid::now_v7())
            .await,
        Err(MessageError::NotFound)
    ));
    // Known message returns PermissionDenied for a guest.
    assert!(matches!(
        f.service.pin_message(&c_guest, room.id, root.id).await,
        Err(MessageError::PermissionDenied)
    ));

    // Concurrent reply + react + pin + reply on the same root finish cleanly without deadlock.
    let (r1, rxn, pinned, r2) = tokio::join!(
        f.service.send_message(
            &c_member,
            room.id,
            SendMessageInput {
                body: "r1".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("cr1".to_owned()),
                thread_root_id: Some(root.id.to_string()),
                ..Default::default()
            },
        ),
        f.service.react(&c_member, room.id, root.id, "🔥"),
        f.service.pin_message(&c_admin, room.id, root.id),
        f.service.send_message(
            &c_admin,
            room.id,
            SendMessageInput {
                body: "r2".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("cr2".to_owned()),
                thread_root_id: Some(root.id.to_string()),
                ..Default::default()
            },
        ),
    );
    let r1 = r1.unwrap();
    rxn.unwrap();
    pinned.unwrap();
    r2.unwrap();

    let final_root = f
        .service
        .get_message(&c_member, room.id, root.id)
        .await
        .unwrap();
    assert_eq!(final_root.rev, 4);
    assert_eq!(final_root.reply_count, 2);

    // Pinning a reply is Conflict.
    assert!(matches!(
        f.service.pin_message(&c_admin, room.id, r1.id).await,
        Err(MessageError::Conflict(_))
    ));

    // Unpin audits in caller's org; ext_dm audits only in caller's org.
    f.service
        .unpin_message(&c_admin, room.id, root.id)
        .await
        .unwrap();

    let org_b = f.create_org("OrgB").await;
    let u_b = f.create_user(org_b, "member", "Bob").await;
    f.accept_external_contact(org_id, u_member, "m@a.test", org_b, u_b, "b@b.test")
        .await;
    let c_b = caller(org_b, u_b, OrgRole::Member);
    let ext = match f
        .service
        .create_ext_dm_with_id(&c_member, Uuid::now_v7(), u_b)
        .await
        .unwrap()
    {
        ConversationOutcome::Created(c) | ConversationOutcome::Existing(c) => c,
    };
    let ext_msg = f
        .service
        .send_message(
            &c_member,
            ext.id,
            SendMessageInput {
                body: "hi".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("ext-1".to_owned()),
                thread_root_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    f.service
        .pin_message(&c_b, ext.id, ext_msg.id)
        .await
        .unwrap();

    let b_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'message.pinned'",
    )
    .bind(org_b)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(b_audits, 1);

    f.finish().await;
}
