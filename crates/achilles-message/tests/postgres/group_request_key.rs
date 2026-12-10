//! Idempotent group create (W3-32) against the database: a repeated `Idempotency-Key` from the same
//! creator returns the first channel and writes nothing new, a concurrent pair with one key makes
//! one channel, and another creator or no key makes another. Uses the parent module's fixture.

use achilles_auth::OrgRole;
use achilles_message::{ConversationOutcome, CreateChannelInput, MessageError};
use uuid::Uuid;

use super::{Fixture, caller};

fn group(name: &str) -> CreateChannelInput {
    CreateChannelInput {
        name: name.to_owned(),
        description: String::new(),
        member_ids: Vec::new(),
        is_external: false,
    }
}

fn id_of(outcome: &ConversationOutcome) -> Uuid {
    match outcome {
        ConversationOutcome::Created(conv) | ConversationOutcome::Existing(conv) => conv.id,
    }
}

async fn rows_named(f: &Fixture, org_id: Uuid, name: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM conversations WHERE org_id = $1 AND name = $2")
        .bind(org_id)
        .bind(name)
        .fetch_one(&f.db.pool)
        .await
        .unwrap()
}

async fn created_events(f: &Fixture, org_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE org_id = $1 AND event_type = 'conversation.created'",
    )
    .bind(org_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn same_key_from_the_same_creator_returns_the_first_group() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let c = caller(org_id, alice, OrgRole::Member);

    let first = f
        .service
        .create_channel_with_key(&c, group("Planning"), Some("retry-key-1"))
        .await
        .unwrap();
    assert!(matches!(first, ConversationOutcome::Created(_)));
    let first_id = id_of(&first);

    // The same body under the same key replays the first group and writes nothing.
    let again = f
        .service
        .create_channel_with_key(&c, group("Planning"), Some("retry-key-1"))
        .await
        .unwrap();
    assert!(matches!(again, ConversationOutcome::Existing(_)));
    assert_eq!(id_of(&again), first_id);

    // Another body under the same key is a conflict and writes nothing.
    match f
        .service
        .create_channel_with_key(&c, group("Something else"), Some("retry-key-1"))
        .await
    {
        Err(MessageError::Conflict(_)) => {}
        Err(other) => panic!("expected a conflict, got {other:?}"),
        Ok(_) => panic!("a reused key with another body created or replayed a group"),
    }

    assert_eq!(rows_named(&f, org_id, "Planning").await, 1);
    assert_eq!(rows_named(&f, org_id, "Something else").await, 0);
    // The repeat writes no outbox row: one conversation.created for the one group.
    assert_eq!(created_events(&f, org_id).await, 1);
    f.finish().await;
}

#[tokio::test]
async fn concurrent_requests_with_one_key_make_one_group() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let c = caller(org_id, alice, OrgRole::Member);

    let mut handles = Vec::with_capacity(2);
    for _ in 0..2 {
        let svc = f.service.clone();
        let who = c.clone();
        handles.push(tokio::spawn(async move {
            svc.create_channel_with_key(&who, group("Vendor onboarding"), Some("concurrent-key-1"))
                .await
        }));
    }
    let mut ids = Vec::with_capacity(2);
    for handle in handles {
        let outcome = handle.await.unwrap().unwrap();
        ids.push(id_of(&outcome));
    }

    assert_eq!(ids[0], ids[1]);
    assert_eq!(rows_named(&f, org_id, "Vendor onboarding").await, 1);
    assert_eq!(created_events(&f, org_id).await, 1);
    f.finish().await;
}

#[tokio::test]
async fn a_different_creator_or_no_key_makes_another_group() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let bob = f.create_user(org_id, "member", "Bob").await;
    let ca = caller(org_id, alice, OrgRole::Member);
    let cb = caller(org_id, bob, OrgRole::Member);

    let by_alice = f
        .service
        .create_channel_with_key(&ca, group("Design review"), Some("shared-key-2"))
        .await
        .unwrap();
    let by_bob = f
        .service
        .create_channel_with_key(&cb, group("Design review"), Some("shared-key-2"))
        .await
        .unwrap();
    let keyless_one = f
        .service
        .create_channel_with_key(&ca, group("Design review"), None)
        .await
        .unwrap();
    let keyless_two = f
        .service
        .create_channel_with_key(&ca, group("Design review"), None)
        .await
        .unwrap();

    assert!(matches!(by_bob, ConversationOutcome::Created(_)));
    let ids = [
        id_of(&by_alice),
        id_of(&by_bob),
        id_of(&keyless_one),
        id_of(&keyless_two),
    ];
    let distinct: std::collections::HashSet<Uuid> = ids.into_iter().collect();
    assert_eq!(distinct.len(), 4);
    assert_eq!(rows_named(&f, org_id, "Design review").await, 4);
    f.finish().await;
}

