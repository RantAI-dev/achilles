//! PostgreSQL integration tests for external groups, the card registry, and card actions (W2-1 PR3b,
//! behaviours P1-P6).
//!
//! A line that starts with `// PR3b-PENDING:` needs product code that does not exist yet. It stays a
//! comment so this file compiles today; remove the prefix when the API lands. A test whose whole body
//! is pending keeps only its fixture and `f.finish()`.

use super::{Fixture, caller};
use achilles_auth::OrgRole;
use achilles_message::{CreateChannelInput, MessageError, SendMessageInput};
use uuid::Uuid;

use achilles_auth::BoxFuture;
use achilles_message::{
    CardAction, CardActionContext, CardActionInput, CardActionStyle, CardCreateContext,
    CardCreated, CardError, CardHandler, CardOutcome, CardRegistry, CardRegistryError, CardRender,
    CardView,
};
use std::sync::Arc;

/// Counts `inc` actions. With `wide_title`, its view title is 201 characters, one over the limit.
struct Counter {
    card_type: &'static str,
    wide_title: bool,
}
fn counter_view(title: String, _count: i64) -> CardView {
    CardView {
        card_type: "test.counter".to_owned(),
        title,
        text: None,
        status: None,
        fields: vec![],
        actions: vec![CardAction {
            id: "inc".to_owned(),
            label: "Add one".to_owned(),
            style: CardActionStyle::Primary,
            value: None,
            is_disabled: false,
            allowed_user_ids: None,
            selected_user_ids: vec![],
        }],
    }
}
impl CardHandler for Counter {
    fn card_type(&self) -> &'static str {
        self.card_type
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
            state: serde_json::json!({ "count": 0 }),
            view: counter_view("Counter".to_owned(), 0),
        })
    }
    fn act<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _ctx: &'a CardActionContext,
        _state: &'a serde_json::Value,
        action: &'a CardActionInput,
    ) -> BoxFuture<'a, Result<CardOutcome, CardError>> {
        let title = if self.wide_title {
            "t".repeat(201)
        } else {
            "Counter".to_owned()
        };
        Box::pin(async move {
            if action.action_id != "inc" {
                return Err(CardError::Conflict("unknown action"));
            }
            Ok(CardOutcome::Changed(CardRender {
                state: serde_json::json!({ "count": 1 }),
                view: counter_view(title, 1),
            }))
        })
    }
}

/// Writes one row in its own table, then refuses. The row must roll back with the refusal.
struct Writer;
impl CardHandler for Writer {
    fn card_type(&self) -> &'static str {
        "test.writer"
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
            view: counter_view("Writer".to_owned(), 0),
        })
    }
    fn act<'a>(
        &'a self,
        conn: &'a mut sqlx::PgConnection,
        _ctx: &'a CardActionContext,
        _state: &'a serde_json::Value,
        _action: &'a CardActionInput,
    ) -> BoxFuture<'a, Result<CardOutcome, CardError>> {
        Box::pin(async move {
            sqlx::query("INSERT INTO test_card_rows (id) VALUES ($1)")
                .bind(Uuid::now_v7())
                .execute(&mut *conn)
                .await
                .map_err(|e| CardError::Internal(e.to_string()))?;
            Err(CardError::Forbidden)
        })
    }
}

/// Ids of one external group: the host org and its member, and the contact's org and user.
struct ExternalGroup {
    org_a: Uuid,
    org_b: Uuid,
    host: Uuid,
    ext: Uuid,
    channel: Uuid,
}

/// Creates a host member in org A, an accepted contact in org B, and an external group with the contact.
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

#[tokio::test]
async fn p1_remove_racing_send_by_removed_user_never_posts_after_removal() {
    let f = Fixture::new().await;
    let g = external_group(&f).await;
    let c_ext = caller(g.org_b, g.ext, OrgRole::Member);
    let cid = g.channel;

    let svc = f.service.clone();
    let sender = tokio::spawn(async move {
        svc.send_message(
            &c_ext,
            cid,
            SendMessageInput {
                body: "racing".to_owned(),
                idempotency_key: Some("racing-1".to_owned()),
                ..Default::default()
            },
        )
        .await
    });
    let c_host = caller(g.org_a, g.host, OrgRole::Member);
    let remover = f.service.clone();
    let removal = tokio::spawn(async move { remover.remove_member(&c_host, cid, g.ext).await });
    removal.await.unwrap().unwrap();
    match sender.await.unwrap() {
        Ok(_) | Err(MessageError::NotFound) => {}
        Err(other) => panic!("the racing send returned {other:?}"),
    }

    let racing: Option<i64> = sqlx::query_scalar(
        "SELECT seq FROM messages WHERE conversation_id = $1 AND body = 'racing'",
    )
    .bind(cid)
    .fetch_optional(&f.db.pool)
    .await
    .unwrap();
    let removal_seq: i64 = sqlx::query_scalar(
        "SELECT seq FROM messages WHERE conversation_id = $1 AND kind = 'system' ORDER BY seq DESC LIMIT 1",
    )
    .bind(cid)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    if let Some(seq) = racing {
        assert!(
            seq < removal_seq,
            "the send landed after the removal's system message"
        );
    }
    f.finish().await;
}

#[tokio::test]
async fn p2_two_concurrent_removes_of_one_target_leave_one_system_row() {
    let f = Fixture::new().await;
    let g = external_group(&f).await;
    let c_host = caller(g.org_a, g.host, OrgRole::Member);
    let (first, second) = tokio::join!(
        f.service.remove_member(&c_host, g.channel, g.ext),
        f.service.remove_member(&c_host, g.channel, g.ext),
    );
    let outcomes = [first, second];
    assert_eq!(outcomes.iter().filter(|r| r.is_ok()).count(), 1);
    assert!(
        outcomes
            .iter()
            .any(|r| matches!(r, Err(MessageError::NotFound)))
    );
    let removed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM messages WHERE conversation_id = $1 AND kind = 'system'",
    )
    .bind(g.channel)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(removed, 1);
    f.finish().await;
}

