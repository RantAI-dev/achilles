//! Outbox dispatcher panic survival (W3-11): a panic inside a handler's `deliveries` future or
//! inside `Fanout::publish_to_user` must not kill the dispatcher. The row gets the same retry
//! treatment as a handler that returns `Err(OutboxError::Handler(..))`, the panic is logged with
//! the outbox id, event type and panic message but never the payload, and the pool and the
//! dispatcher keep serving the rows after the panicking one.

use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use achilles_db::BoxFuture;
use achilles_db::outbox::{
    ClaimedOutboxRow, Delivery, DeliveryMode, Fanout, OutboxAggregateHandler, OutboxError,
    OutboxRouter, RealtimeEvent, process_one_outbox_row, run_dispatcher,
};
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use tokio::sync::{Notify, watch};
use tracing::Subscriber;
use tracing::field::{Field, Visit};
use tracing::instrument::WithSubscriber;
use tracing::span::{Attributes, Id, Record};
use tracing::{Event, Metadata};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::{RecordingFanout, event, insert, row_state};

/// Text that appears only in a row's payload, to prove the logs never carry the payload.
const PAYLOAD_SECRET: &str = "super-secret-payload-42";

/// An aggregate handler whose `deliveries` future always panics.
struct PanickingHandler;

impl OutboxAggregateHandler for PanickingHandler {
    fn aggregate_type(&self) -> &'static str {
        "panic_widget"
    }

    fn deliveries<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async { panic!("boom") })
    }
}

/// A `Fanout` whose `publish_to_user` always panics.
struct PanickingFanout;

impl Fanout for PanickingFanout {
    fn publish_to_user(&self, _org_id: Uuid, _user_id: Uuid, _event: RealtimeEvent) {
        panic!("fanout boom");
    }
}

fn panic_router() -> OutboxRouter {
    OutboxRouter::new()
        .register(Arc::new(PanickingHandler))
        .unwrap()
}

/// Collects each event as one `LEVEL field=value ...` line.
#[derive(Clone, Default)]
struct LogSink(Arc<Mutex<Vec<String>>>);

struct FieldLine(String);

impl Visit for FieldLine {
    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        if !self.0.is_empty() {
            self.0.push(' ');
        }
        self.0.push_str(field.name());
        self.0.push('=');
        self.0.push_str(&format!("{value:?}"));
    }
}

impl Subscriber for LogSink {
    fn enabled(&self, _meta: &Metadata<'_>) -> bool {
        true
    }

    fn new_span(&self, _attrs: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }

