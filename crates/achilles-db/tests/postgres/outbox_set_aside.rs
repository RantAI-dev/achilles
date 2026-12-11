//! A row no UPDATE can mark must not stall the dispatcher behind it: when recording its outcome
//! outside the batch fails too, the dispatcher sets it aside in memory and carries on with the
//! rows after it. The row stays `pending`, so a restart tries it again.

use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use achilles_db::outbox::{
    Clock, DeliveryMode, NewOutboxEvent, OutboxRouter, SetAside, process_one_outbox_row,
    process_outbox_batch, process_outbox_batch_with, run_dispatcher,
};
use serde_json::json;
use sqlx::PgPool;
use tokio::sync::{Notify, watch};
use tracing::Subscriber;
use tracing::field::{Field, Visit};
use tracing::instrument::WithSubscriber;
use tracing::span::{Attributes, Id, Record};
use tracing::{Event, Metadata};
use uuid::Uuid;

use crate::outbox_batch::{sent_ids, targeted};
use crate::pg::TestDb;
use crate::{RecordingFanout, event, insert, row_state, widget_router};

/// Makes every UPDATE of `id` fail, as a trigger or constraint rejecting that row would.
async fn refuse_every_update_of(pool: &PgPool, id: Uuid) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION refuse_stuck_outbox_row() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN RAISE EXCEPTION 'stuck row'; END $$; \
         CREATE TRIGGER refuse_stuck_outbox_row BEFORE UPDATE ON outbox_events FOR EACH ROW \
         WHEN (OLD.id = '{id}') EXECUTE FUNCTION refuse_stuck_outbox_row();"
    )))
    .execute(pool)
    .await
    .unwrap();
}

/// Drops the trigger and function [`refuse_every_update_of`] created.
async fn drop_refuse_every_update_of(pool: &PgPool) {
    sqlx::raw_sql(
        "DROP TRIGGER IF EXISTS refuse_stuck_outbox_row ON outbox_events; \
         DROP FUNCTION IF EXISTS refuse_stuck_outbox_row();",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Makes every UPDATE of `id` fail and counts the attempts on a sequence: a sequence is not
/// rolled back, so the count survives the batches that fail.
async fn refuse_every_update_of_counting(pool: &PgPool, id: Uuid) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE SEQUENCE stuck_outbox_seq; \
         CREATE FUNCTION count_and_refuse_stuck_outbox_row() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN PERFORM nextval('stuck_outbox_seq'); RAISE EXCEPTION 'stuck row'; END $$; \
         CREATE TRIGGER refuse_counted_outbox_row BEFORE UPDATE ON outbox_events FOR EACH ROW \
         WHEN (OLD.id = '{id}') EXECUTE FUNCTION count_and_refuse_stuck_outbox_row();"
    )))
    .execute(pool)
    .await
    .unwrap();
}

async fn stuck_update_count(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT last_value FROM stuck_outbox_seq")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Makes the outcome writes of `id` fail but lets the owed-attempt write through: outcome writes
/// change `available_at` or `status`, the owed write changes neither while attempts stay below
/// the limit.
async fn refuse_outcome_updates_of(pool: &PgPool, id: Uuid) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION refuse_outcome_update() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN RAISE EXCEPTION 'outcome refused'; END $$; \
         CREATE TRIGGER refuse_outcome_updates BEFORE UPDATE ON outbox_events FOR EACH ROW \
         WHEN (OLD.id = '{id}' AND (NEW.available_at IS DISTINCT FROM OLD.available_at \
                                     OR NEW.status <> OLD.status)) \
         EXECUTE FUNCTION refuse_outcome_update();"
    )))
    .execute(pool)
    .await
    .unwrap();
}

/// Makes every UPDATE of `id` fail with SQLSTATE 25006, as on a read-only replica after a
/// failover answered the statement: the database responded, but the error is not a refusal of
/// the row (its SQLSTATE class is 25).
async fn refuse_every_update_read_only_of(pool: &PgPool, id: Uuid) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION refuse_read_only_outbox_row() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN RAISE EXCEPTION 'read only' USING ERRCODE = 'read_only_sql_transaction'; END $$; \
         CREATE TRIGGER refuse_read_only_outbox_row BEFORE UPDATE ON outbox_events FOR EACH ROW \
         WHEN (OLD.id = '{id}') EXECUTE FUNCTION refuse_read_only_outbox_row();"
    )))
    .execute(pool)
    .await
    .unwrap();
}

/// Drops the trigger and function [`refuse_every_update_read_only_of`] created.
async fn drop_refuse_every_update_read_only_of(pool: &PgPool) {
    sqlx::raw_sql(
        "DROP TRIGGER IF EXISTS refuse_read_only_outbox_row ON outbox_events; \
         DROP FUNCTION IF EXISTS refuse_read_only_outbox_row();",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Makes every UPDATE of any of `ids` fail with SQLSTATE 25006, as on a read-only replica after
/// a failover answered the statement: the database responded, but the error is not a refusal of
/// those rows (its SQLSTATE class is 25).
async fn refuse_every_update_read_only_of_many(pool: &PgPool, ids: &[Uuid]) {
    let mut list = String::new();
    for id in ids {
        if !list.is_empty() {
            list.push_str(", ");
        }
        list.push_str(&format!("'{id}'"));
    }
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION refuse_read_only_many_outbox_rows() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN RAISE EXCEPTION 'read only rows' USING ERRCODE = 'read_only_sql_transaction'; END $$; \
         CREATE TRIGGER refuse_read_only_many_outbox_rows BEFORE UPDATE ON outbox_events FOR EACH ROW \
         WHEN (OLD.id = ANY(ARRAY[{list}]::uuid[])) EXECUTE FUNCTION refuse_read_only_many_outbox_rows();"
    )))
    .execute(pool)
    .await
    .unwrap();
}

