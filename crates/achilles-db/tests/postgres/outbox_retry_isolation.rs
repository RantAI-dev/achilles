//! Outbox retry timing and batch isolation: a retry's backoff counts from the failure, not from
//! the start of the claiming transaction; a row that breaks its batch (a panic, or an error
//! that leaves the transaction unusable) is remembered in memory and processed alone by later
//! batches, so a healthy batch-mate is sent at most once per breaker that breaks a batch behind
//! it, plus once when it publishes, instead of once per poison attempt; rows that merely failed
//! with an ordinary error are not cut, so a backlog of due retries drains at batch speed; and a
//! batch that cannot record anything does not spin.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use achilles_db::BoxFuture;
use achilles_db::outbox::{
    ClaimedOutboxRow, Delivery, DeliveryMode, NewOutboxEvent, OutboxAggregateHandler, OutboxError,
    OutboxRouter, SetAside, insert_outbox_event, process_outbox_batch, process_outbox_batch_with,
    run_dispatcher,
};
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use tokio::sync::{Notify, watch};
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
    // One statement on the database clock, so a pause in this process cannot flake it; the 1 s
    // tolerance absorbs only the handler-to-write gap (counting from the batch start falls
    // short by the 3 s sleep).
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

/// The set-aside tests share across batches, as `run_dispatcher` keeps one: batch-breaker
/// memory lives in it, so a row that broke one batch is remembered by the next.
fn shared_set_aside() -> SetAside {
    SetAside::with_backoff(
        Duration::from_secs(60),
        Duration::from_secs(600),
        Arc::new(Instant::now),
    )
}

