//! Batched outbox commits (W3-15): the dispatcher claims up to 100 rows in one transaction and
//! commits once. Every row is still delivered at least once and in id order, a failing row is
//! retried alone, and a panic or a crash before the commit leaves every row of the batch pending,
//! so the next batch delivers them again.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use achilles_db::BoxFuture;
use achilles_db::outbox::{
    ClaimedOutboxRow, Delivery, DeliveryMode, NewOutboxEvent, OutboxAggregateHandler, OutboxError,
    OutboxRouter, process_outbox_batch,
};
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::{RecordingFanout, WidgetHandler, event, insert, retry_backoff_secs, widget_router};

/// Panics inside `deliveries`, like a handler with a bug.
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

/// Read-only like the production handlers. A row marked `nosql` skips its savepoint, as a
/// principal revocation does; on the row marked `probe` it records how many subtransaction ids
/// its own session holds at that moment.
struct SubxactProbe(Arc<Mutex<Option<(i32, bool)>>>);

impl OutboxAggregateHandler for SubxactProbe {
    fn aggregate_type(&self) -> &'static str {
        "probe_widget"
    }

    fn in_savepoint(&self, row: &ClaimedOutboxRow) -> bool {
        row.payload["nosql"] != json!(true)
    }

    fn deliveries<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move {
            if row.payload["probe"] == json!(true) {
                let seen: (i32, bool) = sqlx::query_as(
                    "SELECT s.subxact_count, s.subxact_overflowed \
                     FROM pg_stat_get_backend_subxact(( \
                         SELECT b FROM pg_stat_get_backend_idset() b \
                         WHERE pg_stat_get_backend_pid(b) = pg_backend_pid())) s",
                )
                .fetch_one(&mut *conn)
                .await?;
                *self.0.lock().unwrap() = Some(seen);
            }
            Ok(Vec::new())
        })
    }
}

/// Runs a real (failing) query on the marked row, like a handler that touched SQL where it
/// must not: without a savepoint the error aborts the batch transaction after the rows before
/// it were already published, so the retry publishes them again. Rows marked `nosql` opt out
/// of the savepoint and run no SQL, as a principal revocation does; the SQL-error row is not
/// marked, so it keeps the savepoint that contains its error.
struct RealSqlErrorHandler;

impl OutboxAggregateHandler for RealSqlErrorHandler {
    fn aggregate_type(&self) -> &'static str {
        "sqlerror_widget"
    }

    fn in_savepoint(&self, row: &ClaimedOutboxRow) -> bool {
        row.payload["nosql"] != json!(true)
    }

    fn deliveries<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move {
            if row.payload["sql_error"] == json!(true) {
                sqlx::query("SELECT * FROM table_that_does_not_exist")
                    .execute(&mut *conn)
                    .await?;
                return Ok(Vec::new());
            }
            match row.payload.get("user") {
                Some(user) => Ok(vec![Delivery {
                    org_id: row.org_id.unwrap(),
                    user_id: serde_json::from_value(user.clone()).unwrap(),
                    data: row.payload.clone(),
                }]),
                None => Ok(Vec::new()),
            }
        })
    }
}

/// Sends its backend pid, then never finishes: the dispatcher is stuck mid-batch until the test
/// kills the session, as a crash of the server process would.
struct StallingHandler(Mutex<Option<mpsc::Sender<i32>>>);

impl OutboxAggregateHandler for StallingHandler {
    fn aggregate_type(&self) -> &'static str {
        "stalling_widget"
    }

    fn deliveries<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        _row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move {
            let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
                .fetch_one(&mut *conn)
                .await?;
            let sender = self.0.lock().unwrap().take();
            if let Some(sender) = sender {
                sender.send(pid).await.unwrap();
            }
            std::future::pending().await
        })
    }
}

/// The same aggregate type after the restart: sends the row to the user in its payload.
struct CalmHandler;