/// Drops the trigger and function [`refuse_every_update_read_only_of_many`] created.
async fn drop_refuse_every_update_read_only_of_many(pool: &PgPool) {
    sqlx::raw_sql(
        "DROP TRIGGER IF EXISTS refuse_read_only_many_outbox_rows ON outbox_events; \
         DROP FUNCTION IF EXISTS refuse_read_only_many_outbox_rows();",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Makes the outcome writes of `id` fail with SQLSTATE 25006 but lets the owed-attempt write
/// through while attempts stay below the limit, like [`refuse_outcome_updates_of`] with a
/// failover answer instead of a row refusal.
async fn refuse_outcome_updates_read_only_of(pool: &PgPool, id: Uuid) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION refuse_read_only_outcome_update() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN RAISE EXCEPTION 'outcome read only' USING ERRCODE = 'read_only_sql_transaction'; END $$; \
         CREATE TRIGGER refuse_read_only_outcome_updates BEFORE UPDATE ON outbox_events FOR EACH ROW \
         WHEN (OLD.id = '{id}' AND (NEW.available_at IS DISTINCT FROM OLD.available_at \
                                     OR NEW.status <> OLD.status)) \
         EXECUTE FUNCTION refuse_read_only_outcome_update();"
    )))
    .execute(pool)
    .await
    .unwrap();
}

/// Drops the trigger and function [`refuse_outcome_updates_read_only_of`] created.
async fn drop_refuse_outcome_updates_read_only_of(pool: &PgPool) {
    sqlx::raw_sql(
        "DROP TRIGGER IF EXISTS refuse_read_only_outcome_updates ON outbox_events; \
         DROP FUNCTION IF EXISTS refuse_read_only_outcome_update();",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Makes every UPDATE of any of `ids` fail, as a trigger rejecting those rows would.
async fn refuse_every_update_of_many(pool: &PgPool, ids: &[Uuid]) {
    let mut list = String::new();
    for id in ids {
        if !list.is_empty() {
            list.push_str(", ");
        }
        list.push_str(&format!("'{id}'"));
    }
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION refuse_many_outbox_rows() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN RAISE EXCEPTION 'stuck rows'; END $$; \
         CREATE TRIGGER refuse_many_outbox_rows BEFORE UPDATE ON outbox_events FOR EACH ROW \
         WHEN (OLD.id = ANY(ARRAY[{list}]::uuid[])) EXECUTE FUNCTION refuse_many_outbox_rows();"
    )))
    .execute(pool)
    .await
    .unwrap();
}

/// Drops the trigger and function [`refuse_every_update_of_many`] created.
async fn drop_refuse_every_update_of_many(pool: &PgPool) {
    sqlx::raw_sql(
        "DROP TRIGGER IF EXISTS refuse_many_outbox_rows ON outbox_events; \
         DROP FUNCTION IF EXISTS refuse_many_outbox_rows();",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// A clock the test advances by storing seconds into the returned counter.
fn fake_clock() -> (Clock, Arc<AtomicU64>) {
    let start = Instant::now();
    let secs = Arc::new(AtomicU64::new(0));
    let clock: Clock = {
        let secs = Arc::clone(&secs);
        Arc::new(move || start + Duration::from_secs(secs.load(Ordering::SeqCst)))
    };
    (clock, secs)
}

fn set_secs(secs: &AtomicU64, value: u64) {
    secs.store(value, Ordering::SeqCst);
}

/// Collects each event as one `LEVEL field=value ...` line; the pattern from `outbox_panic`.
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

/// A dispatch pair for capturing logs: the second, still-live dispatch is what makes
/// tracing-core recompute callsite interest, as in `outbox_panic`. The caller keeps the second
/// dispatch bound until the assertions are done.
fn log_dispatches() -> (tracing::Dispatch, LogSink, tracing::Dispatch) {
    let sink = LogSink::default();
    let dispatch = tracing::Dispatch::new(sink.clone());
    let second = tracing::Dispatch::new(LogSink::default());
    tracing::callsite::rebuild_interest_cache();
    (dispatch, sink, second)
}

/// An aggregate row X; `fail` makes the widget handler refuse it.
fn aggregate_x(org: Uuid, aggregate_type: &str, fail: bool) -> NewOutboxEvent {
    event(
        DeliveryMode::Aggregate,
        aggregate_type,
        org,
        None,
        json!({ "fail": fail, "users": [] }),
    )
}

/// The two targeted rows behind X: ids just after X's, so `claim` takes X first.
fn behind_pair(
    org: Uuid,
    user: Uuid,
    stream: Uuid,
    base: Uuid,
) -> (NewOutboxEvent, NewOutboxEvent) {
    let mut one = targeted(org, user, stream, 1);
    one.id = Uuid::from_u128(base.as_u128() + 1);
    let mut two = targeted(org, user, stream, 2);
    two.id = Uuid::from_u128(base.as_u128() + 2);
    (one, two)
}

#[tokio::test]
async fn a_row_that_cannot_be_marked_does_not_stall_the_rows_behind_it() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let stuck = targeted(org, user, stream, 0);
    let base = stuck.id;
    let mut behind_one = targeted(org, user, stream, 1);
    behind_one.id = Uuid::from_u128(base.as_u128() + 1);
    let mut behind_two = targeted(org, user, stream, 2);
    behind_two.id = Uuid::from_u128(base.as_u128() + 2);
    assert!(stuck.id < behind_one.id && behind_one.id < behind_two.id);
    for ev in [&stuck, &behind_one, &behind_two] {
        insert(&db.pool, ev).await;
    }
    refuse_every_update_of(&db.pool, stuck.id).await;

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

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let one = row_state(&db.pool, behind_one.id).await;
        let two = row_state(&db.pool, behind_two.id).await;
        if one.0 == "published" && two.0 == "published" {
            break;
        }
        if Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    stop.send(true).unwrap();
    handle.await.unwrap();

    assert_eq!(
        row_state(&db.pool, behind_one.id).await.0,
        "published",
        "the row behind the stuck row is published within 5 seconds"
    );
    assert_eq!(
        row_state(&db.pool, behind_two.id).await.0,
        "published",
        "the second row behind the stuck row is published within 5 seconds"
    );
    let sent = sent_ids(&fanout);
    assert!(sent.contains(&behind_one.id), "Y delivered: {sent:?}");
    assert!(sent.contains(&behind_two.id), "Z delivered: {sent:?}");
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("pending".to_owned(), 0, "targeted".to_owned(), false),
        "the stuck row stays pending with no attempt recorded"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_set_aside_row_is_claimed_again_after_its_hold_expires() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stuck = targeted(org, user, Uuid::now_v7(), 0);
    insert(&db.pool, &stuck).await;
    refuse_every_update_of(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);

    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(
        outcome.progressed, 0,
        "nothing was recorded for the stuck row"
    );
    assert_eq!(sent_ids(&fanout), vec![stuck.id]);

    drop_refuse_every_update_of(&db.pool).await;

    set_secs(&secs, 59);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 0, "the first hold has not passed at 59s");
    assert_eq!(outcome.progressed, 0);
    assert!(
        sent_ids(&fanout).is_empty(),
        "nothing is sent during the hold"
    );

    set_secs(&secs, 61);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(
        outcome.progressed, 2,
        "the owed attempt and the publish are both recorded"
    );
    assert_eq!(sent_ids(&fanout), vec![stuck.id]);
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("published".to_owned(), 1, "targeted".to_owned(), false),
        "the row ends published with its one set-aside counted as an attempt"
    );
    assert!(!set_aside.is_held(stuck.id), "the entry leaves on publish");
    db.finish().await;
}