/// Makes `ids` claimable again at once, as the backoff expiring would.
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
/// every batch so no test sleeps out a real backoff. All rounds share one `SetAside`, as
/// `run_dispatcher` keeps one, so a row that broke a batch is remembered and processed alone
/// in the rounds after its discovery batch instead of rolling its batch-mates back each time.
async fn run_until_failed(
    pool: &PgPool,
    router: &OutboxRouter,
    fanout: &RecordingFanout,
    poison: &[Uuid],
) {
    let mut set_aside = shared_set_aside();
    for _ in 0..60 {
        make_due(pool, poison).await;
        process_outbox_batch_with(pool, router, fanout, 100, &mut set_aside)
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
                if !process_outbox_batch_with(pool, router, fanout, 100, &mut set_aside)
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

/// How many of `ids` are published, for drain loops that poll instead of sleeping a backoff.
async fn published_count(pool: &PgPool, ids: &[Uuid]) -> usize {
    let published: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox_events WHERE id = ANY($1) AND status = 'published'",
    )
    .bind(ids.to_vec())
    .fetch_one(pool)
    .await
    .unwrap();
    published as usize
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

/// The first delivery of each `expected` row appears in `expected` order: per-aggregate order
/// holds even though a rolled-back row is delivered again.
fn assert_first_delivery_order(sent: &[Uuid], expected: &[Uuid]) {
    let mut firsts: Vec<Uuid> = Vec::new();
    for id in sent {
        if expected.contains(id) && !firsts.contains(id) {
            firsts.push(*id);
        }
    }
    assert_eq!(firsts, expected, "first deliveries keep id order");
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
    assert_first_delivery_order(&sent, &[before.id, after.id]);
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

/// Bound with two breakers behind healthy rows, on real backoffs and no forced due-ness: a
/// healthy row ahead of both is sent 3 times (once when it publishes, plus once per bad row
/// behind it that breaks a batch ahead of it), the row between them twice, the row behind
/// both once. While an earlier breaker backs off, a later one shares a batch with the healthy
/// rows and discovers itself by rolling them back; once remembered it is processed alone.
#[tokio::test]
async fn a_healthy_row_ahead_of_two_panicking_rows_is_sent_once_per_bad_row_behind_it() {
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
    // poison_one at attempts 5: its discovery panic earns the real 32 s backoff, so it stays
    // out of the next rounds on its own. Nothing is made due again by force in this test.
    sqlx::query("UPDATE outbox_events SET attempts = 5, available_at = now() WHERE id = $1")
        .bind(poison_one.id)
        .execute(&db.pool)
        .await
        .unwrap();
    let fanout = RecordingFanout::default();
    let mut set_aside = shared_set_aside();
    let healthy = [before.id, middle.id, after.id];

    // Back-to-back batches: batch 1 discovers poison_one, batch 2 (poison_one backing off)
    // discovers poison_two, batch 3 after poison_two's real 1 s backoff is cut before the
    // remembered poison_two and publishes before and middle, batch 4 is poison_two alone,
    // batch 5 publishes after.
    for batch in 1..=12 {
        process_outbox_batch_with(&db.pool, &panic_router(), &fanout, 100, &mut set_aside)
            .await
            .unwrap();
        if batch == 2 {
            tokio::time::sleep(Duration::from_millis(1200)).await;
        }
        if published_count(&db.pool, &healthy).await == healthy.len() {
            break;
        }
    }

    let sent = sent_ids(&fanout);
    for (row, expected, label) in [
        (&before, 3, "once plus the 2 bad rows behind it"),
        (&middle, 2, "once plus the 1 bad row behind it"),
        (&after, 1, "once plus no bad rows behind it"),
    ] {
        assert_eq!(
            count_of(&sent, row.id),
            expected,
            "sent {expected} times: {label}"
        );
        assert_eq!(row_state(&db.pool, row.id).await.0, "published");
    }
    assert_first_delivery_order(&sent, &healthy);
    for row in [&poison_one, &poison_two] {
        assert_eq!(count_of(&sent, row.id), 0, "a panic sends nothing");
        assert_eq!(
            row_state(&db.pool, row.id).await.0,
            "pending",
            "the loop stops at healthy publish, before the poison rows fail"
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
    let mut set_aside = shared_set_aside();

    for _ in 0..10 {
        make_due(&db.pool, &[recovering.id]).await;
        process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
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
    assert_first_delivery_order(&sent, &[before.id, recovering.id, after.id]);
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
    assert_first_delivery_order(&sent, &[before.id, poison.id, after.id]);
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

/// 300 rows that already failed ordinarily once (attempts 1, due again) ahead of 10 fresh
/// rows: ordinary retries are not batch breakers, so no batch is cut before them. All 310 rows
/// drain in 4 batches of 100 and the first fresh row publishes in batch 4, instead of one
/// retried row per batch with fresh rows waiting behind all 300.
#[tokio::test]
async fn many_due_ordinary_retries_drain_at_batch_speed_with_fresh_rows_behind_them() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let base = Uuid::now_v7();
    let mut retried = Vec::new();
    for seq in 0..300usize {
        let ev = with_id(
            targeted(org, user, stream, seq),
            id_after(base, seq as u128),
        );
        insert(&db.pool, &ev).await;
        retried.push(ev.id);
    }
    sqlx::query(
        "UPDATE outbox_events \
         SET attempts = 1, created_at = now() - interval '2 minutes', \
             available_at = now() - interval '1 minute' \
         WHERE id = ANY($1)",
    )
    .bind(retried.clone())
    .execute(&db.pool)
    .await
    .unwrap();
    let mut fresh = Vec::new();
    for seq in 300..310usize {
        let ev = with_id(
            targeted(org, user, stream, seq),
            id_after(base, seq as u128),
        );
        insert(&db.pool, &ev).await;
        fresh.push(ev.id);
    }
    let fanout = RecordingFanout::default();

    let mut first_fresh_batch = None;
    let mut batches = 0_usize;
    while batches < 20 {
        process_outbox_batch(&db.pool, &OutboxRouter::new(), &fanout, 100)
            .await
            .unwrap();
        batches += 1;
        if first_fresh_batch.is_none() && row_state(&db.pool, fresh[0]).await.0 == "published" {
            first_fresh_batch = Some(batches);
        }
        let all: Vec<Uuid> = retried.iter().chain(&fresh).copied().collect();
        if published_count(&db.pool, &all).await == all.len() {
            break;
        }
    }

    assert!(
        batches <= 5,
        "310 due rows took {batches} batches, near rows/100 means at most 5"
    );
    assert!(
        matches!(first_fresh_batch, Some(1..=4)),
        "first fresh row published in batch {first_fresh_batch:?}, about batch 4"
    );
    assert_eq!(
        sent_ids(&fanout).len(),
        310,
        "every row delivered exactly once"
    );
    db.finish().await;
}

/// `[healthy, poison]`: the healthy row is sent in the discovery batch and rolled back with
/// it, so its outcome was not written and the batch reports work left over. The next batch,
/// with the poison row due again, cuts before the remembered breaker and publishes it.
#[tokio::test]
async fn an_abandoned_batch_reports_its_rolled_back_rows_as_left_over() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let base = Uuid::now_v7();
    let healthy = with_id(targeted(org, user, stream, 0), id_after(base, 0));
    let poison = panicking_row(id_after(base, 1), org);
    insert(&db.pool, &healthy).await;
    insert(&db.pool, &poison).await;
    let fanout = RecordingFanout::default();
    let mut set_aside = shared_set_aside();

    let outcome =
        process_outbox_batch_with(&db.pool, &panic_router(), &fanout, 100, &mut set_aside)
            .await
            .unwrap();
    assert_eq!(outcome.claimed, 2);
    assert!(
        outcome.has_more,
        "the rolled-back healthy row is left over, so the next batch runs at once"
    );

    make_due(&db.pool, &[poison.id]).await;
    process_outbox_batch_with(&db.pool, &panic_router(), &fanout, 100, &mut set_aside)
        .await
        .unwrap();

    assert_eq!(
        row_state(&db.pool, healthy.id).await.0,
        "published",
        "the next batch publishes the healthy row"
    );
    assert_eq!(
        count_of(&sent_ids(&fanout), healthy.id),
        2,
        "sent once in the rolled-back discovery batch and once when published"
    );
    db.finish().await;
}

/// A row no UPDATE can mark is sent, its publish breaks the batch, and even the retry
/// recorded outside the batch is refused. The batch records nothing, so it must not report
/// `has_more`: following it at once would claim, send and fail to record the same row forever.
#[tokio::test]
async fn a_batch_that_can_record_nothing_does_not_report_more_work() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stuck = with_id(targeted(org, user, Uuid::now_v7(), 0), Uuid::now_v7());
    insert(&db.pool, &stuck).await;
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION refuse_stuck_update() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN RAISE EXCEPTION 'refused'; END $$; \
         CREATE TRIGGER refuse_stuck_update BEFORE UPDATE ON outbox_events FOR EACH ROW \
         WHEN (OLD.id = '{}') EXECUTE FUNCTION refuse_stuck_update();",
        stuck.id
    )))
    .execute(&db.pool)
    .await
    .unwrap();
    let fanout = RecordingFanout::default();

    let outcome = process_outbox_batch(&db.pool, &OutboxRouter::new(), &fanout, 100)
        .await
        .unwrap();

    assert_eq!(outcome.claimed, 1);
    assert_eq!(
        outcome.progressed, 0,
        "nothing about the row could be recorded"
    );
    assert!(
        !outcome.has_more,
        "a batch that recorded nothing is not followed at once"
    );
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("pending".to_owned(), 0, "targeted".to_owned(), false),
        "the row stays pending with nothing recorded"
    );
    db.finish().await;
}