impl OutboxAggregateHandler for CalmHandler {
    fn aggregate_type(&self) -> &'static str {
        "stalling_widget"
    }

    fn deliveries<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move {
            let user_id: Uuid = serde_json::from_value(row.payload["user"].clone()).unwrap();
            Ok(vec![Delivery {
                org_id: row.org_id.unwrap(),
                user_id,
                data: row.payload.clone(),
            }])
        })
    }
}

pub(crate) fn targeted(org: Uuid, user: Uuid, stream: Uuid, seq: usize) -> NewOutboxEvent {
    let mut ev = event(
        DeliveryMode::Targeted,
        "widget",
        org,
        Some((org, user)),
        json!({ "seq": seq }),
    );
    ev.aggregate_id = stream;
    ev
}

/// `(status, attempts, delivery_mode, a retry is scheduled)` of one outbox row. A retry sets
/// `available_at` to the failure time plus the backoff, so it is always after `created_at`;
/// comparing with `now()` instead fails once a loaded machine takes longer than the first 1 s
/// backoff.
async fn retry_state(pool: &PgPool, id: Uuid) -> (String, i32, String, bool) {
    sqlx::query_as(
        "SELECT status, attempts, delivery_mode, available_at > created_at \
         FROM outbox_events WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

pub(crate) fn sent_ids(fanout: &RecordingFanout) -> Vec<Uuid> {
    fanout.take().into_iter().map(|(_, _, e)| e.id).collect()
}

async fn drain(pool: &PgPool, router: &OutboxRouter, fanout: &RecordingFanout) {
    while process_outbox_batch(pool, router, fanout, 100)
        .await
        .unwrap()
        .progressed()
    {}
}

async fn distinct_published_at(pool: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT count(DISTINCT published_at) FROM outbox_events WHERE status = 'published'",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn a_burst_is_delivered_once_each_in_id_order_with_one_commit_per_batch() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let streams = [Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7()];
    let mut ids = Vec::new();
    for seq in 0..250 {
        let ev = targeted(org, user, streams[seq % 3], seq);
        insert(&db.pool, &ev).await;
        ids.push(ev.id);
    }
    let fanout = RecordingFanout::default();

    drain(&db.pool, &OutboxRouter::new(), &fanout).await;

    // The whole sequence matches, so each stream kept its order and no row was sent twice.
    assert_eq!(sent_ids(&fanout), ids);
    let published: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox_events WHERE status = 'published'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(published, 250);
    // `published_at` is `now()`, the start of the claiming transaction: 250 rows in batches of 100
    // took three transactions, where one commit per row took 250.
    assert_eq!(distinct_published_at(&db.pool).await, 3);
    db.finish().await;
}

#[tokio::test]
async fn a_failing_row_mid_batch_is_retried_alone_and_the_rest_of_the_batch_commits() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let before = targeted(org, user, stream, 0);
    insert(&db.pool, &before).await;
    let failing = event(
        DeliveryMode::Aggregate,
        "widget",
        org,
        None,
        json!({ "fail": true }),
    );
    insert(&db.pool, &failing).await;
    let after = targeted(org, user, stream, 2);
    insert(&db.pool, &after).await;
    let fanout = RecordingFanout::default();

    let outcome = process_outbox_batch(&db.pool, &widget_router(), &fanout, 100)
        .await
        .unwrap();

    assert_eq!(outcome.claimed, 3);
    assert_eq!(sent_ids(&fanout), vec![before.id, after.id]);
    assert_eq!(retry_state(&db.pool, before.id).await.0, "published");
    assert_eq!(retry_state(&db.pool, after.id).await.0, "published");
    assert_eq!(
        retry_state(&db.pool, failing.id).await,
        ("pending".to_owned(), 1, "aggregate".to_owned(), true)
    );
    assert_eq!(distinct_published_at(&db.pool).await, 1);
    db.finish().await;
}

#[tokio::test]
async fn a_sql_error_mid_batch_publishes_the_ordinary_rows_once_each() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let before = targeted(org, user, stream, 0);
    insert(&db.pool, &before).await;
    // A no-SQL row of the same handler, ahead of the SQL error: published without a savepoint.
    let middle = event(
        DeliveryMode::Aggregate,
        "sqlerror_widget",
        org,
        None,
        json!({ "nosql": true, "user": user }),
    );
    insert(&db.pool, &middle).await;
    let failing = event(
        DeliveryMode::Aggregate,
        "sqlerror_widget",
        org,
        None,
        json!({ "sql_error": true }),
    );
    insert(&db.pool, &failing).await;
    let after = targeted(org, user, stream, 3);
    insert(&db.pool, &after).await;
    let router = OutboxRouter::new()
        .register(Arc::new(RealSqlErrorHandler))
        .unwrap();
    let fanout = RecordingFanout::default();

    // Two attempts: the first meets the SQL error, the ordinary rows must still go out once.
    for _ in 0..2 {
        process_outbox_batch(&db.pool, &router, &fanout, 100)
            .await
            .unwrap();
    }

    assert_eq!(sent_ids(&fanout), vec![before.id, middle.id, after.id]);
    assert_eq!(retry_state(&db.pool, before.id).await.0, "published");
    assert_eq!(retry_state(&db.pool, middle.id).await.0, "published");
    assert_eq!(retry_state(&db.pool, after.id).await.0, "published");
    assert_eq!(
        retry_state(&db.pool, failing.id).await,
        ("pending".to_owned(), 1, "aggregate".to_owned(), true)
    );
    db.finish().await;
}