#[tokio::test]
async fn a_set_aside_row_is_skipped_until_its_hold_expires() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let stuck = targeted(org, user, stream, 0);
    let mut behind = targeted(org, user, stream, 1);
    behind.id = Uuid::from_u128(stuck.id.as_u128() + 1);
    assert!(stuck.id < behind.id);
    insert(&db.pool, &stuck).await;
    insert(&db.pool, &behind).await;
    refuse_every_update_of(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let mut set_aside = SetAside::new(Duration::from_secs(600));

    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 2);
    assert_eq!(sent_ids(&fanout), vec![stuck.id]);

    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(
        outcome.claimed, 1,
        "only the row behind the stuck row is claimed"
    );
    assert_eq!(
        sent_ids(&fanout),
        vec![behind.id],
        "the stuck row is not delivered again while its hold lasts"
    );
    assert_eq!(row_state(&db.pool, behind.id).await.0, "published");
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("pending".to_owned(), 0, "targeted".to_owned(), false)
    );
    db.finish().await;
}

#[tokio::test]
async fn a_fail_closed_row_that_cannot_be_marked_does_not_stall_the_rows_behind_it() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    // No handler is registered for this aggregate type, so the row fails closed.
    let stuck = aggregate_x(org, "no_such_aggregate", false);
    let (behind_one, behind_two) = behind_pair(org, user, Uuid::now_v7(), stuck.id);
    assert!(stuck.id < behind_one.id && behind_one.id < behind_two.id);
    for ev in [&stuck, &behind_one, &behind_two] {
        insert(&db.pool, ev).await;
    }
    refuse_every_update_of(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = widget_router();
    let mut set_aside = SetAside::new(Duration::from_secs(600));

    // The fail-closed UPDATE is refused in the batch and again outside it, so X is set aside.
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 3);
    assert!(sent_ids(&fanout).is_empty());

    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(
        outcome.claimed, 2,
        "only the rows behind the stuck row are claimed"
    );
    assert_eq!(sent_ids(&fanout), vec![behind_one.id, behind_two.id]);
    assert_eq!(row_state(&db.pool, behind_one.id).await.0, "published");
    assert_eq!(row_state(&db.pool, behind_two.id).await.0, "published");
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("pending".to_owned(), 0, "aggregate".to_owned(), false),
        "the stuck row stays pending with no attempt recorded"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_permanently_failed_row_that_cannot_be_marked_does_not_stall_the_rows_behind_it() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    // The widget handler refuses this row, and at attempt 9 the retry is a permanent failure.
    let stuck = aggregate_x(org, "widget", true);
    let (behind_one, behind_two) = behind_pair(org, user, Uuid::now_v7(), stuck.id);
    assert!(stuck.id < behind_one.id && behind_one.id < behind_two.id);
    for ev in [&stuck, &behind_one, &behind_two] {
        insert(&db.pool, ev).await;
    }
    // Before the trigger goes on: it would refuse this UPDATE too.
    sqlx::query("UPDATE outbox_events SET attempts = 9 WHERE id = $1")
        .bind(stuck.id)
        .execute(&db.pool)
        .await
        .unwrap();
    refuse_every_update_of(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = widget_router();
    let mut set_aside = SetAside::new(Duration::from_secs(600));

    // The permanent-failed UPDATE is refused in the batch and again outside it, so X is set aside.
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 3);
    assert!(sent_ids(&fanout).is_empty());

    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(
        outcome.claimed, 2,
        "only the rows behind the stuck row are claimed"
    );
    assert_eq!(sent_ids(&fanout), vec![behind_one.id, behind_two.id]);
    assert_eq!(row_state(&db.pool, behind_one.id).await.0, "published");
    assert_eq!(row_state(&db.pool, behind_two.id).await.0, "published");
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("pending".to_owned(), 9, "aggregate".to_owned(), false),
        "the stuck row stays pending with its attempts unchanged"
    );
    db.finish().await;
}