/// Succeeds after a pause longer than the batch stamp gap, recording the database clock at
/// completion like `SlowFailHandler`.
struct SlowOkHandler(Arc<Mutex<Option<i64>>>);

impl OutboxAggregateHandler for SlowOkHandler {
    fn aggregate_type(&self) -> &'static str {
        "slow_ok_widget"
    }

    fn deliveries<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            let done_us: i64 = sqlx::query_scalar(
                "SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint",
            )
            .fetch_one(&mut *conn)
            .await?;
            *self.0.lock().unwrap() = Some(done_us);
            let user_id: Uuid = serde_json::from_value(row.payload["user"].clone()).unwrap();
            Ok(vec![Delivery {
                org_id: row.org_id.unwrap(),
                user_id,
                data: row.payload.clone(),
            }])
        })
    }
}

/// A slow row publishes and an unknown aggregate behind it fails closed in the same batch.
/// Both rows' `updated_at` is the time of their own write, at or after the slow handler
/// completed, not `now()` at the claiming transaction's start (about 3 s earlier).
#[tokio::test]
async fn publish_and_fail_close_stamps_are_the_write_time_not_the_batch_start() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let done_us = Arc::new(Mutex::new(None));
    let router = OutboxRouter::new()
        .register(Arc::new(SlowOkHandler(Arc::clone(&done_us))))
        .unwrap();
    let base = Uuid::now_v7();
    let slow = with_id(
        event(
            DeliveryMode::Aggregate,
            "slow_ok_widget",
            org,
            None,
            json!({ "user": user }),
        ),
        id_after(base, 0),
    );
    let unknown = with_id(
        event(
            DeliveryMode::Aggregate,
            "no_such_widget",
            org,
            None,
            json!({}),
        ),
        id_after(base, 1),
    );
    insert(&db.pool, &slow).await;
    insert(&db.pool, &unknown).await;
    let fanout = RecordingFanout::default();

    let outcome = process_outbox_batch(&db.pool, &router, &fanout, 100)
        .await
        .unwrap();

    assert!(outcome.progressed());
    assert_eq!(row_state(&db.pool, slow.id).await.0, "published");
    assert_eq!(
        row_state(&db.pool, unknown.id).await,
        ("failed".to_owned(), 1, "aggregate".to_owned(), false),
        "the unknown aggregate fails closed"
    );
    let done_us = (*done_us.lock().unwrap()).expect("the handler recorded its completion");
    // One statement on the database clock, so a pause in this process cannot flake it. The
    // 1 s tolerance absorbs only the gap between completion and the two writes.
    let stamped_at_completion: bool = sqlx::query_scalar(
        "SELECT bool_and(updated_at >= to_timestamp($2::float8 / 1000000.0) \
                         - interval '1 second') \
         FROM outbox_events WHERE id = ANY($1)",
    )
    .bind(vec![slow.id, unknown.id])
    .bind(done_us)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(
        stamped_at_completion,
        "both updated_at stamps are the write time, not the batch start"
    );
    db.finish().await;
}