#[tokio::test]
async fn a_panic_mid_batch_leaves_the_batch_pending_and_the_next_batch_redelivers_it() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let before = targeted(org, user, stream, 0);
    insert(&db.pool, &before).await;
    let panicking = event(
        DeliveryMode::Aggregate,
        "panic_widget",
        org,
        None,
        json!({}),
    );
    insert(&db.pool, &panicking).await;
    let after = targeted(org, user, stream, 2);
    insert(&db.pool, &after).await;
    let router = OutboxRouter::new()
        .register(Arc::new(PanickingHandler))
        .unwrap();
    let fanout = RecordingFanout::default();

    let outcome = process_outbox_batch(&db.pool, &router, &fanout, 100)
        .await
        .unwrap();

    assert_eq!(outcome.claimed, 3);
    assert_eq!(sent_ids(&fanout), vec![before.id]);
    assert_eq!(
        retry_state(&db.pool, before.id).await,
        ("pending".to_owned(), 0, "targeted".to_owned(), false)
    );
    assert_eq!(
        retry_state(&db.pool, panicking.id).await,
        ("pending".to_owned(), 1, "aggregate".to_owned(), true)
    );
    assert_eq!(
        retry_state(&db.pool, after.id).await,
        ("pending".to_owned(), 0, "targeted".to_owned(), false)
    );

    // The retry is due 1 s after the panic; a loaded machine can pass that before `drain`. Then
    // the poison row panics again and its dropped batch resends `before`, which the at-least-once
    // contract allows. Holding it back leaves exactly one redelivery of the dropped batch to check.
    sqlx::query("UPDATE outbox_events SET available_at = now() + interval '1 hour' WHERE id = $1")
        .bind(panicking.id)
        .execute(&db.pool)
        .await
        .unwrap();

    drain(&db.pool, &router, &fanout).await;

    // `before` reaches its user a second time; the stream's order holds.
    assert_eq!(sent_ids(&fanout), vec![before.id, after.id]);
    assert_eq!(retry_state(&db.pool, before.id).await.0, "published");
    assert_eq!(retry_state(&db.pool, after.id).await.0, "published");
    // `drain` never claimed the poison row again.
    assert_eq!(
        retry_state(&db.pool, panicking.id).await,
        ("pending".to_owned(), 1, "aggregate".to_owned(), true)
    );
    db.finish().await;
}