#[tokio::test]
async fn owed_attempt_tries_follow_the_doubling_holds() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stuck = targeted(org, user, Uuid::now_v7(), 0);
    insert(&db.pool, &stuck).await;
    refuse_every_update_of_counting(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);

    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(outcome.progressed, 0);
    assert_eq!(sent_ids(&fanout), vec![stuck.id]);
    // Two refused UPDATEs in the first batch: the publish in the batch and the retry outside it.
    let mut expected_count = 2;
    assert_eq!(stuck_update_count(&db.pool).await, expected_count);

    // The owed write is tried at each hold boundary (60s, then 120s later, 240s, 480s, then the
    // 600s cap) and not before it, and a failed try re-holds the row without sending it.
    let mut last_try = 0_u64;
    for hold in [60_u64, 120, 240, 480, 600, 600] {
        let due_at = last_try + hold;
        set_secs(&secs, due_at - 1);
        let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
            .await
            .unwrap();
        assert_eq!(
            outcome.claimed, 0,
            "no owed try one second before {due_at}s"
        );
        assert_eq!(outcome.progressed, 0);
        assert_eq!(stuck_update_count(&db.pool).await, expected_count);
        assert!(sent_ids(&fanout).is_empty());

        set_secs(&secs, due_at + 1);
        let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
            .await
            .unwrap();
        assert_eq!(outcome.claimed, 0);
        assert_eq!(outcome.progressed, 0, "the owed write was refused again");
        expected_count += 1;
        assert_eq!(
            stuck_update_count(&db.pool).await,
            expected_count,
            "exactly one owed-write try at {due_at}s"
        );
        assert!(
            sent_ids(&fanout).is_empty(),
            "X is not sent while unwritable"
        );
        last_try = due_at + 1;
    }
    db.finish().await;
}

#[tokio::test]
async fn batch_outcome_distinguishes_claimed_from_progressed() {
    let stuck_db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stuck = targeted(org, user, Uuid::now_v7(), 0);
    insert(&stuck_db.pool, &stuck).await;
    refuse_every_update_of(&stuck_db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();

    let outcome = process_outbox_batch(&stuck_db.pool, &OutboxRouter::new(), &fanout, 100)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1, "the stuck row was claimed");
    assert_eq!(outcome.progressed, 0, "but nothing about it was recorded");
    assert!(!outcome.progressed());
    assert_eq!(sent_ids(&fanout), vec![stuck.id]);
    stuck_db.finish().await;

    let db = TestDb::new().await;
    let delivered = targeted(org, user, Uuid::now_v7(), 0);
    insert(&db.pool, &delivered).await;
    let fanout = RecordingFanout::default();

    let outcome = process_outbox_batch(&db.pool, &OutboxRouter::new(), &fanout, 100)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(outcome.progressed, 1, "a delivered row is progress");
    assert!(outcome.progressed());
    assert_eq!(sent_ids(&fanout), vec![delivered.id]);
    assert_eq!(row_state(&db.pool, delivered.id).await.0, "published");
    db.finish().await;
}

#[tokio::test]
async fn a_row_set_aside_ten_times_is_closed_and_then_failed() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stuck = targeted(org, user, Uuid::now_v7(), 0);
    insert(&db.pool, &stuck).await;
    refuse_every_update_of(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
    let (dispatch, sink, _second_dispatch) = log_dispatches();

    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .with_subscriber(dispatch.clone())
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(outcome.progressed, 0);
    assert_eq!(sent_ids(&fanout), vec![stuck.id], "X is sent exactly once");

    // Nine failed owed writes: the first set-aside plus these nine make ten repeats.
    let mut last_try = 0_u64;
    for hold in [60_u64, 120, 240, 480, 600, 600, 600, 600, 600] {
        set_secs(&secs, last_try + hold + 1);
        let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
            .with_subscriber(dispatch.clone())
            .await
            .unwrap();
        assert_eq!(outcome.claimed, 0);
        assert_eq!(outcome.progressed, 0);
        assert!(sent_ids(&fanout).is_empty(), "a held row is never re-sent");
        last_try += hold + 1;
    }

    assert!(set_aside.is_held(stuck.id), "the closed row stays held");
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("pending".to_owned(), 0, "targeted".to_owned(), false),
        "nothing was ever stored for the closed row"
    );
    let lines = sink.0.lock().unwrap().clone();
    let closed: Vec<&String> = lines
        .iter()
        .filter(|line| {
            line.contains("ERROR")
                && line.contains("outbox row closed")
                && line.contains(&stuck.id.to_string())
                && line.contains("repeats=10")
        })
        .collect();
    assert_eq!(closed.len(), 1, "the closing is logged once: {lines:?}");

    drop_refuse_every_update_of(&db.pool).await;
    set_secs(&secs, last_try + 601);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .with_subscriber(dispatch.clone())
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 0);
    assert!(
        sent_ids(&fanout).is_empty(),
        "the closed row is never sent again"
    );
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("failed".to_owned(), 1, "targeted".to_owned(), false),
        "the closing write marks the row failed and stores the one attempt it still owed"
    );
    assert!(
        !set_aside.is_held(stuck.id),
        "the entry leaves after closing"
    );
    db.finish().await;
}

