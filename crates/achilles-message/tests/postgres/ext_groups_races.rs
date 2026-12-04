//! PostgreSQL race and determinism tests for the PR3b review fixes (external groups and cards).
//!
//! The race tests hold a lock from a second connection and poll `pg_stat_activity` for the
//! blocked statement, the way `mentions_buzz_system.rs` does; never a bare sleep. The fixture
//! helpers repeat the ones in `ext_groups_cards.rs`, which is protected and cannot export them.

use std::sync::Arc;

use achilles_auth::{BoxFuture, OrgRole};
use achilles_message::{
    CardAction, CardActionContext, CardActionInput, CardActionStyle, CardCreateContext,
    CardCreated, CardError, CardHandler, CardOutcome, CardRegistry, CardRender, CardView,
    ConversationOutcome, CreateChannelInput, MessageError,
};
use uuid::Uuid;

use super::{Fixture, caller};

/// Ids of one external group: the host org and its member, and the contact's org and user.
struct ExternalGroup {
    org_a: Uuid,
    org_b: Uuid,
    host: Uuid,
    ext: Uuid,
    channel: Uuid,
}

/// Creates a host member in org A and an accepted contact in org B, and an external group with
/// the contact.
async fn external_group(f: &Fixture) -> ExternalGroup {
    let org_a = f.create_org("OrgA").await;
    let org_b = f.create_org("OrgB").await;
    let host = f.create_user(org_a, "member", "Host").await;
    let ext = f.create_user(org_b, "member", "Ext").await;
    f.accept_external_contact(org_a, host, "host@a.test", org_b, ext, "ext@b.test")
        .await;
    let c_host = caller(org_a, host, OrgRole::Member);
    let channel = f
        .service
        .create_channel(
            &c_host,
            CreateChannelInput {
                name: "external room".to_owned(),
                description: String::new(),
                member_ids: vec![ext.to_string()],
                is_external: true,
            },
        )
        .await
        .unwrap();
    ExternalGroup {
        org_a,
        org_b,
        host,
        ext,
        channel: channel.id,
    }
}

