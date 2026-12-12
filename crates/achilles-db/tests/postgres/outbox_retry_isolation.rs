//! Outbox retry timing and batch isolation: a retry's backoff counts from the failure, not from
//! the start of the claiming transaction, and a row that breaks its batch (a panic, or an error
//! that leaves the transaction unusable) is isolated by the next batches, so a healthy batch-mate
//! is delivered at most twice in total instead of once per poison attempt.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_db::BoxFuture;
use achilles_db::outbox::{
    ClaimedOutboxRow, Delivery, DeliveryMode, NewOutboxEvent, OutboxAggregateHandler, OutboxError,
    OutboxRouter, process_outbox_batch,
};
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::outbox_batch::targeted;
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

/// Panics inside `deliveries` on every attempt, like a handler with a bug.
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

/// Panics on its first attempt, then delivers to the user named in the payload.
struct FlakyPanicHandler(AtomicUsize);

impl OutboxAggregateHandler for FlakyPanicHandler {
    fn aggregate_type(&self) -> &'static str {
        "flaky_widget"
    }

    fn deliveries<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move {
            if self.0.fetch_add(1, Ordering::SeqCst) == 0 {
                panic!("first try");
            }
            let user_id: Uuid = serde_json::from_value(row.payload["user"].clone()).unwrap();
            Ok(vec![Delivery {
                org_id: row.org_id.unwrap(),
                user_id,
                data: row.payload.clone(),
            }])
        })
    }
}

fn panic_router() -> OutboxRouter {
    OutboxRouter::new()
        .register(Arc::new(PanickingHandler))
        .unwrap()
}

/// The `n`th id after `base`: explicit ids make the claim order the insertion order.
fn id_after(base: Uuid, n: u128) -> Uuid {
    Uuid::from_u128(base.as_u128() + n)
}

fn with_id(mut ev: NewOutboxEvent, id: Uuid) -> NewOutboxEvent {
    ev.id = id;
    ev
}

fn panicking_row(id: Uuid, org: Uuid) -> NewOutboxEvent {
    with_id(
        event(
            DeliveryMode::Aggregate,
            "panic_widget",
            org,
            None,
            json!({}),
        ),
        id,
    )
}

/// Makes `ids` claimable again at once, as the backoff expiring would. `available_at = now()`
/// stays after `created_at`, so a row the dispatcher retried keeps that history.
async fn make_due(pool: &PgPool, ids: &[Uuid]) {
    sqlx::query(
        "UPDATE outbox_events SET available_at = now() \
         WHERE id = ANY($1) AND status = 'pending'",
    )
    .bind(ids.to_vec())
    .execute(pool)
    .await
    .unwrap();
}

/// Runs one batch per round until every poison row is `failed`, making each due again before
/// every batch so no test sleeps out a real backoff. One batch per round is the loaded-machine
/// shape: each batch starts only after the poison row's backoff has elapsed, so the poison row
/// is claimed together with its rolled-back batch-mates again and again instead of the
/// batch-mates slipping out alone during the backoff window.
async fn run_until_failed(
    pool: &PgPool,
    router: &OutboxRouter,
    fanout: &RecordingFanout,
    poison: &[Uuid],
) {
    for _ in 0..60 {
        make_due(pool, poison).await;
        process_outbox_batch(pool, router, fanout, 100)
            .await
            .unwrap();
        let mut all_failed = true;
        for id in poison {
            if row_state(pool, *id).await.0 != "failed" {
                all_failed = false;
            }
        }
        if all_failed {
            // A few more batches publish whatever the failing batches left behind.
            for _ in 0..20 {
                make_due(pool, poison).await;
                if !process_outbox_batch(pool, router, fanout, 100)
                    .await
                    .unwrap()
                    .progressed()
                {
                    break;
                }
            }
            return;
        }
    }
    panic!("poison rows {poison:?} did not reach failed");
}

fn sent_ids(fanout: &RecordingFanout) -> Vec<Uuid> {
    fanout.take().into_iter().map(|(_, _, e)| e.id).collect()
}

fn count_of(sent: &[Uuid], id: Uuid) -> usize {
    sent.iter().filter(|sent_id| **sent_id == id).count()
}

fn assert_delivered_at_most_twice(sent: &[Uuid], id: Uuid, label: &str) {
    let count = count_of(sent, id);
    assert!(
        (1..=2).contains(&count),
        "{label} is delivered at most twice, was {count} times: {sent:?}"
    );
}

#[tokio::test]
async fn a_healthy_row_around_a_panicking_row_is_delivered_at_most_twice() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let base = Uuid::now_v7();
    let before = with_id(targeted(org, user, stream, 0), id_after(base, 0));
    let poison = panicking_row(id_after(base, 1), org);
    let after = with_id(targeted(org, user, stream, 2), id_after(base, 2));
    for ev in [&before, &poison, &after] {
        insert(&db.pool, ev).await;
    }
    let fanout = RecordingFanout::default();

    run_until_failed(&db.pool, &panic_router(), &fanout, &[poison.id]).await;

    let sent = sent_ids(&fanout);
    assert_delivered_at_most_twice(&sent, before.id, "the row before the poison row");
    assert_delivered_at_most_twice(&sent, after.id, "the row after the poison row");
    assert_eq!(count_of(&sent, poison.id), 0, "the panic sends nothing");
    assert_eq!(row_state(&db.pool, before.id).await.0, "published");
    assert_eq!(row_state(&db.pool, after.id).await.0, "published");
    assert_eq!(
        row_state(&db.pool, poison.id).await,
        ("failed".to_owned(), 10, "aggregate".to_owned(), false),
        "the poison row ends failed at the attempt limit"
    );
    db.finish().await;
}