#[tokio::test]
async fn owed_attempts_are_stored_even_when_outcome_writes_are_refused() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stuck = targeted(org, user, Uuid::now_v7(), 0);
    insert(&db.pool, &stuck).await;
    refuse_outcome_updates_of(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);

    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(outcome.progressed, 0, "the outcome write was refused");
    assert_eq!(sent_ids(&fanout), vec![stuck.id]);
    assert_eq!(row_state(&db.pool, stuck.id).await.1, 0);

    // Each cycle: nothing happens before the hold passes; at the hold the owed attempt is
    // stored first, and only then is the row sent again (and set aside again, attempts frozen).
    let mut last_batch_at = 0_u64;
    for (cycle, hold) in [60_u64, 120, 240, 480].iter().enumerate() {
        let due_at = last_batch_at + hold;
        set_secs(&secs, due_at - 1);
        let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
            .await
            .unwrap();
        assert_eq!(
            outcome.claimed, 0,
            "cycle {cycle}: still held one second early"
        );
        assert!(sent_ids(&fanout).is_empty());
        assert_eq!(row_state(&db.pool, stuck.id).await.1, cycle as i32);

        set_secs(&secs, due_at + 1);
        let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
            .await
            .unwrap();
        assert_eq!(
            outcome.claimed, 1,
            "cycle {cycle}: claimed after its owed write"
        );
        assert_eq!(
            outcome.progressed, 1,
            "cycle {cycle}: only the owed write recorded"
        );
        assert_eq!(
            sent_ids(&fanout),
            vec![stuck.id],
            "cycle {cycle}: sent again"
        );
        assert_eq!(
            row_state(&db.pool, stuck.id).await,
            (
                "pending".to_owned(),
                (cycle + 1) as i32,
                "targeted".to_owned(),
                false
            ),
            "cycle {cycle}: attempts equal the set-asides stored so far"
        );
        last_batch_at = due_at + 1;
    }
    db.finish().await;
}

#[tokio::test]
async fn a_drain_loop_over_a_stuck_row_terminates() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let stuck = targeted(org, user, stream, 0);
    let mut behind = targeted(org, user, stream, 1);
    behind.id = Uuid::from_u128(stuck.id.as_u128() + 1);
    assert!(stuck.id < behind.id);
    insert(&db.pool, &stuck).await;
    insert(&db.pool, &behind).await;
    refuse_every_update_of(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();

    tokio::time::timeout(Duration::from_secs(10), async {
        while process_one_outbox_row(&db.pool, &router, &fanout)
            .await
            .unwrap()
            .progressed()
        {}
    })
    .await
    .expect("the drain loop over a stuck row terminates within 10 seconds");

    assert_eq!(
        sent_ids(&fanout),
        vec![stuck.id],
        "the stuck row was sent once and the loop stopped instead of spinning"
    );
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("pending".to_owned(), 0, "targeted".to_owned(), false)
    );
    assert_eq!(row_state(&db.pool, behind.id).await.0, "pending");
    db.finish().await;
}

