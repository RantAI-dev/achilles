#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL acceptance tests for the outbox router and scheduled jobs in `achilles-db`
//! (`--features pg-tests`, W3-0a). Written by the lead before the build; do not edit to make a test
//! pass.

#[path = "postgres/idempotency.rs"]
mod idempotency;
#[path = "postgres/jobs.rs"]
mod jobs;
#[path = "postgres/outbox_batch.rs"]
mod outbox_batch;
#[path = "postgres/outbox_claim_plan.rs"]
mod outbox_claim_plan;
#[path = "postgres/outbox_panic.rs"]
mod outbox_panic;
#[path = "postgres/outbox_retry_isolation.rs"]
mod outbox_retry_isolation;
#[path = "postgres/outbox_set_aside.rs"]
mod outbox_set_aside;
#[path = "postgres/outbox_two_dispatchers.rs"]
mod outbox_two_dispatchers;
#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_db::BoxFuture;
use achilles_db::outbox::{
    ClaimedOutboxRow, Delivery, DeliveryMode, Fanout, NewOutboxEvent, OutboxAggregateHandler,
    OutboxError, OutboxRouter, RealtimeEvent, insert_outbox_event, process_one_outbox_row,
    run_dispatcher,
};
use pg::TestDb;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

#[derive(Default, Clone)]
pub struct RecordingFanout {
    events: Arc<Mutex<Vec<(Uuid, Uuid, RealtimeEvent)>>>,
}

impl RecordingFanout {
    pub fn take(&self) -> Vec<(Uuid, Uuid, RealtimeEvent)> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl Fanout for RecordingFanout {
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: RealtimeEvent) {
        self.events.lock().unwrap().push((org_id, user_id, event));
    }
}

/// Sends every `widget` row to the two users named in its payload, with the handler's own data.
struct WidgetHandler;

impl OutboxAggregateHandler for WidgetHandler {
    fn aggregate_type(&self) -> &'static str {
        "widget"
    }

    fn deliveries<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move {
            if row.payload["fail"] == json!(true) {
                return Err(OutboxError::Handler("widget refused".to_owned()));
            }
            let org_id = row.org_id.unwrap();
            let users: Vec<Uuid> = serde_json::from_value(row.payload["users"].clone()).unwrap();
            Ok(users
                .into_iter()
                .map(|user_id| Delivery {
                    org_id,
                    user_id,
                    data: json!({ "for": user_id.to_string() }),
                })
                .collect())
        })
    }
}

fn event(
    mode: DeliveryMode,
    aggregate_type: &str,
    org_id: Uuid,
    target: Option<(Uuid, Uuid)>,
    payload: Value,
) -> NewOutboxEvent {
    NewOutboxEvent {
        id: Uuid::now_v7(),
        org_id: Some(org_id),
        event_type: "widget.changed".to_owned(),
        aggregate_type: aggregate_type.to_owned(),
        aggregate_id: Uuid::now_v7(),
        delivery_mode: mode,
        target,
        payload,
    }
}

async fn insert(pool: &PgPool, ev: &NewOutboxEvent) {
    let mut conn = pool.acquire().await.unwrap();
    insert_outbox_event(&mut conn, ev).await.unwrap();
}