#[tokio::test]
async fn a_crash_mid_batch_leaves_the_batch_pending_and_a_restart_redelivers_it() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let before = targeted(org, user, stream, 0);
    insert(&db.pool, &before).await;
    let mut stalling = event(
        DeliveryMode::Aggregate,
        "stalling_widget",
        org,
        None,
        json!({ "user": user }),
    );
    stalling.aggregate_id = stream;
    insert(&db.pool, &stalling).await;
    let after = targeted(org, user, stream, 2);
    insert(&db.pool, &after).await;
    let (pid_tx, mut pid_rx) = mpsc::channel(1);
    let router = Arc::new(
        OutboxRouter::new()
            .register(Arc::new(StallingHandler(Mutex::new(Some(pid_tx)))))
            .unwrap(),
    );
    let fanout = RecordingFanout::default();
    let task = {
        let (pool, router, fanout) = (db.pool.clone(), Arc::clone(&router), fanout.clone());
        tokio::spawn(async move { process_outbox_batch(&pool, &router, &fanout, 100).await })
    };

    let pid = tokio::time::timeout(Duration::from_secs(5), pid_rx.recv())
        .await
        .expect("the dispatcher reached the stalling row")
        .unwrap();
    assert_eq!(sent_ids(&fanout), vec![before.id]);
    // The crash: the session dies before the batch commits, then the process goes away.
    let terminated: bool = sqlx::query_scalar("SELECT pg_terminate_backend($1)")
        .bind(pid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert!(terminated);
    task.abort();
    let _ = task.await;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let alive: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = $1)")
                .bind(pid)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        if !alive {
            break;
        }
        assert!(Instant::now() < deadline, "the killed session went away");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    for id in [before.id, stalling.id, after.id] {
        assert_eq!(retry_state(&db.pool, id).await.0, "pending");
        assert_eq!(retry_state(&db.pool, id).await.1, 0);
    }

    let restarted = OutboxRouter::new().register(Arc::new(CalmHandler)).unwrap();
    drain(&db.pool, &restarted, &fanout).await;

    // Every row arrives after the restart, in the stream's order; `before` arrives twice in all.
    assert_eq!(sent_ids(&fanout), vec![before.id, stalling.id, after.id]);
    for id in [before.id, stalling.id, after.id] {
        assert_eq!(retry_state(&db.pool, id).await.0, "published");
    }
    db.finish().await;
}

#[tokio::test]
async fn a_batch_of_read_only_handlers_takes_no_subtransaction_ids() {
    assert_no_subtransaction_ids(json!({})).await;
}

#[tokio::test]
async fn a_batch_without_savepoints_takes_no_subtransaction_ids() {
    assert_no_subtransaction_ids(json!({ "nosql": true })).await;
}

/// Runs 100 rows that carry `marks` through the probe handler; the last one is the probe.
async fn assert_no_subtransaction_ids(marks: serde_json::Value) {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    for seq in 0..100 {
        let mut payload = marks.clone();
        payload["probe"] = json!(seq == 99);
        let ev = event(DeliveryMode::Aggregate, "probe_widget", org, None, payload);
        insert(&db.pool, &ev).await;
    }
    let seen = Arc::new(Mutex::new(None));
    let router = OutboxRouter::new()
        .register(Arc::new(SubxactProbe(Arc::clone(&seen))))
        .unwrap();

    let outcome = process_outbox_batch(&db.pool, &router, &RecordingFanout::default(), 100)
        .await
        .unwrap();

    assert_eq!(outcome.claimed, 100);
    // 99 rows were already marked published in this transaction when the last one ran. A
    // subtransaction id per row would overflow PostgreSQL's 64-entry cache and slow the snapshots
    // of every other session until the batch commits.
    assert_eq!(*seen.lock().unwrap(), Some((0, false)));
    db.finish().await;
}