#[tokio::test]
async fn a_database_outage_does_not_close_a_set_aside_row() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stuck = targeted(org, user, Uuid::now_v7(), 0);
    insert(&db.pool, &stuck).await;
    refuse_every_update_of(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);

    // Set the row aside on the real pool: the trigger refuses its outcome writes, so the
    // database itself refuses them (repeat 1, one attempt owed).
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(outcome.progressed, 0);
    assert_eq!(sent_ids(&fanout), vec![stuck.id]);

    // The database goes away: every batch now runs against a pool that cannot connect.
    // Drive more than ten holds' worth of batches past the fake clock. A connection
    // failure never refused this row, so it must not count toward closing it.
    let dead = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(200))
        .connect_lazy("postgres://postgres:postgres@127.0.0.1:1/outbox_outage")
        .unwrap();
    for step in 1..=15_u64 {
        set_secs(&secs, step * 601);
        let _ = process_outbox_batch_with(&dead, &router, &fanout, 100, &mut set_aside).await;
    }
    dead.close().await;
    assert!(
        sent_ids(&fanout).is_empty(),
        "nothing is sent while the database is unreachable"
    );
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("pending".to_owned(), 0, "targeted".to_owned(), false),
        "the outage stored nothing for the row"
    );

    // The database returns and the trigger is gone: the row is delivered, never failed.
    drop_refuse_every_update_of(&db.pool).await;
    set_secs(&secs, 15 * 601 + 601);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1, "the row is claimed after recovery");
    assert_eq!(sent_ids(&fanout), vec![stuck.id], "the row is delivered");
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("published".to_owned(), 1, "targeted".to_owned(), false),
        "the row ends published with its one owed attempt, never failed by the outage"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_maintenance_outage_does_not_close_a_set_aside_row() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stuck = targeted(org, user, Uuid::now_v7(), 0);
    insert(&db.pool, &stuck).await;
    refuse_every_update_of(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(
        sent_ids(&fanout),
        vec![stuck.id],
        "sent once before maintenance"
    );

    // Maintenance: the database stops accepting new connections (SQLSTATE 55000 at connect).
    let name = db.pool.connect_options().get_database().unwrap().to_owned();
    let admin = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*db.pool.connect_options()).clone().database("postgres"))
        .await
        .unwrap();
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "ALTER DATABASE \"{name}\" ALLOW_CONNECTIONS false"
    )))
    .execute(&admin)
    .await
    .unwrap();
    let options = (*db.pool.connect_options()).clone();
    let blocked = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(500))
        .connect_lazy_with(options);
    // The loop runs detached so the restore below runs even when a batch panics: the database
    // must not stay unreachable for the rest of the run, and only then is the panic resumed.
    let joined = tokio::spawn({
        let blocked = blocked.clone();
        let fanout = fanout.clone();
        let router = router.clone();
        let secs = Arc::clone(&secs);
        async move {
            for step in 1..=15_u64 {
                set_secs(&secs, step * 601);
                let _ = process_outbox_batch_with(&blocked, &router, &fanout, 100, &mut set_aside)
                    .await;
            }
            (set_aside, blocked)
        }
    })
    .await;
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "ALTER DATABASE \"{name}\" ALLOW_CONNECTIONS true"
    )))
    .execute(&admin)
    .await
    .unwrap();
    admin.close().await;
    let (mut set_aside, blocked) =
        joined.unwrap_or_else(|err| std::panic::resume_unwind(err.into_panic()));
    blocked.close().await;
    assert!(
        sent_ids(&fanout).is_empty(),
        "nothing is sent during maintenance"
    );

    drop_refuse_every_update_of(&db.pool).await;
    set_secs(&secs, 15 * 601 + 601);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1, "the row is claimed after recovery");
    assert_eq!(
        sent_ids(&fanout),
        vec![stuck.id],
        "sent once after recovery, twice in total"
    );
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("published".to_owned(), 1, "targeted".to_owned(), false),
        "a maintenance window must not close and fail the row"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_read_only_failover_during_owed_writes_does_not_close_a_set_aside_row() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stuck = targeted(org, user, Uuid::now_v7(), 0);
    insert(&db.pool, &stuck).await;
    // Set X aside with a row refusal (P0001): repeat 1, one attempt owed.
    refuse_every_update_of(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(outcome.progressed, 0);
    assert_eq!(sent_ids(&fanout), vec![stuck.id]);

    // Failover: every UPDATE of X is refused with SQLSTATE 25006 (SELECTs and the claim still
    // run; the trigger refuses this row's UPDATEs only). That is not a refusal of this row, so
    // no number of 25006 answers may close it or send it again.
    drop_refuse_every_update_of(&db.pool).await;
    refuse_every_update_read_only_of(&db.pool, stuck.id).await;
    for step in 1..=15_u64 {
        set_secs(&secs, step * 601);
        let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
            .await
            .unwrap();
        assert_eq!(
            outcome.claimed, 0,
            "step {step}: the owed write is not stored"
        );
        assert_eq!(outcome.progressed, 0, "step {step}");
        assert!(
            sent_ids(&fanout).is_empty(),
            "step {step}: X is not sent during the failover window"
        );
        assert_eq!(
            row_state(&db.pool, stuck.id).await,
            ("pending".to_owned(), 0, "targeted".to_owned(), false),
            "step {step}: nothing is stored for X"
        );
    }

    drop_refuse_every_update_read_only_of(&db.pool).await;
    set_secs(&secs, 15 * 601 + 601);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1, "the row is claimed after failover ends");
    assert_eq!(
        sent_ids(&fanout),
        vec![stuck.id],
        "sent again after recovery"
    );
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("published".to_owned(), 1, "targeted".to_owned(), false),
        "X is published with its one owed attempt, never failed by the failover"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_refused_owed_write_warns_even_after_a_non_refusal_failure_warned() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let x = targeted(org, user, Uuid::now_v7(), 0);
    insert(&db.pool, &x).await;
    // X is set aside by a non-refusal (25006): repeat 1, one attempt owed, nothing warned yet.
    refuse_every_update_read_only_of(&db.pool, x.id).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(outcome.progressed, 0, "the outcome write was refused");
    assert_eq!(sent_ids(&fanout), vec![x.id]);

    let owed_warns = |sink: &LogSink| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .filter(|line| {
                line.contains("WARN")
                    && line.contains("storing an owed outbox attempt failed")
                    && line.contains(&x.id.to_string())
            })
            .count()
    };
    let (dispatch, sink, _second_dispatch) = log_dispatches();

    // The owed write fails with 25006, which is not a refusal: the first failure since the
    // set-aside warns.
    set_secs(&secs, 61);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .with_subscriber(dispatch.clone())
        .await
        .unwrap();
    assert_eq!(outcome.progressed, 0, "the owed write was refused");
    assert_eq!(owed_warns(&sink), 1, "the first owed failure warns");

    // The trigger becomes a refusal (P0001): the refused owed write warns whatever the flag
    // says, even though the 25006 failure already warned for this entry.
    drop_refuse_every_update_read_only_of(&db.pool).await;
    refuse_every_update_of(&db.pool, x.id).await;
    set_secs(&secs, 122);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .with_subscriber(dispatch.clone())
        .await
        .unwrap();
    assert_eq!(outcome.progressed, 0, "the owed write was refused again");
    assert_eq!(
        owed_warns(&sink),
        2,
        "a refusal warns on every failed owed write"
    );

    // The refusal moved X to repeat 2 (its doubled hold is 120 s) and counts as progress, so
    // the next non-refusal failure warns again, and the one after it does not.
    drop_refuse_every_update_of(&db.pool).await;
    refuse_every_update_read_only_of(&db.pool, x.id).await;
    set_secs(&secs, 243);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .with_subscriber(dispatch.clone())
        .await
        .unwrap();
    assert_eq!(
        outcome.progressed, 0,
        "the owed write was refused once more"
    );
    assert_eq!(
        owed_warns(&sink),
        3,
        "the refusal re-armed the warning: the next non-refusal failure warns"
    );

    set_secs(&secs, 364);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .with_subscriber(dispatch.clone())
        .await
        .unwrap();
    assert_eq!(outcome.progressed, 0);
    assert_eq!(
        owed_warns(&sink),
        3,
        "a third non-refusal failure adds no WARN line"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_read_only_outcome_failure_counts_each_send_without_closing_the_row() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stuck = targeted(org, user, Uuid::now_v7(), 0);
    insert(&db.pool, &stuck).await;
    // Outcome writes fail with 25006; owed writes land while attempts stay below 10, so every
    // resend reaches the abandon path as a non-refusal on an already held row.
    refuse_outcome_updates_read_only_of(&db.pool, stuck.id).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
    let (dispatch, sink, _second_dispatch) = log_dispatches();

    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .with_subscriber(dispatch.clone())
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(outcome.progressed, 0, "the first outcome write was refused");
    assert_eq!(sent_ids(&fanout), vec![stuck.id], "first send");
    assert_eq!(row_state(&db.pool, stuck.id).await.1, 0);

    // Each resend: the owed attempt of the previous send is stored first, then X is sent and
    // its outcome fails as a non-refusal, which owes one more attempt without advancing the
    // repeat that closes the row. The hold therefore stays at the 60 s of repeat 1.
    let mut last_batch_at = 0_u64;
    for cycle in 1..=9_u32 {
        let due_at = last_batch_at + 60;
        set_secs(&secs, due_at + 1);
        let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
            .with_subscriber(dispatch.clone())
            .await
            .unwrap();
        assert_eq!(
            outcome.claimed, 1,
            "cycle {cycle}: claimed after the owed write"
        );
        assert_eq!(
            outcome.progressed, 1,
            "cycle {cycle}: only the owed write recorded"
        );
        assert_eq!(sent_ids(&fanout), vec![stuck.id], "cycle {cycle}: resent");
        assert_eq!(
            row_state(&db.pool, stuck.id).await,
            (
                "pending".to_owned(),
                cycle as i32,
                "targeted".to_owned(),
                false
            ),
            "cycle {cycle}: attempts stored equal the counted sends so far"
        );
        last_batch_at = due_at + 1;
    }
    // Ten sends counted (nine stored, one still owed), still pending, and never closed: a
    // closed row would not have been resent above and would have been logged at the close.
    let lines = sink.0.lock().unwrap().clone();
    assert!(
        !lines.iter().any(|line| line.contains("ERROR")
            && line.contains("outbox row closed")
            && line.contains(&stuck.id.to_string())),
        "the row is not closed by non-refusals: {lines:?}"
    );

    // With the trigger gone the last owed attempt lands and the database limit fails the row:
    // attempts reach MAX_OUTBOX_ATTEMPTS in the owed write itself, with no send and no close.
    drop_refuse_outcome_updates_read_only_of(&db.pool).await;
    set_secs(&secs, last_batch_at + 61);
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .with_subscriber(dispatch.clone())
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 0, "the failed row is not claimed");
    assert_eq!(outcome.progressed, 1, "the last owed attempt is stored");
    assert!(
        sent_ids(&fanout).is_empty(),
        "the failed row is not sent again"
    );
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("failed".to_owned(), 10, "targeted".to_owned(), false),
        "the database attempt limit fails the row"
    );
    let lines = sink.0.lock().unwrap().clone();
    assert!(
        !lines.iter().any(|line| line.contains("ERROR")
            && line.contains("outbox row closed")
            && line.contains(&stuck.id.to_string())),
        "the row failed by the limit, not by closing: {lines:?}"
    );
    db.finish().await;
}