#[tokio::test]
async fn malformed_key_is_a_field_error_and_writes_nothing() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let c = caller(org_id, alice, OrgRole::Member);

    for bad in ["bad key!", "sys.reserved", "", &"x".repeat(129)] {
        let err = f
            .service
            .create_channel_with_key(&c, group("Ops"), Some(bad))
            .await
            .unwrap_err();
        match err {
            MessageError::Invalid(errors) => {
                assert!(
                    errors.iter().any(|e| e.field == "Idempotency-Key"),
                    "no Idempotency-Key field error for {bad:?}"
                );
            }
            other => panic!("expected a field error for {bad:?}, got {other:?}"),
        }
    }

    assert_eq!(rows_named(&f, org_id, "Ops").await, 0);
    f.finish().await;
}

#[tokio::test]
async fn a_reused_key_with_another_member_list_is_a_conflict() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let bob = f.create_user(org_id, "member", "Bob").await;
    let c = caller(org_id, alice, OrgRole::Member);
    let with_bob = |ids: Vec<Uuid>| CreateChannelInput {
        name: "Hiring loop".to_owned(),
        description: String::new(),
        member_ids: ids.iter().map(Uuid::to_string).collect(),
        is_external: false,
    };

    let first = f
        .service
        .create_channel_with_key(&c, with_bob(vec![bob]), Some("roster-key-1"))
        .await
        .unwrap();
    let first_id = id_of(&first);
    // The member list is part of the request: the same key with no member is a conflict.
    match f
        .service
        .create_channel_with_key(&c, with_bob(Vec::new()), Some("roster-key-1"))
        .await
    {
        Err(MessageError::Conflict(_)) => {}
        Err(other) => panic!("expected a conflict, got {other:?}"),
        Ok(_) => panic!("a reused key with another member list was accepted"),
    }
    // The original body still replays the first group.
    let again = f
        .service
        .create_channel_with_key(&c, with_bob(vec![bob]), Some("roster-key-1"))
        .await
        .unwrap();
    assert_eq!(id_of(&again), first_id);
    assert_eq!(rows_named(&f, org_id, "Hiring loop").await, 1);
    f.finish().await;
}

#[tokio::test]
async fn concurrent_requests_with_one_key_and_other_bodies_make_one_group() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let c = caller(org_id, alice, OrgRole::Member);

    let mut handles = Vec::with_capacity(2);
    for name in ["Roadmap A", "Roadmap B"] {
        let svc = f.service.clone();
        let who = c.clone();
        handles.push(tokio::spawn(async move {
            svc.create_channel_with_key(&who, group(name), Some("concurrent-conflict-1"))
                .await
        }));
    }
    let mut created = 0;
    let mut conflicts = 0;
    for handle in handles {
        match handle.await.unwrap() {
            Ok(ConversationOutcome::Created(_)) => created += 1,
            Ok(ConversationOutcome::Existing(_)) => panic!("the other body replayed"),
            Err(MessageError::Conflict(_)) => conflicts += 1,
            Err(other) => panic!("unexpected error {other:?}"),
        }
    }
    assert_eq!((created, conflicts), (1, 1));
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM conversations WHERE org_id = $1 AND request_key = 'concurrent-conflict-1'",
    )
    .bind(org_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(rows, 1);
    f.finish().await;
}

fn group_with(name: &str, member: Uuid) -> CreateChannelInput {
    CreateChannelInput {
        name: name.to_owned(),
        description: String::new(),
        member_ids: vec![member.to_string()],
        is_external: false,
    }
}

#[tokio::test]
async fn a_replay_after_the_creator_left_is_not_found_and_makes_no_group() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let bob = f.create_user(org_id, "member", "Bob").await;
    let ca = caller(org_id, alice, OrgRole::Member);

    let first = f
        .service
        .create_channel_with_key(&ca, group_with("Leave replay", bob), Some("leave-key-1"))
        .await
        .unwrap();
    let group_id = id_of(&first);

    f.service
        .leave_conversation_with_handover(&ca, group_id, Some(bob))
        .await
        .unwrap();

    let replay = f
        .service
        .create_channel_with_key(&ca, group_with("Leave replay", bob), Some("leave-key-1"))
        .await;
    assert!(
        matches!(replay, Err(MessageError::NotFound)),
        "got {replay:?}"
    );
    assert_eq!(rows_named(&f, org_id, "Leave replay").await, 1);
    f.finish().await;
}

#[tokio::test]
async fn a_replay_after_the_group_was_dissolved_is_not_found_and_makes_no_group() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let alice = f.create_user(org_id, "member", "Alice").await;
    let bob = f.create_user(org_id, "member", "Bob").await;
    let ca = caller(org_id, alice, OrgRole::Member);

    let first = f
        .service
        .create_channel_with_key(
            &ca,
            group_with("Dissolve replay", bob),
            Some("dissolve-key-1"),
        )
        .await
        .unwrap();
    let group_id = id_of(&first);

    f.service
        .dissolve_conversation(&ca, group_id)
        .await
        .unwrap();

    let replay = f
        .service
        .create_channel_with_key(
            &ca,
            group_with("Dissolve replay", bob),
            Some("dissolve-key-1"),
        )
        .await;
    assert!(
        matches!(replay, Err(MessageError::NotFound)),
        "got {replay:?}"
    );
    assert_eq!(rows_named(&f, org_id, "Dissolve replay").await, 1);
    f.finish().await;
}