#[tokio::test]
async fn two_panicking_rows_in_one_batch_leave_healthy_rows_delivered_at_most_twice() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let base = Uuid::now_v7();
    let before = with_id(targeted(org, user, stream, 0), id_after(base, 0));
    let poison_one = panicking_row(id_after(base, 1), org);
    let middle = with_id(targeted(org, user, stream, 2), id_after(base, 2));
    let poison_two = panicking_row(id_after(base, 3), org);
    let after = with_id(targeted(org, user, stream, 4), id_after(base, 4));
    for ev in [&before, &poison_one, &middle, &poison_two, &after] {
        insert(&db.pool, ev).await;
    }
    let fanout = RecordingFanout::default();

    run_until_failed(
        &db.pool,
        &panic_router(),
        &fanout,
        &[poison_one.id, poison_two.id],
    )
    .await;

    let sent = sent_ids(&fanout);
    for (row, label) in [
        (&before, "the first healthy row"),
        (&middle, "the healthy row between the poison rows"),
        (&after, "the last healthy row"),
    ] {
        assert_delivered_at_most_twice(&sent, row.id, label);
        assert_eq!(row_state(&db.pool, row.id).await.0, "published");
    }
    for row in [&poison_one, &poison_two] {
        assert_eq!(count_of(&sent, row.id), 0, "a panic sends nothing");
        assert_eq!(
            row_state(&db.pool, row.id).await,
            ("failed".to_owned(), 10, "aggregate".to_owned(), false),
            "each poison row ends failed at the attempt limit"
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn a_panicking_row_that_recovers_on_its_second_try_is_published() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let base = Uuid::now_v7();
    let before = with_id(targeted(org, user, stream, 0), id_after(base, 0));
    let recovering = with_id(
        event(
            DeliveryMode::Aggregate,
            "flaky_widget",
            org,
            None,
            json!({ "user": user }),
        ),
        id_after(base, 1),
    );
    let after = with_id(targeted(org, user, stream, 2), id_after(base, 2));
    for ev in [&before, &recovering, &after] {
        insert(&db.pool, ev).await;
    }
    let router = OutboxRouter::new()
        .register(Arc::new(FlakyPanicHandler(AtomicUsize::new(0))))
        .unwrap();
    let fanout = RecordingFanout::default();

    for _ in 0..10 {
        make_due(&db.pool, &[recovering.id]).await;
        process_outbox_batch(&db.pool, &router, &fanout, 100)
            .await
            .unwrap();
        let mut all_published = true;
        for row in [&before, &recovering, &after] {
            if row_state(&db.pool, row.id).await.0 != "published" {
                all_published = false;
            }
        }
        if all_published {
            break;
        }
    }

    let sent = sent_ids(&fanout);
    assert_delivered_at_most_twice(&sent, before.id, "the row before the recovering row");
    assert_delivered_at_most_twice(&sent, after.id, "the row after the recovering row");
    assert_eq!(
        count_of(&sent, recovering.id),
        1,
        "the recovering row reaches its user once, on the try that does not panic"
    );
    for row in [&before, &recovering, &after] {
        assert_eq!(row_state(&db.pool, row.id).await.0, "published");
    }
    assert_eq!(
        row_state(&db.pool, recovering.id).await.1,
        1,
        "one recorded panic attempt, then published"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_panicking_row_on_its_own_still_ends_failed_at_the_attempt_limit() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    let poison = panicking_row(Uuid::now_v7(), org);
    insert(&db.pool, &poison).await;
    let fanout = RecordingFanout::default();

    run_until_failed(&db.pool, &panic_router(), &fanout, &[poison.id]).await;

    assert!(sent_ids(&fanout).is_empty());
    assert_eq!(
        row_state(&db.pool, poison.id).await,
        ("failed".to_owned(), 10, "aggregate".to_owned(), false)
    );
    db.finish().await;
}

#[tokio::test]
async fn a_row_that_breaks_the_batch_transaction_leaves_healthy_rows_delivered_at_most_twice() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let base = Uuid::now_v7();
    let before = with_id(targeted(org, user, stream, 0), id_after(base, 0));
    let poison = with_id(targeted(org, user, stream, 1), id_after(base, 1));
    let after = with_id(targeted(org, user, stream, 2), id_after(base, 2));
    for ev in [&before, &poison, &after] {
        insert(&db.pool, ev).await;
    }
    // Every attempt to mark the poison row published fails, and the error aborts the batch:
    // the broken-transaction twin of the panicking handler.
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION refuse_this_publish() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN RAISE EXCEPTION 'refused'; END $$; \
         CREATE TRIGGER refuse_this_publish BEFORE UPDATE ON outbox_events FOR EACH ROW \
         WHEN (NEW.status = 'published' AND OLD.id = '{}') EXECUTE FUNCTION refuse_this_publish();",
        poison.id
    )))
    .execute(&db.pool)
    .await
    .unwrap();
    let fanout = RecordingFanout::default();

    run_until_failed(&db.pool, &OutboxRouter::new(), &fanout, &[poison.id]).await;

    let sent = sent_ids(&fanout);
    assert_delivered_at_most_twice(&sent, before.id, "the row before the breaking row");
    assert_delivered_at_most_twice(&sent, after.id, "the row after the breaking row");
    assert_eq!(
        count_of(&sent, poison.id),
        10,
        "the breaking row is sent once per attempt and never marked published"
    );
    assert_eq!(row_state(&db.pool, before.id).await.0, "published");
    assert_eq!(row_state(&db.pool, after.id).await.0, "published");
    assert_eq!(
        row_state(&db.pool, poison.id).await,
        ("failed".to_owned(), 10, "targeted".to_owned(), false),
        "the breaking row ends failed at the attempt limit"
    );
    db.finish().await;
}