#[tokio::test]
async fn one_batch_with_many_due_rows_stops_after_a_connection_failure() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let mut rows = Vec::new();
    for seq in 0..20_usize {
        rows.push(targeted(org, user, stream, seq));
    }
    for row in &rows {
        insert(&db.pool, row).await;
    }
    let ids: Vec<Uuid> = rows.iter().map(|row| row.id).collect();
    refuse_every_update_of_many(&db.pool, &ids).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);

    // One batch sets aside only its first row (the aborted publish ends the batch), so run
    // batches until every row is held: twenty sends, nothing recorded.
    for _ in 0..20 {
        let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
            .await
            .unwrap();
        assert_eq!(
            outcome.progressed, 0,
            "no outcome write lands while refused"
        );
    }
    assert_eq!(sent_ids(&fanout).len(), 20, "each row was sent once");

    // All twenty holds pass at once against a pool that cannot connect. The batch must stop
    // at the first connection failure instead of paying the acquire timeout per due row.
    set_secs(&secs, 61);
    let dead = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(300))
        .connect_lazy("postgres://postgres:postgres@127.0.0.1:1/outbox_outage")
        .unwrap();
    let returned = tokio::time::timeout(
        Duration::from_secs(3),
        process_outbox_batch_with(&dead, &router, &fanout, 100, &mut set_aside),
    )
    .await;
    dead.close().await;
    assert!(
        matches!(returned, Ok(Err(_))),
        "one batch returns within 3 seconds instead of trying every due row, with the error from opening its transaction on the dead pool"
    );
    assert!(
        sent_ids(&fanout).is_empty(),
        "nothing is sent without a database"
    );
    for id in &ids {
        assert_eq!(
            row_state(&db.pool, *id).await,
            ("pending".to_owned(), 0, "targeted".to_owned(), false),
            "the outage stored nothing for {id}"
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn a_non_refusal_on_one_owed_row_leaves_the_other_unclaimed_in_that_batch() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let x = targeted(org, user, stream, 0);
    let mut y = targeted(org, user, stream, 1);
    y.id = Uuid::from_u128(x.id.as_u128() + 1);
    assert!(x.id < y.id);
    insert(&db.pool, &x).await;
    insert(&db.pool, &y).await;
    // Set both rows aside with a row refusal (P0001): repeat 1, one attempt owed each.
    refuse_every_update_of_many(&db.pool, &[x.id, y.id]).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);

    // One batch sets aside only its first row (the aborted publish ends the batch), so two
    // batches hold both rows: two sends, nothing recorded.
    for expected_claimed in [2, 1] {
        let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
            .await
            .unwrap();
        assert_eq!(
            outcome.claimed, expected_claimed,
            "the batch claims the rows still pending and stops at the first refused publish"
        );
        assert_eq!(
            outcome.progressed, 0,
            "no outcome write lands while refused"
        );
    }
    assert_eq!(sent_ids(&fanout).len(), 2, "each row was sent once");

    // Failover: every UPDATE of X and Y is refused with SQLSTATE 25006 (SELECTs and the claim
    // still run; the trigger refuses these rows' UPDATEs only), which is not a refusal of
    // either row. Both holds pass at once.
    drop_refuse_every_update_of_many(&db.pool).await;
    refuse_every_update_read_only_of_many(&db.pool, &[x.id, y.id]).await;
    set_secs(&secs, 61);
    let (dispatch, sink, _second_dispatch) = log_dispatches();
    let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .with_subscriber(dispatch.clone())
        .await
        .unwrap();

    // The owed loop tries one row, its write fails without a refusal, and the batch stops. The
    // other row still owes its attempt, so it must not be claimed and sent in this batch either.
    assert_eq!(
        outcome.claimed, 0,
        "neither row is claimed: the untried one is still owed its attempt"
    );
    assert!(
        sent_ids(&fanout).is_empty(),
        "nothing is sent in the batch that stopped at the failed owed write"
    );
    assert_eq!(
        row_state(&db.pool, x.id).await,
        ("pending".to_owned(), 0, "targeted".to_owned(), false),
        "nothing is stored for X"
    );
    assert_eq!(
        row_state(&db.pool, y.id).await,
        ("pending".to_owned(), 0, "targeted".to_owned(), false),
        "nothing is stored for Y"
    );
    let owed_failures = sink
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|line| {
            line.contains("WARN") && line.contains("storing an owed outbox attempt failed")
        })
        .count();
    assert_eq!(
        owed_failures, 1,
        "the batch stopped at the first failed owed write: only one row's write was tried"
    );
    drop_refuse_every_update_read_only_of_many(&db.pool).await;
    db.finish().await;
}