    fn record(&self, _id: &Id, _values: &Record<'_>) {}

    fn record_follows_from(&self, _id: &Id, _follows: &Id) {}

    fn event(&self, event: &Event<'_>) {
        let mut line = FieldLine(format!("{} ", event.metadata().level()));
        event.record(&mut line);
        self.0.lock().unwrap().push(line.0);
    }

    fn enter(&self, _id: &Id) {}

    fn exit(&self, _id: &Id) {}
}

/// Polls the row state until `done` holds, bounded by a few seconds; never a bare fixed sleep.
async fn wait_for_state(
    pool: &PgPool,
    id: Uuid,
    done: impl Fn(&(String, i32, String, bool)) -> bool,
    what: &str,
) -> (String, i32, String, bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let state = row_state(pool, id).await;
        if done(&state) {
            return state;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {what}: {state:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn a_handler_panic_retries_the_row_like_a_handler_error() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    let ev = event(
        DeliveryMode::Aggregate,
        "panic_widget",
        org,
        None,
        json!({ "secret": PAYLOAD_SECRET }),
    );
    insert(&db.pool, &ev).await;
    let fanout = RecordingFanout::default();

    assert!(
        process_one_outbox_row(&db.pool, &panic_router(), &fanout)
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
    // The dispatcher writes both times from one `now()`, so this is its backoff on any machine.
    let backoff_secs: f64 = sqlx::query_scalar(
        "SELECT extract(epoch FROM available_at - updated_at)::float8 \
         FROM outbox_events WHERE id = $1",
    )
    .bind(ev.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(backoff_secs, 1.0);
    db.finish().await;
}

#[tokio::test]
async fn a_handler_panic_fails_the_row_at_the_attempt_limit() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    let ev = event(
        DeliveryMode::Aggregate,
        "panic_widget",
        org,
        None,
        json!({}),
    );
    insert(&db.pool, &ev).await;
    sqlx::query(
        "UPDATE outbox_events \
         SET attempts = 9, available_at = now() - interval '1 minute' \
         WHERE id = $1",
    )
    .bind(ev.id)
    .execute(&db.pool)
    .await
    .unwrap();
    let fanout = RecordingFanout::default();

    assert!(
        process_one_outbox_row(&db.pool, &panic_router(), &fanout)
            .await
            .unwrap()
            .progressed()
    );
    assert_eq!(
        row_state(&db.pool, ev.id).await,
        ("failed".to_owned(), 10, "aggregate".to_owned(), false)
    );
    db.finish().await;
}

#[tokio::test]
async fn a_fanout_panic_retries_the_row_the_same_way() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let ev = event(
        DeliveryMode::Targeted,
        "widget",
        org,
        Some((org, user)),
        json!({ "hello": "there" }),
    );
    insert(&db.pool, &ev).await;

    assert!(
        process_one_outbox_row(&db.pool, &OutboxRouter::new(), &PanickingFanout)
            .await
            .unwrap()
            .progressed()
    );
    let (status, attempts, mode, _) = row_state(&db.pool, ev.id).await;
    assert_eq!(
        (status.as_str(), attempts, mode.as_str()),
        ("pending", 1, "targeted")
    );
    // The dispatcher writes both times from one `now()`, so this is its backoff on any machine.
    let backoff_secs: f64 = sqlx::query_scalar(
        "SELECT extract(epoch FROM available_at - updated_at)::float8 \
         FROM outbox_events WHERE id = $1",
    )
    .bind(ev.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(backoff_secs, 1.0);
    db.finish().await;
}

#[tokio::test]
async fn the_dispatcher_keeps_running_after_a_handler_panic() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let panicking = event(
        DeliveryMode::Aggregate,
        "panic_widget",
        org,
        None,
        json!({ "secret": PAYLOAD_SECRET }),
    );
    insert(&db.pool, &panicking).await;
    let fanout = RecordingFanout::default();
    let (wake, claimed) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let (stop, shutdown) = watch::channel(false);
    let handle = tokio::spawn(run_dispatcher(
        db.pool.clone(),
        Arc::new(panic_router()),
        Arc::clone(&wake),
        Arc::clone(&claimed),
        Arc::new(fanout.clone()),
        shutdown,
    ));
    wake.notify_one();

    wait_for_state(
        &db.pool,
        panicking.id,
        |state| state.0 == "pending" && state.1 >= 1,
        "the panicking row is scheduled for retry",
    )
    .await;

    let ordinary = event(
        DeliveryMode::Targeted,
        "widget",
        org,
        Some((org, user)),
        json!({ "hello": "again" }),
    );
    insert(&db.pool, &ordinary).await;
    wake.notify_one();

    let state = wait_for_state(
        &db.pool,
        ordinary.id,
        |state| state.0 == "published",
        "the ordinary row is published by the same running dispatcher",
    )
    .await;
    assert_eq!(state.0, "published");
    assert!(
        !handle.is_finished(),
        "the dispatcher task finished instead of running on"
    );
    let sent = fanout.take();
    assert!(
        sent.iter().any(|(_, _, e)| e.id == ordinary.id),
        "the ordinary row reached its target: {sent:?}"
    );

    stop.send(true).unwrap();
    handle.await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn a_handler_panic_is_logged_with_the_row_and_message_but_not_the_payload() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    let ev = event(
        DeliveryMode::Aggregate,
        "panic_widget",
        org,
        None,
        json!({ "secret": PAYLOAD_SECRET }),
    );
    insert(&db.pool, &ev).await;
    let fanout = RecordingFanout::default();
    let sink = LogSink::default();
    let dispatch = tracing::Dispatch::new(sink.clone());
    // With one live dispatcher, tracing-core computes a callsite's interest from the default of
    // whichever test thread hits it first, which is a no-op here, and caches `never`. A second
    // live dispatcher moves it to the registered-dispatchers path; the rebuild clears old entries.
    // This relies on tracing-core 0.1 internals (`callsite::dispatchers`). The binding must stay
    // named: `let _ =` drops the dispatcher at once and the test goes back to missing events.
    let _second_dispatch = tracing::Dispatch::new(LogSink::default());
    tracing::callsite::rebuild_interest_cache();

    let outcome = process_one_outbox_row(&db.pool, &panic_router(), &fanout)
        .with_subscriber(dispatch)
        .await
        .unwrap();
    assert!(outcome.progressed());

    let lines = sink.0.lock().unwrap().clone();
    let id_text = ev.id.to_string();
    let error_line = lines
        .iter()
        .find(|line| {
            line.contains("ERROR") && line.contains("panic_msg=boom") && line.contains(&id_text)
        })
        .unwrap_or_else(|| {
            panic!("the panic is logged at error level with the outbox id and message: {lines:?}")
        });
    assert!(
        error_line.contains("event_type=widget.changed"),
        "the error line carries the event type: {error_line}"
    );
    assert!(
        !lines.iter().any(|line| line.contains(PAYLOAD_SECRET)),
        "the payload is never logged: {lines:?}"
    );
    db.finish().await;
}

#[tokio::test]
async fn the_pool_stays_usable_after_a_handler_panic() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let panicking = event(
        DeliveryMode::Aggregate,
        "panic_widget",
        org,
        None,
        json!({}),
    );
    insert(&db.pool, &panicking).await;
    let ordinary = event(
        DeliveryMode::Targeted,
        "widget",
        org,
        Some((org, user)),
        json!({ "hello": "again" }),
    );
    insert(&db.pool, &ordinary).await;
    let fanout = RecordingFanout::default();
    let router = panic_router();

    assert!(
        process_one_outbox_row(&db.pool, &router, &fanout)
            .await
            .unwrap()
            .progressed()
    );
    assert!(
        process_one_outbox_row(&db.pool, &router, &fanout)
            .await
            .unwrap()
            .progressed()
    );

    assert_eq!(row_state(&db.pool, ordinary.id).await.0, "published");
    assert_eq!(fanout.take().len(), 1);
    db.finish().await;
}