/// `(status, attempts, delivery_mode, available_at > now())` of one outbox row.
async fn row_state(pool: &PgPool, id: Uuid) -> (String, i32, String, bool) {
    sqlx::query_as(
        "SELECT status, attempts, delivery_mode, available_at > now() FROM outbox_events WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The backoff the dispatcher gave a row. It writes both times from one `clock_timestamp()`, so
/// the machine's speed does not change this.
async fn retry_backoff_secs(pool: &PgPool, id: Uuid) -> f64 {
    sqlx::query_scalar(
        "SELECT extract(epoch FROM available_at - updated_at)::float8 \
         FROM outbox_events WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

fn widget_router() -> OutboxRouter {
    OutboxRouter::new()
        .register(Arc::new(WidgetHandler))
        .unwrap()
}

#[tokio::test]
async fn an_aggregate_row_goes_to_the_recipients_its_handler_returns() {
    let db = TestDb::new().await;
    let (org, u1, u2) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
    let ev = event(
        DeliveryMode::Aggregate,
        "widget",
        org,
        None,
        json!({ "users": [u1, u2] }),
    );
    insert(&db.pool, &ev).await;
    let fanout = RecordingFanout::default();

    assert!(
        process_one_outbox_row(&db.pool, &widget_router(), &fanout)
            .await
            .unwrap()
            .progressed()
    );

    let sent = fanout.take();
    assert_eq!(sent.len(), 2);
    for (i, user) in [u1, u2].into_iter().enumerate() {
        let (o, u, e) = &sent[i];
        assert_eq!((*o, *u), (org, user));
        assert_eq!(e.id, ev.id);
        assert_eq!(e.event_type, "widget.changed");
        assert_eq!(e.tenant_id, org);
        assert_eq!(e.data, json!({ "for": user.to_string() }));
    }
    assert_eq!(row_state(&db.pool, ev.id).await.0, "published");
    assert_eq!(row_state(&db.pool, ev.id).await.2, "aggregate");
    db.finish().await;
}

#[tokio::test]
async fn a_targeted_row_goes_to_its_target_only_without_any_handler() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let payload = json!({ "hello": "there" });
    let ev = event(
        DeliveryMode::Targeted,
        "nobody_registered",
        org,
        Some((org, user)),
        payload.clone(),
    );
    insert(&db.pool, &ev).await;
    let fanout = RecordingFanout::default();

    assert!(
        process_one_outbox_row(&db.pool, &OutboxRouter::new(), &fanout)
            .await
            .unwrap()
            .progressed()
    );

    let sent = fanout.take();
    assert_eq!(sent.len(), 1);
    assert_eq!((sent[0].0, sent[0].1), (org, user));
    assert_eq!(sent[0].2.data, payload);
    assert_eq!(
        row_state(&db.pool, ev.id).await,
        ("published".to_owned(), 0, "targeted".to_owned(), false)
    );
    db.finish().await;
}

#[tokio::test]
async fn a_consumer_only_row_is_published_without_fanout_and_still_wakes_the_consumer() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    let ev = event(
        DeliveryMode::ConsumerOnly,
        "nobody_registered",
        org,
        None,
        json!({}),
    );
    insert(&db.pool, &ev).await;
    let fanout = RecordingFanout::default();
    let (wake, claimed) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let (stop, shutdown) = watch::channel(false);
    let handle = tokio::spawn(run_dispatcher(
        db.pool.clone(),
        Arc::new(OutboxRouter::new()),
        Arc::clone(&wake),
        Arc::clone(&claimed),
        Arc::new(fanout.clone()),
        shutdown,
    ));
    wake.notify_one();

    tokio::time::timeout(Duration::from_secs(5), claimed.notified())
        .await
        .expect("the dispatcher wakes the consumer for a consumer_only row");
    stop.send(true).unwrap();
    handle.await.unwrap();

    assert!(fanout.take().is_empty());
    assert_eq!(row_state(&db.pool, ev.id).await.0, "published");
    db.finish().await;
}

#[tokio::test]
async fn an_aggregate_row_without_a_handler_fails_closed_at_once() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    // A target does not open a way around the handler: aggregate rows always need one.
    let ev = event(
        DeliveryMode::Aggregate,
        "unknown_thing",
        org,
        Some((org, user)),
        json!({}),
    );
    insert(&db.pool, &ev).await;
    let fanout = RecordingFanout::default();

    assert!(
        process_one_outbox_row(&db.pool, &widget_router(), &fanout)
            .await
            .unwrap()
            .progressed()
    );
    assert!(fanout.take().is_empty());
    assert_eq!(row_state(&db.pool, ev.id).await.0, "failed");
    assert_eq!(row_state(&db.pool, ev.id).await.1, 1);
    // Not retried: nothing is left to claim.
    assert_eq!(
        process_one_outbox_row(&db.pool, &widget_router(), &fanout)
            .await
            .unwrap()
            .claimed,
        0
    );
    db.finish().await;
}

#[tokio::test]
async fn a_handler_error_schedules_a_retry_and_sends_nothing() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    let ev = event(
        DeliveryMode::Aggregate,
        "widget",
        org,
        None,
        json!({ "fail": true, "users": [] }),
    );
    insert(&db.pool, &ev).await;
    let fanout = RecordingFanout::default();

    assert!(
        process_one_outbox_row(&db.pool, &widget_router(), &fanout)
            .await
            .unwrap()
            .progressed()
    );
    assert!(fanout.take().is_empty());
    let (status, attempts, mode, _) = row_state(&db.pool, ev.id).await;
    assert_eq!(
        (status.as_str(), attempts, mode.as_str()),
        ("pending", 1, "aggregate")
    );
    assert_eq!(retry_backoff_secs(&db.pool, ev.id).await, 1.0);
    db.finish().await;
}

#[tokio::test]
async fn a_targeted_row_without_a_target_is_refused_by_the_writer_and_the_database() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    let ev = event(DeliveryMode::Targeted, "widget", org, None, json!({}));
    let mut conn = db.pool.acquire().await.unwrap();
    let err = insert_outbox_event(&mut conn, &ev).await.unwrap_err();
    assert!(matches!(err, OutboxError::InvalidEvent(_)), "{err:?}");

    let raw = sqlx::query(
        "INSERT INTO outbox_events (id, org_id, event_type, aggregate_type, aggregate_id, payload, delivery_mode) \
         VALUES ($1, $2, 'widget.changed', 'widget', $3, '{}', 'targeted')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(Uuid::now_v7())
    .execute(&mut *conn)
    .await
    .unwrap_err();
    let code = raw.as_database_error().and_then(|e| e.code()).unwrap();
    assert_eq!(code, "23514", "{raw}");
    drop(conn);
    db.finish().await;
}

#[tokio::test]
async fn rows_written_without_a_mode_default_to_aggregate() {
    let db = TestDb::new().await;
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO outbox_events (id, org_id, event_type, aggregate_type, aggregate_id, payload) \
         VALUES ($1, $2, 'widget.changed', 'widget', $3, '{}')",
    )
    .bind(id)
    .bind(Uuid::now_v7())
    .bind(Uuid::now_v7())
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(row_state(&db.pool, id).await.2, "aggregate");
    db.finish().await;
}

#[test]
fn a_second_handler_for_one_aggregate_type_is_refused() {
    let err = widget_router()
        .register(Arc::new(WidgetHandler))
        .unwrap_err();
    assert!(err.to_string().contains("widget"), "{err}");
}