#[tokio::test]
async fn one_batch_with_many_due_closing_rows_stops_after_a_connection_failure() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let mut rows = Vec::new();
    for seq in 0..20_usize {
        rows.push(targeted(org, user, stream, seq));
    }
    for row in &rows {
        insert(&db.pool, row).await;
    }
    let ids: Vec<Uuid> = rows.iter().map(|row| row.id).collect();
    refuse_every_update_of_many(&db.pool, &ids).await;
    let fanout = RecordingFanout::default();
    let router = OutboxRouter::new();
    let (clock, secs) = fake_clock();
    let mut set_aside =
        SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);

    // One batch sets aside only its first row (the aborted publish ends the batch), so run
    // batches until every row is held: twenty sends, nothing recorded.
    for _ in 0..20 {
        let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
            .await
            .unwrap();
        assert_eq!(
            outcome.progressed, 0,
            "no outcome write lands while refused"
        );
    }
    assert_eq!(sent_ids(&fanout).len(), 20, "each row was sent once");

    // Nine refused owed writes each: the first set-aside plus these nine make ten repeats,
    // which closes every row. A refusal does not stop the owed loop, so every batch moves all
    // twenty rows one repeat, along the same doubling holds as the single-row test.
    let mut last_batch_at = 0_u64;
    for hold in [60_u64, 120, 240, 480, 600, 600, 600, 600, 600] {
        set_secs(&secs, last_batch_at + hold + 1);
        let outcome = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
            .await
            .unwrap();
        assert_eq!(outcome.progressed, 0, "no owed write lands while refused");
        assert!(
            sent_ids(&fanout).is_empty(),
            "a held or closed row is never sent again"
        );
        last_batch_at += hold + 1;
    }

    // All twenty rows are now closed with their closing writes due at once, against a pool
    // that cannot connect. The batch must stop at the first connection failure instead of
    // paying the acquire timeout once per closed row.
    set_secs(&secs, last_batch_at + 601);
    let dead = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(300))
        .connect_lazy("postgres://postgres:postgres@127.0.0.1:1/outbox_outage")
        .unwrap();
    let returned = tokio::time::timeout(
        Duration::from_secs(3),
        process_outbox_batch_with(&dead, &router, &fanout, 100, &mut set_aside),
    )
    .await;
    dead.close().await;
    assert!(
        matches!(returned, Ok(Err(_))),
        "one batch returns within 3 seconds instead of trying every due closing row, with the error from opening its transaction on the dead pool"
    );
    assert!(
        sent_ids(&fanout).is_empty(),
        "nothing is sent without a database"
    );
    for id in &ids {
        assert_eq!(
            row_state(&db.pool, *id).await,
            ("pending".to_owned(), 0, "targeted".to_owned(), false),
            "the outage stored nothing for {id}"
        );
    }
    db.finish().await;
}