#[tokio::test]
async fn a_panic_keeps_the_retries_recorded_earlier_in_the_batch() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    let failing = event(
        DeliveryMode::Aggregate,
        "widget",
        org,
        None,
        json!({ "fail": true }),
    );
    insert(&db.pool, &failing).await;
    let panicking = event(
        DeliveryMode::Aggregate,
        "panic_widget",
        org,
        None,
        json!({}),
    );
    insert(&db.pool, &panicking).await;
    let router = OutboxRouter::new()
        .register(Arc::new(WidgetHandler))
        .unwrap()
        .register(Arc::new(PanickingHandler))
        .unwrap();

    process_outbox_batch(&db.pool, &router, &RecordingFanout::default(), 100)
        .await
        .unwrap();

    for id in [failing.id, panicking.id] {
        assert_eq!(
            retry_state(&db.pool, id).await,
            ("pending".to_owned(), 1, "aggregate".to_owned(), true)
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn a_row_that_always_breaks_the_batch_is_retried_and_the_rows_behind_it_go_out() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let stream = Uuid::now_v7();
    let poison = targeted(org, user, stream, 0);
    insert(&db.pool, &poison).await;
    let behind = targeted(org, user, stream, 1);
    insert(&db.pool, &behind).await;
    // Every attempt to mark the poison row published fails, and the error aborts the batch.
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION refuse_publish() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN RAISE EXCEPTION 'refused'; END $$; \
         CREATE TRIGGER refuse_publish BEFORE UPDATE ON outbox_events FOR EACH ROW \
         WHEN (NEW.status = 'published' AND OLD.id = '{}') EXECUTE FUNCTION refuse_publish();",
        poison.id
    )))
    .execute(&db.pool)
    .await
    .unwrap();
    let fanout = RecordingFanout::default();

    let outcome = process_outbox_batch(&db.pool, &OutboxRouter::new(), &fanout, 100)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 2);
    assert_eq!(retry_backoff_secs(&db.pool, poison.id).await, 1.0);
    // The retry is due 1 s after the abort; a loaded machine can pass that before `drain`, and
    // the poison row is then claimed again and sent a second time, which the at-least-once
    // contract allows. Loosening the send assertion would give up the stream-order proof the
    // name promises, so the retry is held back instead: `drain` claims only the row behind.
    sqlx::query("UPDATE outbox_events SET available_at = now() + interval '1 hour' WHERE id = $1")
        .bind(poison.id)
        .execute(&db.pool)
        .await
        .unwrap();

    drain(&db.pool, &OutboxRouter::new(), &fanout).await;

    assert_eq!(sent_ids(&fanout), vec![poison.id, behind.id]);
    let (status, attempts, mode, _) = retry_state(&db.pool, poison.id).await;
    assert_eq!(
        (status.as_str(), attempts, mode.as_str()),
        ("pending", 1, "targeted")
    );
    assert_eq!(retry_state(&db.pool, behind.id).await.0, "published");
    db.finish().await;
}

#[tokio::test]
async fn a_panic_keeps_a_fail_closed_mark_made_earlier_in_the_batch() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    let unroutable = event(
        DeliveryMode::Aggregate,
        "no_such_widget",
        org,
        None,
        json!({}),
    );
    insert(&db.pool, &unroutable).await;
    let panicking = event(
        DeliveryMode::Aggregate,
        "panic_widget",
        org,
        None,
        json!({}),
    );
    insert(&db.pool, &panicking).await;
    let router = OutboxRouter::new()
        .register(Arc::new(PanickingHandler))
        .unwrap();

    process_outbox_batch(&db.pool, &router, &RecordingFanout::default(), 100)
        .await
        .unwrap();

    assert_eq!(
        retry_state(&db.pool, unroutable.id).await,
        ("failed".to_owned(), 1, "aggregate".to_owned(), false)
    );
    assert_eq!(
        retry_state(&db.pool, panicking.id).await,
        ("pending".to_owned(), 1, "aggregate".to_owned(), true)
    );
    db.finish().await;
}