/// The org of a user's roster row in a conversation, if any.
async fn roster_org(f: &Fixture, conversation_id: Uuid, user_id: Uuid) -> Option<Uuid> {
    sqlx::query_scalar(
        "SELECT org_id FROM conversation_members \
         WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conversation_id)
    .bind(user_id)
    .fetch_optional(&f.db.pool)
    .await
    .unwrap()
}

/// Waits until a statement is blocked on the conversation's counter row lock, so the change made
/// afterwards commits after the blocked transaction passed its membership checks.
async fn wait_blocked_on_counter(f: &Fixture) {
    let mut waited = 0;
    loop {
        let blocked: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock' \
               AND query LIKE '%FROM chat_channel_counters%FOR UPDATE'",
        )
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
        if blocked > 0 {
            return;
        }
        waited += 1;
        assert!(
            waited < 500,
            "the statement never blocked on the counter lock"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

/// Fails unless the error is the per-index resolution refusal.
fn assert_resolution_error(err: MessageError, field: &str) {
    match err {
        MessageError::Invalid(errors) => {
            assert_eq!(errors.len(), 1, "one field error, got {errors:?}");
            assert_eq!(errors[0].field, field);
            assert_eq!(errors[0].code, "invalid");
        }
        other => panic!("expected 400 on {field}, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn remove_by_just_removed_caller_returns_not_found_and_keeps_the_target() {
    let f = Fixture::new().await;
    let org_a = f.create_org("OrgA").await;
    let org_b = f.create_org("OrgB").await;
    let host = f.create_user(org_a, "member", "Host").await;
    // U2 admins org B, so its removal of U3 is legitimate until U2 itself is removed.
    let u2 = f.create_user(org_b, "admin", "U2").await;
    let u3 = f.create_user(org_b, "member", "U3").await;
    f.accept_external_contact(org_a, host, "host@a.test", org_b, u2, "u2@b.test")
        .await;
    f.accept_external_contact(org_a, host, "host2@a.test", org_b, u3, "u3@b.test")
        .await;
    let c_host = caller(org_a, host, OrgRole::Member);
    let channel = f
        .service
        .create_channel(
            &c_host,
            CreateChannelInput {
                name: "race remove".to_owned(),
                description: String::new(),
                member_ids: vec![u2.to_string(), u3.to_string()],
                is_external: true,
            },
        )
        .await
        .unwrap();

    // Hold the counter lock so U2's removal waits inside its transaction, past the membership
    // check it ran outside, then commit the creator's removal of U2 under it.
    let mut lock_tx = f.db.pool.begin().await.unwrap();
    sqlx::query("SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE")
        .bind(channel.id)
        .fetch_one(&mut *lock_tx)
        .await
        .unwrap();

    let svc = f.service.clone();
    let c_u2 = caller(org_b, u2, OrgRole::Admin);
    let cid = channel.id;
    let remove = tokio::spawn(async move { svc.remove_member(&c_u2, cid, u3).await });
    wait_blocked_on_counter(&f).await;
    // The creator's committed removal, simulated with raw SQL so the counter lock stays with us.
    sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
        .bind(channel.id)
        .bind(u2)
        .execute(&mut *lock_tx)
        .await
        .unwrap();
    lock_tx.commit().await.unwrap();

    assert!(
        matches!(remove.await.unwrap(), Err(MessageError::NotFound)),
        "U2's removal must end 404 once U2 itself is gone"
    );

    let (target_rows, system_rows, last_seq): (i64, i64, i64) = sqlx::query_as(
        "SELECT \
            (SELECT count(*) FROM conversation_members \
             WHERE conversation_id = $1 AND user_id = $2), \
            (SELECT count(*) FROM messages WHERE conversation_id = $1 AND kind = 'system'), \
            (SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1)",
    )
    .bind(channel.id)
    .bind(u3)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(target_rows, 1, "U3 must stay in the group");
    assert_eq!(system_rows, 0, "nothing may be written");
    assert_eq!(last_seq, 0, "the rolled-back removal consumes no seq");

    f.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn add_by_just_removed_caller_returns_not_found() {
    let f = Fixture::new().await;
    let g = external_group(&f).await;
    // U4 is an active member of U2's org, so the add is legitimate until U2 is removed.
    let u4 = f.create_user(g.org_b, "member", "U4").await;
    let c_u2 = caller(g.org_b, g.ext, OrgRole::Member);

    let mut lock_tx = f.db.pool.begin().await.unwrap();
    sqlx::query("SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE")
        .bind(g.channel)
        .fetch_one(&mut *lock_tx)
        .await
        .unwrap();

    let svc = f.service.clone();
    let cid = g.channel;
    let u4_str = u4.to_string();
    let add = tokio::spawn(async move { svc.add_members(&c_u2, cid, &[u4_str]).await });
    wait_blocked_on_counter(&f).await;
    sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
        .bind(g.channel)
        .bind(g.ext)
        .execute(&mut *lock_tx)
        .await
        .unwrap();
    lock_tx.commit().await.unwrap();

    assert!(
        matches!(add.await.unwrap(), Err(MessageError::NotFound)),
        "an add by a caller removed mid-flight must end 404"
    );

    let (added_rows, system_rows): (i64, i64) = sqlx::query_as(
        "SELECT \
            (SELECT count(*) FROM conversation_members \
             WHERE conversation_id = $1 AND user_id = $2), \
            (SELECT count(*) FROM messages WHERE conversation_id = $1 AND kind = 'system')",
    )
    .bind(g.channel)
    .bind(u4)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(added_rows, 0, "U4 must not be added");
    assert_eq!(system_rows, 0, "nothing may be written");

    f.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn dropped_contact_pair_is_refused_under_the_lock() {
    let f = Fixture::new().await;
    let g = external_group(&f).await;
    // The host's second accepted contact, in its own org.
    let org_c = f.create_org("OrgC").await;
    let u3 = f.create_user(org_c, "member", "U3").await;
    f.accept_external_contact(g.org_a, g.host, "host3@a.test", org_c, u3, "u3@c.test")
        .await;
    let c_host = caller(g.org_a, g.host, OrgRole::Member);

    let mut lock_tx = f.db.pool.begin().await.unwrap();
    sqlx::query("SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE")
        .bind(g.channel)
        .fetch_one(&mut *lock_tx)
        .await
        .unwrap();

    let svc = f.service.clone();
    let cid = g.channel;
    let u3_str = u3.to_string();
    let add = tokio::spawn(async move { svc.add_members(&c_host, cid, &[u3_str]).await });
    wait_blocked_on_counter(&f).await;
    // The contact pair is dropped in both directions while the add waits on the counter.
    sqlx::query(
        "DELETE FROM contact_connections \
         WHERE (org_id = $1 AND user_id = $2 AND contact_user_id = $3) \
            OR (org_id = $4 AND user_id = $3 AND contact_user_id = $2)",
    )
    .bind(g.org_a)
    .bind(g.host)
    .bind(u3)
    .bind(org_c)
    .execute(&mut *lock_tx)
    .await
    .unwrap();
    lock_tx.commit().await.unwrap();

    assert_resolution_error(add.await.unwrap().unwrap_err(), "/userIds/0");

    let (added_rows, system_rows): (i64, i64) = sqlx::query_as(
        "SELECT \
            (SELECT count(*) FROM conversation_members \
             WHERE conversation_id = $1 AND user_id = $2), \
            (SELECT count(*) FROM messages WHERE conversation_id = $1 AND kind = 'system')",
    )
    .bind(g.channel)
    .bind(u3)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(added_rows, 0, "U3 must not be added");
    assert_eq!(system_rows, 0, "nothing may be written");

    f.finish().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn lost_third_org_roster_row_is_refused_under_the_lock() {
    let f = Fixture::new().await;
    let org_a = f.create_org("OrgA").await;
    let org_b = f.create_org("OrgB").await;
    let org_c = f.create_org("OrgC").await;
    let host = f.create_user(org_a, "member", "Host").await;
    let u2 = f.create_user(org_b, "member", "U2").await;
    let u4 = f.create_user(org_c, "member", "U4").await;
    f.accept_external_contact(org_a, host, "host@a.test", org_b, u2, "u2@b.test")
        .await;
    f.accept_external_contact(org_a, host, "host4@a.test", org_c, u4, "u4@c.test")
        .await;
    // U3 is U2's accepted contact in org C, the org whose roster row makes the gate pass.
    let u3 = f.create_user(org_c, "member", "U3").await;
    f.accept_external_contact(org_b, u2, "u2@b.test", org_c, u3, "u3-2@c.test")
        .await;
    let c_host = caller(org_a, host, OrgRole::Member);
    let channel = f
        .service
        .create_channel(
            &c_host,
            CreateChannelInput {
                name: "gate race".to_owned(),
                description: String::new(),
                member_ids: vec![u2.to_string(), u4.to_string()],
                is_external: true,
            },
        )
        .await
        .unwrap();
    let c_u2 = caller(org_b, u2, OrgRole::Member);

    let mut lock_tx = f.db.pool.begin().await.unwrap();
    sqlx::query("SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE")
        .bind(channel.id)
        .fetch_one(&mut *lock_tx)
        .await
        .unwrap();

    let svc = f.service.clone();
    let cid = channel.id;
    let u3_str = u3.to_string();
    let add = tokio::spawn(async move { svc.add_members(&c_u2, cid, &[u3_str]).await });
    wait_blocked_on_counter(&f).await;
    // U4's row is org C's only roster row; deleting it closes the gate while the add waits.
    sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
        .bind(channel.id)
        .bind(u4)
        .execute(&mut *lock_tx)
        .await
        .unwrap();
    lock_tx.commit().await.unwrap();

    assert_resolution_error(add.await.unwrap().unwrap_err(), "/userIds/0");

    let added_rows = roster_org(&f, channel.id, u3).await;
    assert_eq!(added_rows, None, "U3 must not be added");

    f.finish().await;
}

#[tokio::test]
async fn dropped_contact_pair_is_refused_on_create() {
    let f = Fixture::new().await;
    let g = external_group(&f).await;
    let org_c = f.create_org("OrgC").await;
    let u3 = f.create_user(org_c, "member", "U3").await;
    f.accept_external_contact(g.org_a, g.host, "host3@a.test", org_c, u3, "u3@c.test")
        .await;
    let c_host = caller(g.org_a, g.host, OrgRole::Member);
    let conversation_id = Uuid::now_v7();

    // Resolution runs outside the transaction (decision 29), so the pair is still accepted here.
    let prepared = f
        .service
        .prepare_channel_with_id(
            &c_host,
            conversation_id,
            CreateChannelInput {
                name: "pair dropped".to_owned(),
                description: String::new(),
                member_ids: vec![u3.to_string()],
                is_external: true,
            },
        )
        .await
        .unwrap();
    sqlx::query(
        "DELETE FROM contact_connections \
         WHERE (org_id = $1 AND user_id = $2 AND contact_user_id = $3) \
            OR (org_id = $4 AND user_id = $3 AND contact_user_id = $2)",
    )
    .bind(g.org_a)
    .bind(g.host)
    .bind(u3)
    .bind(org_c)
    .execute(&f.db.pool)
    .await
    .unwrap();

    let mut tx = f.db.pool.begin().await.unwrap();
    let outcome = f
        .service
        .create_channel_with_id_in_tx(&mut tx, &c_host, conversation_id, prepared)
        .await;
    drop(tx);
    assert_resolution_error(outcome.unwrap_err(), "/memberIds/0");

    let conv_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(conv_rows, 0, "the refused create must write nothing");

    f.finish().await;
}

#[tokio::test]
async fn foreign_session_owner_is_refused_and_same_org_admin_removes() {
    let f = Fixture::new().await;
    let org_a = f.create_org("OrgA").await;
    let org_c = f.create_org("OrgC").await;
    let host = f.create_user(org_a, "member", "Host").await;
    // U CO owns org C but acts from an org A session, where it is a plain member.
    let co = f.create_user(org_c, "owner", "CO").await;
    f.add_org_member(org_a, co, "member").await;
    let cm = f.create_user(org_c, "member", "CM").await;
    let ca = f.create_user(org_c, "admin", "CA").await;
    f.accept_external_contact(org_a, host, "host@a.test", org_c, cm, "cm@c.test")
        .await;
    f.accept_external_contact(org_a, host, "host2@a.test", org_c, ca, "ca@c.test")
        .await;
    let c_host = caller(org_a, host, OrgRole::Member);
    let channel = f
        .service
        .create_channel(
            &c_host,
            CreateChannelInput {
                name: "session org rule".to_owned(),
                description: String::new(),
                member_ids: vec![co.to_string(), cm.to_string(), ca.to_string()],
                is_external: true,
            },
        )
        .await
        .unwrap();

    // CO's owner role is in org C, but the session is org A: 403 (route 25 step 7).
    let foreign = f
        .service
        .remove_member(&caller(org_a, co, OrgRole::Member), channel.id, cm)
        .await;
    assert!(
        matches!(foreign, Err(MessageError::PermissionDenied)),
        "a role held in another org must never count"
    );
    assert_eq!(roster_org(&f, channel.id, cm).await, Some(org_c));

    // An org C admin acting from an org C session removes the org C member: 204.
    f.service
        .remove_member(&caller(org_c, ca, OrgRole::Admin), channel.id, cm)
        .await
        .unwrap();
    assert_eq!(roster_org(&f, channel.id, cm).await, None);

    // The creator still removes whoever it wants.
    f.service
        .remove_member(&c_host, channel.id, ca)
        .await
        .unwrap();
    assert_eq!(roster_org(&f, channel.id, ca).await, None);

    f.finish().await;
}

/// A state of many small pairs: compact JSON stays under the stored-payload limit while the
/// database's `octet_length(payload::text)` measure passes it, because jsonb text puts a space
/// after every ',' and ':'.
const BIG_PAIRS: usize = 6_200;

fn big_state() -> serde_json::Value {
    serde_json::Value::Array(
        (0..BIG_PAIRS)
            .map(|_| serde_json::json!(["k", "v"]))
            .collect(),
    )
}

fn action_view(card_type: &str, title: &str) -> CardView {
    CardView {
        card_type: card_type.to_owned(),
        title: title.to_owned(),
        text: None,
        status: None,
        fields: Vec::new(),
        actions: vec![CardAction {
            id: "go".to_owned(),
            label: "Go".to_owned(),
            style: CardActionStyle::Default,
            value: None,
            is_disabled: false,
            allowed_user_ids: None,
            selected_user_ids: Vec::new(),
        }],
    }
}

/// Creates with the oversized state.
struct BigCreate;
impl CardHandler for BigCreate {
    fn card_type(&self) -> &'static str {
        "test.big_create"
    }
    fn is_client_creatable(&self) -> bool {
        true
    }
    fn create(
        &self,
        _ctx: &CardCreateContext,
        input: &serde_json::Value,
    ) -> Result<CardCreated, CardError> {
        Ok(CardCreated {
            normalized_input: input.clone(),
            state: big_state(),
            view: action_view(Self::CARD_TYPE, "Big create"),
        })
    }
    fn act<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _ctx: &'a CardActionContext,
        _state: &'a serde_json::Value,
        _action: &'a CardActionInput,
    ) -> BoxFuture<'a, Result<CardOutcome, CardError>> {
        Box::pin(async move { Ok(CardOutcome::Unchanged) })
    }
}

impl BigCreate {
    const CARD_TYPE: &'static str = "test.big_create";
}

/// Creates small, then acts into the oversized state.
struct BigAct;
impl CardHandler for BigAct {
    fn card_type(&self) -> &'static str {
        "test.big_act"
    }
    fn is_client_creatable(&self) -> bool {
        true
    }
    fn create(
        &self,
        _ctx: &CardCreateContext,
        input: &serde_json::Value,
    ) -> Result<CardCreated, CardError> {
        Ok(CardCreated {
            normalized_input: input.clone(),
            state: serde_json::json!({}),
            view: action_view("test.big_act", "Big act"),
        })
    }
    fn act<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _ctx: &'a CardActionContext,
        _state: &'a serde_json::Value,
        _action: &'a CardActionInput,
    ) -> BoxFuture<'a, Result<CardOutcome, CardError>> {
        Box::pin(async move {
            Ok(CardOutcome::Changed(CardRender {
                state: big_state(),
                view: action_view("test.big_act", "Big act"),
            }))
        })
    }
}

#[tokio::test]
async fn payload_over_the_database_measure_is_refused_and_writes_nothing() {
    let f = Fixture::new().await;
    let mut registry = CardRegistry::new();
    registry.register(Arc::new(BigCreate)).unwrap();
    registry.register(Arc::new(BigAct)).unwrap();
    let service = f.service.clone().with_card_registry(Arc::new(registry));
    let g = external_group(&f).await;
    let c_host = caller(g.org_a, g.host, OrgRole::Member);

    // Route 26: the oversized create is an Internal and leaves no message and no seq.
    let refused = service
        .post_card(
            &c_host,
            g.channel,
            "test.big_create",
            serde_json::json!({}),
            Some("big-create-1".to_owned()),
        )
        .await;
    assert!(
        matches!(refused, Err(MessageError::Internal(_))),
        "a payload over the database measure must be Internal, got {refused:?}"
    );
    let (msg_rows, last_seq): (i64, i64) = sqlx::query_as(
        "SELECT \
            (SELECT count(*) FROM messages WHERE conversation_id = $1), \
            (SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1)",
    )
    .bind(g.channel)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(msg_rows, 0, "the refused create must write no message");
    assert_eq!(last_seq, 0, "the refused create must consume no seq");

    // Route 27: the oversized render is an Internal and leaves rev and payload untouched.
    let small = service
        .post_card(
            &c_host,
            g.channel,
            "test.big_act",
            serde_json::json!({}),
            Some("big-act-1".to_owned()),
        )
        .await
        .unwrap();
    let before: (i64, serde_json::Value) =
        sqlx::query_as("SELECT rev, payload FROM messages WHERE id = $1")
            .bind(small.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    let refused_action = service
        .card_action(&c_host, g.channel, small.id, "go".to_owned(), None)
        .await;
    assert!(matches!(refused_action, Err(MessageError::Internal(_))));
    let after: (i64, serde_json::Value) =
        sqlx::query_as("SELECT rev, payload FROM messages WHERE id = $1")
            .bind(small.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(before, after, "the refused action must write nothing");

    f.finish().await;
}

#[tokio::test]
async fn poll_vote_indexes_match_the_queries_and_the_foreign_key() {
    let f = Fixture::new().await;
    let columns = |name: &'static str| {
        let pool = f.db.pool.clone();
        async move {
            let (cols,): (Vec<String>,) = sqlx::query_as(
                "SELECT array_agg(a.attname ORDER BY k.ord) \
                 FROM pg_index i \
                 JOIN pg_class c ON c.oid = i.indexrelid \
                 JOIN LATERAL unnest(string_to_array(i.indkey::text, ' ')::smallint[]) \
                   WITH ORDINALITY AS k(attnum, ord) ON true \
                 JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum \
                 WHERE c.relname = $1",
            )
            .bind(name)
            .fetch_one(&pool)
            .await
            .unwrap();
            cols
        }
    };

    // The voter query filters by message and option and orders by voter_id.
    assert_eq!(
        columns("idx_chat_poll_votes_message_id_option_id_voter_id").await,
        vec![
            "message_id".to_owned(),
            "option_id".to_owned(),
            "voter_id".to_owned()
        ]
    );
    // The FK to org_members is covered from the parent side.
    assert_eq!(
        columns("idx_chat_poll_votes_voter_org_id_voter_id").await,
        vec!["voter_org_id".to_owned(), "voter_id".to_owned()]
    );
    let replaced: Option<String> = sqlx::query_scalar(
        "SELECT indexname FROM pg_indexes \
         WHERE indexname = 'idx_chat_poll_votes_message_id_option_id'",
    )
    .fetch_optional(&f.db.pool)
    .await
    .unwrap();
    assert!(
        replaced.is_none(),
        "the two-column index must be replaced by the three-column one"
    );

    f.finish().await;
}

#[tokio::test]
async fn contact_pair_resolves_to_the_contacts_org() {
    let f = Fixture::new().await;
    let org_a = f.create_org("OrgA").await;
    let org_b = f.create_org("OrgB").await;
    let host = f.create_user(org_a, "member", "Host").await;
    let x = f.create_user(org_b, "member", "X").await;
    f.accept_external_contact(org_a, host, "host@a.test", org_b, x, "x@b.test")
        .await;
    let c_host = caller(org_a, host, OrgRole::Member);

    // Route 2: the contact joins in its own org.
    let channel = f
        .service
        .create_channel(
            &c_host,
            CreateChannelInput {
                name: "contact org create".to_owned(),
                description: String::new(),
                member_ids: vec![x.to_string()],
                is_external: true,
            },
        )
        .await
        .unwrap();
    assert_eq!(roster_org(&f, channel.id, x).await, Some(org_b));

    // Route 7: the same pick when the caller adds from the host org.
    let channel2 = f
        .service
        .create_channel(
            &c_host,
            CreateChannelInput {
                name: "contact org add".to_owned(),
                description: String::new(),
                member_ids: Vec::new(),
                is_external: true,
            },
        )
        .await
        .unwrap();
    f.service
        .add_members(&c_host, channel2.id, &[x.to_string()])
        .await
        .unwrap();
    assert_eq!(roster_org(&f, channel2.id, x).await, Some(org_b));

    f.finish().await;
}

#[tokio::test]
async fn third_org_gate_admits_only_an_org_with_a_roster_row() {
    let f = Fixture::new().await;
    let org_a = f.create_org("OrgA").await;
    let org_b = f.create_org("OrgB").await;
    let org_d = f.create_org("OrgD").await;
    let host = f.create_user(org_a, "member", "Host").await;
    let u2 = f.create_user(org_b, "member", "U2").await;
    let u5 = f.create_user(org_d, "member", "U5").await;
    let x2 = f.create_user(org_d, "member", "X2").await;
    f.accept_external_contact(org_a, host, "host@a.test", org_b, u2, "u2@b.test")
        .await;
    f.accept_external_contact(org_a, host, "host5@a.test", org_d, u5, "u5@d.test")
        .await;
    f.accept_external_contact(org_b, u2, "u2-d@b.test", org_d, x2, "x2@d.test")
        .await;
    let c_host = caller(org_a, host, OrgRole::Member);
    let c_u2 = caller(org_b, u2, OrgRole::Member);

    // Without a roster row in org D, the caller's contact may not join: 400 on /userIds/0.
    let closed = f
        .service
        .create_channel(
            &c_host,
            CreateChannelInput {
                name: "gate closed".to_owned(),
                description: String::new(),
                member_ids: vec![u2.to_string()],
                is_external: true,
            },
        )
        .await
        .unwrap();
    let refused = f
        .service
        .add_members(&c_u2, closed.id, &[x2.to_string()])
        .await;
    assert_resolution_error(refused.unwrap_err(), "/userIds/0");
    assert_eq!(roster_org(&f, closed.id, x2).await, None);

    // With a roster row in org D (U5), the same contact joins through org D.
    let open = f
        .service
        .create_channel(
            &c_host,
            CreateChannelInput {
                name: "gate open".to_owned(),
                description: String::new(),
                member_ids: vec![u2.to_string(), u5.to_string()],
                is_external: true,
            },
        )
        .await
        .unwrap();
    f.service
        .add_members(&c_u2, open.id, &[x2.to_string()])
        .await
        .unwrap();
    assert_eq!(roster_org(&f, open.id, x2).await, Some(org_d));

    f.finish().await;
}

#[tokio::test]
async fn ext_dm_keeps_has_external_guests_false_even_with_a_guest_member() {
    let f = Fixture::new().await;
    let org_a = f.create_org("OrgA").await;
    let org_b = f.create_org("OrgB").await;
    let ua = f.create_user(org_a, "member", "Alice").await;
    let ub = f.create_user(org_b, "member", "Bob").await;
    f.accept_external_contact(org_a, ua, "a@a.test", org_b, ub, "b@b.test")
        .await;
    let ca = caller(org_a, ua, OrgRole::Member);

    let dm = match f
        .service
        .create_or_get_ext_dm(&ca, Some(&ub.to_string()))
        .await
        .unwrap()
    {
        ConversationOutcome::Created(c) | ConversationOutcome::Existing(c) => c,
    };
    assert!(!dm.has_external_guests, "a fresh ext_dm is not guested");
    assert!(dm.is_external);

    // Bob becomes a guest in his org: the ext_dm still reports false.
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(org_b)
        .bind(ub)
        .execute(&f.db.pool)
        .await
        .unwrap();
    let viewed = f.service.get_conversation(&ca, dm.id).await.unwrap();
    assert!(
        !viewed.has_external_guests,
        "an ext_dm keeps hasExternalGuests false (docs/chat.md)"
    );
    assert!(viewed.is_external);

    // A guest in an internal channel keeps reporting true.
    let guest = f.create_user(org_a, "guest", "Taylor").await;
    let channel = f
        .service
        .create_channel(
            &caller(org_a, ua, OrgRole::Member),
            CreateChannelInput {
                name: "guested channel".to_owned(),
                description: String::new(),
                member_ids: vec![guest.to_string()],
                is_external: false,
            },
        )
        .await
        .unwrap();
    let channel_view = f.service.get_conversation(&ca, channel.id).await.unwrap();
    assert!(channel_view.has_external_guests);

    f.finish().await;
}