/// 1000 due rows and no wake at all: full batches are followed at once through `has_more`, so
/// the dispatcher drains in 10 back-to-back batches. Dropping that follow-up (a poll sleep
/// after every batch) needs about 9 s here; the 5 s deadline sits between the two shapes.
#[tokio::test]
async fn a_dispatcher_without_a_wake_drains_full_batches_back_to_back() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let mut ids = Vec::with_capacity(1000);
    let mut conn = db.pool.acquire().await.unwrap();
    for seq in 0..1000usize {
        let ev = targeted(org, user, Uuid::now_v7(), seq);
        insert_outbox_event(&mut conn, &ev).await.unwrap();
        ids.push(ev.id);
    }
    drop(conn);
    let fanout = RecordingFanout::default();
    let (wake, claimed) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let (stop, shutdown) = watch::channel(false);
    let handle = tokio::spawn(run_dispatcher(
        db.pool.clone(),
        Arc::new(OutboxRouter::new()),
        wake,
        claimed,
        Arc::new(fanout.clone()),
        shutdown,
    ));

    let started = Instant::now();
    loop {
        if published_count(&db.pool, &ids).await == ids.len() {
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "1000 rows still unpublished after {:?}: full batches slept at the poll interval",
            started.elapsed()
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    stop.send(true).unwrap();
    handle.await.unwrap();
    assert_eq!(sent_ids(&fanout).len(), 1000);
    db.finish().await;
}

#[tokio::test]
async fn a_dispatcher_drains_due_retried_rows_at_batch_speed() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let base = Uuid::now_v7();
    let mut rows = Vec::new();
    // 20 rows the dispatcher already retried ordinarily once and made due again: attempts 1,
    // available_at after created_at and in the past. Ordinary retries never broke a batch, so
    // nothing isolates them: one batch claims all 25 rows below instead of one row per poll.
    for seq in 0..20usize {
        let ev = with_id(
            targeted(org, user, stream, seq),
            id_after(base, seq as u128),
        );
        insert(&db.pool, &ev).await;
        sqlx::query(
            "UPDATE outbox_events \
             SET attempts = 1, created_at = now() - interval '2 minutes', \
                 available_at = now() - interval '1 minute' \
             WHERE id = $1",
        )
        .bind(ev.id)
        .execute(&db.pool)
        .await
        .unwrap();
        rows.push(ev.id);
    }
    // 5 fresh rows behind them, claimed into the same batch.
    for seq in 20..25usize {
        let ev = with_id(
            targeted(org, user, stream, seq),
            id_after(base, seq as u128),
        );
        insert(&db.pool, &ev).await;
        rows.push(ev.id);
    }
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

    // Fewer than 10 one-second sleeps: one batch publishes everything, so even a slow machine
    // passes with room to spare; a per-row poll loop would need more than 20 s.
    let started = Instant::now();
    loop {
        if published_count(&db.pool, &rows).await == rows.len() {
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "25 rows still unpublished after {:?}: the dispatcher slept instead of batching",
            started.elapsed()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    stop.send(true).unwrap();
    handle.await.unwrap();
    assert_eq!(
        sent_ids(&fanout),
        rows,
        "every row is delivered once, in id order"
    );
    db.finish().await;
}

/// What this pins: two concurrent dispatchers settle the rows, with each healthy row sent at
/// most three times (one discovery rollback per dispatcher process, which each learn the
/// breaker separately, plus the publishing send). It cannot pin repeated-rollback isolation:
/// at attempts 9 one recorded panic already ends the poison row, so there is no second
/// rollback to prevent. That proof is the single-dispatcher tests above.
#[tokio::test]
async fn two_dispatchers_settle_rows_around_a_panicking_row_with_bounded_redelivery() {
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
    // attempts 9 and due: one more recorded panic reaches the attempt limit, so the test
    // waits out no real backoff.
    sqlx::query("UPDATE outbox_events SET attempts = 9, available_at = now() WHERE id = $1")
        .bind(poison.id)
        .execute(&db.pool)
        .await
        .unwrap();
    let fanout = RecordingFanout::default();
    let (wake, claimed) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let (stop, shutdown) = watch::channel(false);
    let spawn = || {
        tokio::spawn(run_dispatcher(
            db.pool.clone(),
            Arc::new(panic_router()),
            Arc::clone(&wake),
            Arc::clone(&claimed),
            Arc::new(fanout.clone()),
            shutdown.clone(),
        ))
    };
    let first = spawn();
    let second = spawn();

    // Two dispatchers race for the same rows; SKIP LOCKED splits them, and whichever batch
    // takes the poison panics and ends it. 30 s absorbs a machine that runs the first rounds
    // slowly; the healthy rows settle in the first two rounds.
    let started = Instant::now();
    loop {
        let (before_state, poison_state, after_state) = (
            row_state(&db.pool, before.id).await,
            row_state(&db.pool, poison.id).await,
            row_state(&db.pool, after.id).await,
        );
        let settled = before_state.0 == "published"
            && after_state.0 == "published"
            && poison_state.0 == "failed";
        if settled {
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "the dispatchers did not settle the rows after {:?}: \
             before {before_state:?} poison {poison_state:?} after {after_state:?}",
            started.elapsed()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    stop.send(true).unwrap();
    first.await.unwrap();
    second.await.unwrap();

    let sent = sent_ids(&fanout);
    for (id, label) in [
        (before.id, "the row before the poison row"),
        (after.id, "the row after the poison row"),
    ] {
        let count = count_of(&sent, id);
        assert!(
            (1..=3).contains(&count),
            "{label} is delivered at most three times, was {count} times: {sent:?}"
        );
    }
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
