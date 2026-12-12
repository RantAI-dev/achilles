//! Outbox retry timing and batch isolation: a retry's backoff counts from the failure, not from
//! the start of the claiming transaction, and a row that breaks its batch (a panic, or an error
//! that leaves the transaction unusable) is isolated by the next batches, so a healthy batch-mate
//! is delivered at most twice in total instead of once per poison attempt.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_db::BoxFuture;
use achilles_db::outbox::{
    ClaimedOutboxRow, Delivery, DeliveryMode, OutboxAggregateHandler, OutboxError, OutboxRouter,
    process_outbox_batch,
};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::{RecordingFanout, event, insert, row_state};

/// Fails after a pause longer than the first backoff, recording the database clock at the
/// failure so the test can compare `available_at` against it without racing a loaded machine.
struct SlowFailHandler(Arc<Mutex<Option<i64>>>);

impl OutboxAggregateHandler for SlowFailHandler {
    fn aggregate_type(&self) -> &'static str {
        "slow_widget"
    }

    fn deliveries<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        _row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            let fail_us: i64 = sqlx::query_scalar(
                "SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint",
            )
            .fetch_one(&mut *conn)
            .await?;
            *self.0.lock().unwrap() = Some(fail_us);
            Err(OutboxError::Handler("slow handler refused".to_owned()))
        })
    }
}

#[tokio::test]
async fn a_slow_failing_batch_schedules_its_retry_from_the_failure_not_the_batch_start() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let fail_us = Arc::new(Mutex::new(None));
    let router = OutboxRouter::new()
        .register(Arc::new(SlowFailHandler(Arc::clone(&fail_us))))
        .unwrap();
    let ev = event(
        DeliveryMode::Aggregate,
        "slow_widget",
        org,
        None,
        json!({ "user": user }),
    );
    insert(&db.pool, &ev).await;
    // Claimed at attempts 5, so the recorded retry carries the 32 s backoff: long enough that
    // "still in the future" below has seconds of margin even on a loaded machine.
    sqlx::query(
        "UPDATE outbox_events SET attempts = 5, available_at = now() - interval '1 minute' \
         WHERE id = $1",
    )
    .bind(ev.id)
    .execute(&db.pool)
    .await
    .unwrap();
    let fanout = RecordingFanout::default();

    let outcome = process_outbox_batch(&db.pool, &router, &fanout, 100)
        .await
        .unwrap();

    assert!(outcome.progressed());
    let (status, attempts, _, _) = row_state(&db.pool, ev.id).await;
    assert_eq!(
        (status.as_str(), attempts),
        ("pending", 6),
        "the slow failure is one recorded attempt"
    );
    let fail_us = (*fail_us.lock().unwrap()).expect("the handler recorded the failure time");
    // All three comparisons run on the database clock inside one statement, so a pause anywhere
    // in this process cannot flake them. The 1 s tolerance absorbs only the gap between the
    // handler's timestamp and the retry write; the handler slept 3 s, so counting from the
    // batch start falls short by about 3 s and fails the first comparison.
    let (from_failure, still_future, backoff): (bool, bool, f64) = sqlx::query_as(
        "SELECT available_at >= to_timestamp($2::float8 / 1000000.0) \
                 + interval '32 seconds' - interval '1 second', \
             available_at > clock_timestamp(), \
             extract(epoch FROM available_at - updated_at)::float8 \
         FROM outbox_events WHERE id = $1",
    )
    .bind(ev.id)
    .bind(fail_us)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(
        from_failure,
        "available_at counts 32 s from the failure time, not from the batch start"
    );
    assert!(
        still_future,
        "the retry is still in the future after the batch"
    );
    assert_eq!(
        backoff, 32.0,
        "available_at - updated_at is the one backoff"
    );
    db.finish().await;
}