#[tokio::test]
async fn p3_two_concurrent_votes_by_different_users_both_land() {
    let f = Fixture::new().await;
    let g = external_group(&f).await;
    let c_host = caller(g.org_a, g.host, OrgRole::Member);
    let c_ext = caller(g.org_b, g.ext, OrgRole::Member);
    let card = f
        .service
        .post_card(
            &c_host,
            g.channel,
            "chat.poll",
            serde_json::json!({ "question": "Q", "options": ["A", "B"] }),
            Some("poll-p3".to_owned()),
        )
        .await
        .unwrap();
    let start = card.rev;
    let (one, two) = tokio::join!(
        f.service.card_action(
            &c_host,
            g.channel,
            card.id,
            "vote".to_owned(),
            Some(serde_json::json!({ "optionId": "o0" }))
        ),
        f.service.card_action(
            &c_ext,
            g.channel,
            card.id,
            "vote".to_owned(),
            Some(serde_json::json!({ "optionId": "o1" }))
        ),
    );
    let (one, two) = (one.unwrap(), two.unwrap());
    assert_eq!(one.rev.max(two.rev), start + 2);
    f.finish().await;
}

#[tokio::test]
async fn p4_test_handler_registers_creates_and_acts_without_changing_message() {
    let f = Fixture::new().await;
    let mut registry = CardRegistry::new();
    registry
        .register(Arc::new(Counter {
            card_type: "test.counter",
            wide_title: false,
        }))
        .unwrap();
    assert!(matches!(
        registry.register(Arc::new(Counter {
            card_type: "test.counter",
            wide_title: false
        })),
        Err(CardRegistryError::Duplicate(_))
    ));
    assert!(matches!(
        registry.register(Arc::new(Counter {
            card_type: "Bad Name",
            wide_title: false
        })),
        Err(CardRegistryError::InvalidName(_))
    ));
    let service = f.service.clone().with_card_registry(Arc::new(registry));
    let g = external_group(&f).await;
    let c_host = caller(g.org_a, g.host, OrgRole::Member);
    let msg = service
        .post_card(
            &c_host,
            g.channel,
            "test.counter",
            serde_json::json!({}),
            Some("counter-1".to_owned()),
        )
        .await
        .unwrap();
    let acted = service
        .card_action(&c_host, g.channel, msg.id, "inc".to_owned(), None)
        .await
        .unwrap();
    assert_eq!(acted.rev, msg.rev + 1);
    f.finish().await;
}

#[tokio::test]
async fn p5_bad_view_and_rolled_back_handler_write_nothing() {
    let f = Fixture::new().await;
    sqlx::query("CREATE TABLE test_card_rows (id uuid PRIMARY KEY)")
        .execute(&f.db.pool)
        .await
        .unwrap();
    let mut registry = CardRegistry::new();
    registry.register(Arc::new(Writer)).unwrap();
    registry
        .register(Arc::new(Counter {
            card_type: "test.wide",
            wide_title: true,
        }))
        .unwrap();
    let service = f.service.clone().with_card_registry(Arc::new(registry));
    let g = external_group(&f).await;
    let c_host = caller(g.org_a, g.host, OrgRole::Member);
    let writer = service
        .post_card(
            &c_host,
            g.channel,
            "test.writer",
            serde_json::json!({}),
            Some("writer-1".to_owned()),
        )
        .await
        .unwrap();
    let refused = service
        .card_action(&c_host, g.channel, writer.id, "inc".to_owned(), None)
        .await;
    assert!(matches!(refused, Err(MessageError::PermissionDenied)));
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM test_card_rows")
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(
        rows, 0,
        "the handler's own write must roll back with the refusal"
    );
    let wide = service
        .post_card(
            &c_host,
            g.channel,
            "test.wide",
            serde_json::json!({}),
            Some("wide-1".to_owned()),
        )
        .await
        .unwrap();
    let before: (i64, serde_json::Value) =
        sqlx::query_as("SELECT rev, payload FROM messages WHERE id = $1")
            .bind(wide.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    let too_wide = service
        .card_action(&c_host, g.channel, wide.id, "inc".to_owned(), None)
        .await;
    assert!(matches!(too_wide, Err(MessageError::Internal(_))));
    let after: (i64, serde_json::Value) =
        sqlx::query_as("SELECT rev, payload FROM messages WHERE id = $1")
            .bind(wide.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(
        before, after,
        "an oversized view leaves rev and payload unchanged"
    );
    f.finish().await;
}

#[tokio::test]
async fn p6_mention_of_external_member_writes_a_row_for_their_org() {
    let f = Fixture::new().await;
    let g = external_group(&f).await;
    let c_host = caller(g.org_a, g.host, OrgRole::Member);
    let msg = f
        .service
        .send_message(
            &c_host,
            g.channel,
            SendMessageInput {
                body: "hi @Ext".to_owned(),
                attachment_ids: Vec::new(),
                idempotency_key: Some("ext-mention".to_owned()),
                thread_root_id: None,
                mention_user_ids: vec![g.ext.to_string()],
                has_mention_all: false,
                mention_groups: Vec::new(),
            },
        )
        .await
        .unwrap();
    assert_eq!(msg.seq, 1);
    let targets: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT event_type, target_org_id FROM outbox_events \
         WHERE aggregate_id = $1 AND event_type = 'message.mentioned'",
    )
    .bind(g.channel)
    .fetch_all(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(targets, vec![("message.mentioned".to_owned(), g.org_b)]);
    f.finish().await;
}
