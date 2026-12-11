//! Two dispatchers at once: dispatcher A rolls its batch back (a panic on the last row) and only
//! then records the batch's outcomes outside the rolled-back transaction. Those late writes must
//! not overwrite what dispatcher B settled in between: a row B published stays published with its
//! attempts and timestamps untouched, and a row B retried keeps B's attempts and availability.
//!
//! The interleave is deterministic, with no sleeps that only make a race likely. A trigger on W
//! (the first row) blocks A's late write of W on an advisory lock the test holds, after A's
//! in-transaction write of W has already passed the gate: a sequence is not rolled back, so that
//! write is call 1 and the late write is call 2. While A is blocked, that write holds W's row
//! lock, so B's `SKIP LOCKED` claim passes W and takes X. The test then lets A finish.

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_db::BoxFuture;
use achilles_db::outbox::{
    BatchOutcome, ClaimedOutboxRow, Delivery, DeliveryMode, NewOutboxEvent, OutboxAggregateHandler,
    OutboxError, OutboxRouter, SetAside, process_outbox_batch, process_outbox_batch_with,
};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::outbox_batch::sent_ids;
use crate::pg::TestDb;
use crate::{RecordingFanout, event, insert, widget_router};

/// The advisory lock the test holds and A's late write of W waits on.
const ADVISORY_CLASS_ID: i32 = 746_001;
const ADVISORY_OBJ_ID: i32 = 346_001;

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

/// Dispatcher B's handler: always delivers to the user in the payload, whatever the payload says
/// about failing under dispatcher A's handler.
struct DeliverToUserHandler(&'static str);

impl OutboxAggregateHandler for DeliverToUserHandler {
    fn aggregate_type(&self) -> &'static str {
        self.0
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

/// One row's settled state, timestamps as epoch milliseconds so equality needs no clock type.
#[derive(Clone, Debug, PartialEq)]
struct Snapshot {
    status: String,
    attempts: i32,
    available_at_ms: i64,
    published_at_ms: Option<i64>,
    updated_at_ms: i64,
}

async fn snapshot(pool: &PgPool, id: Uuid) -> Snapshot {
    let (status, attempts, available_at_ms, published_at_ms, updated_at_ms): (
        String,
        i32,
        i64,
        Option<i64>,
        i64,
    ) = sqlx::query_as(
        "SELECT status, attempts, \
                trunc(extract(epoch FROM available_at) * 1000)::bigint, \
                trunc(extract(epoch FROM published_at) * 1000)::bigint, \
                trunc(extract(epoch FROM updated_at) * 1000)::bigint \
         FROM outbox_events WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    Snapshot {
        status,
        attempts,
        available_at_ms,
        published_at_ms,
        updated_at_ms,
    }
}

/// Blocks the second UPDATE of W (dispatcher A's late write, after the rollback) on the advisory
/// lock the test holds. A's in-transaction write of W is gate call 1 and passes.
async fn gate_w(pool: &PgPool, w: Uuid) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE SEQUENCE outbox_gate_seq; \
         CREATE FUNCTION outbox_gate() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN \
           IF nextval('outbox_gate_seq') = 2 THEN \
             PERFORM pg_advisory_xact_lock_shared({}, {}); \
           END IF; \
           RETURN NEW; \
         END $$; \
         CREATE TRIGGER outbox_gate BEFORE UPDATE ON outbox_events FOR EACH ROW \
         WHEN (OLD.id = '{}') EXECUTE FUNCTION outbox_gate();",
        ADVISORY_CLASS_ID, ADVISORY_OBJ_ID, w
    )))
    .execute(pool)
    .await
    .unwrap();
}

async fn advisory_lock(conn: &mut PgConnection) {
    let sql = format!(
        "SELECT pg_advisory_lock({}, {})",
        ADVISORY_CLASS_ID, ADVISORY_OBJ_ID
    );
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .execute(&mut *conn)
        .await
        .unwrap();
}

async fn advisory_unlock(conn: &mut PgConnection) {
    let sql = format!(
        "SELECT pg_advisory_unlock({}, {})",
        ADVISORY_CLASS_ID, ADVISORY_OBJ_ID
    );
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .execute(&mut *conn)
        .await
        .unwrap();
}

/// Waits until dispatcher A is queued on the advisory lock, or the deadline fails the scenario.
/// Other test binaries wait on advisory locks cluster-wide, so the poll is scoped to this
/// database and this lock.
async fn wait_until_a_is_blocked(conn: &mut PgConnection) -> bool {
    let sql = format!(
        "SELECT EXISTS (SELECT 1 FROM pg_locks \
         WHERE locktype = 'advisory' AND NOT granted \
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) \
           AND classid = {} AND objid = {})",
        ADVISORY_CLASS_ID, ADVISORY_OBJ_ID
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let waiting: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.clone()))
            .fetch_one(&mut *conn)
            .await
            .unwrap();
        if waiting {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// What settles X while dispatcher A is blocked on W: dispatcher B publishing it, or (case 4)
/// the test session setting its attempts and availability the way B's later retries would.
enum WhileBlocked {
    PublishWith(OutboxRouter, RecordingFanout),
    BumpAttempts,
}

/// Everything a scenario observed, captured before the gate opened where the interleave matters,
/// so no assertion runs while A is still blocked.
struct Scenario {
    db: TestDb,
    set_aside: SetAside,
    a_claimed: BatchOutcome,
    blocked: bool,
    b_claimed: Option<BatchOutcome>,
    x_before_a_finished: Option<Snapshot>,
    x_test_set_available_at_ms: Option<i64>,
    w_final: Snapshot,
    x_final: Snapshot,
    z_final: Snapshot,
}

/// Runs dispatcher A over W, X, Z until its late write of W blocks on the gate, settles X as
/// `while_blocked` says, then opens the gate and lets A record W, X and Z outside its batch.
async fn run_scenario(
    w: NewOutboxEvent,
    x: NewOutboxEvent,
    z: NewOutboxEvent,
    router_a: OutboxRouter,
    x_attempts_preset: Option<i32>,
    while_blocked: WhileBlocked,
) -> Scenario {
    let db = TestDb::new().await;
    let (w_id, x_id, z_id) = (w.id, x.id, z.id);
    for ev in [&w, &x, &z] {
        insert(&db.pool, ev).await;
    }
    if let Some(attempts) = x_attempts_preset {
        sqlx::query("UPDATE outbox_events SET attempts = $2 WHERE id = $1")
            .bind(x_id)
            .bind(attempts)
            .execute(&db.pool)
            .await
            .unwrap();
    }
    gate_w(&db.pool, w_id).await;

    // The pool allows four connections and A's blocked late write and B need theirs, so the gate
    // lock, the poll and case 4's UPDATE run on this one held connection.
    let mut lock_conn = db.pool.acquire().await.unwrap();
    advisory_lock(&mut lock_conn).await;

    let pool_a = db.pool.clone();
    let fanout_a = RecordingFanout::default();
    let handle = tokio::spawn(async move {
        let mut set_aside_a = SetAside::new(Duration::from_secs(600));
        let claimed =
            process_outbox_batch_with(&pool_a, &router_a, &fanout_a, 100, &mut set_aside_a).await;
        (claimed, set_aside_a)
    });

    let blocked = wait_until_a_is_blocked(&mut lock_conn).await;
    let mut b_claimed = None;
    let mut x_before_a_finished = None;
    let mut x_test_set_available_at_ms = None;
    if blocked {
        match while_blocked {
            WhileBlocked::PublishWith(router_b, fanout_b) => {
                b_claimed = Some(
                    process_outbox_batch(&db.pool, &router_b, &fanout_b, 1)
                        .await
                        .unwrap(),
                );
                x_before_a_finished = Some(snapshot(&db.pool, x_id).await);
            }
            WhileBlocked::BumpAttempts => {
                let available_at_ms: i64 = sqlx::query_scalar(
                    "UPDATE outbox_events \
                     SET attempts = 5, available_at = now() + interval '1 hour' \
                     WHERE id = $1 \
                     RETURNING trunc(extract(epoch FROM available_at) * 1000)::bigint",
                )
                .bind(x_id)
                .fetch_one(&mut *lock_conn)
                .await
                .unwrap();
                x_test_set_available_at_ms = Some(available_at_ms);
                x_before_a_finished = Some(snapshot(&db.pool, x_id).await);
            }
        }
    }

    advisory_unlock(&mut lock_conn).await;
    let (a_claimed, set_aside) = tokio::time::timeout(Duration::from_secs(10), handle)
        .await
        .expect("dispatcher A finishes once the gate opens")
        .unwrap();
    let a_claimed = a_claimed.unwrap();

    let scenario = Scenario {
        w_final: snapshot(&db.pool, w_id).await,
        x_final: snapshot(&db.pool, x_id).await,
        z_final: snapshot(&db.pool, z_id).await,
        db,
        set_aside,
        a_claimed,
        blocked,
        b_claimed,
        x_before_a_finished,
        x_test_set_available_at_ms,
    };
    drop(lock_conn);
    scenario
}

fn three_ids() -> (Uuid, Uuid, Uuid) {
    let base = Uuid::now_v7();
    (
        base,
        Uuid::from_u128(base.as_u128() + 1),
        Uuid::from_u128(base.as_u128() + 2),
    )
}

fn aggregate_row(id: Uuid, org: Uuid, aggregate_type: &str, payload: Value) -> NewOutboxEvent {
    let mut ev = event(DeliveryMode::Aggregate, aggregate_type, org, None, payload);
    ev.id = id;
    ev
}

/// A `widget` row the widget handler refuses: under A it is a retry (or, at attempt 9, a
/// permanent failure); under B's handler it is delivered to `user`.
fn failing_widget_row(id: Uuid, org: Uuid, user: Uuid) -> NewOutboxEvent {
    aggregate_row(
        id,
        org,
        "widget",
        json!({ "fail": true, "users": [], "user": user }),
    )
}

/// Dispatcher A's router: the refusing widget handler, plus the panicking row Z.
fn router_a() -> OutboxRouter {
    widget_router()
        .register(Arc::new(PanickingHandler))
        .unwrap()
}

fn panicking_row(id: Uuid, org: Uuid) -> NewOutboxEvent {
    aggregate_row(id, org, "panic_widget", json!({}))
}

fn delivering_router(aggregate_type: &'static str) -> OutboxRouter {
    OutboxRouter::new()
        .register(Arc::new(DeliverToUserHandler(aggregate_type)))
        .unwrap()
}

/// W and Z got the retry their rolled-back batch recorded for them outside it.
fn assert_w_and_z_retried(outcome: &Scenario) {
    for (label, row) in [("W", &outcome.w_final), ("Z", &outcome.z_final)] {
        assert_eq!(row.status, "pending", "{label} after A: {row:?}");
        assert_eq!(row.attempts, 1, "{label} after A: {row:?}");
    }
}

fn assert_interleave(outcome: &Scenario) {
    assert!(outcome.blocked, "dispatcher A reached the gate");
    assert_eq!(
        outcome.a_claimed.claimed, 3,
        "dispatcher A claimed W, X and Z"
    );
    assert_eq!(
        outcome.b_claimed.map(|b| b.claimed),
        Some(1),
        "dispatcher B claimed exactly X while A was blocked"
    );
}

#[tokio::test]
async fn a_fail_closed_write_after_rollback_does_not_overwrite_another_dispatchers_publish() {
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let (w_id, x_id, z_id) = three_ids();
    let fanout_b = RecordingFanout::default();
    let outcome = run_scenario(
        failing_widget_row(w_id, org, user),
        // No handler for `b_widget` in A's router: A fails X closed in its batch. B has one.
        aggregate_row(x_id, org, "b_widget", json!({ "user": user })),
        panicking_row(z_id, org),
        router_a(),
        None,
        WhileBlocked::PublishWith(delivering_router("b_widget"), fanout_b.clone()),
    )
    .await;

    assert_interleave(&outcome);
    let before = outcome
        .x_before_a_finished
        .clone()
        .expect("B settled X while A was blocked");
    assert_eq!(before.status, "published", "X as B left it: {before:?}");
    assert_eq!(
        outcome.x_final.status, "published",
        "X after A: {:?}",
        outcome.x_final
    );
    assert_eq!(
        outcome.x_final.attempts, 0,
        "X after A: {:?}",
        outcome.x_final
    );
    assert_eq!(
        outcome.x_final.published_at_ms, before.published_at_ms,
        "X published_at after A: {:?} (B left {before:?})",
        outcome.x_final
    );
    assert!(
        !outcome.set_aside.is_held(x_id),
        "X is not set aside when A's late fail-closed write finds it settled"
    );
    assert_w_and_z_retried(&outcome);
    assert_eq!(sent_ids(&fanout_b), vec![x_id], "B delivered X");
    outcome.db.finish().await;
}

#[tokio::test]
async fn a_permanent_fail_write_after_rollback_does_not_overwrite_another_dispatchers_publish() {
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let (w_id, x_id, z_id) = three_ids();
    let fanout_b = RecordingFanout::default();
    let outcome = run_scenario(
        failing_widget_row(w_id, org, user),
        // At attempt 9 A's handler error is a permanent failure in its batch. B publishes X.
        failing_widget_row(x_id, org, user),
        panicking_row(z_id, org),
        router_a(),
        Some(9),
        WhileBlocked::PublishWith(delivering_router("widget"), fanout_b.clone()),
    )
    .await;

    assert_interleave(&outcome);
    let before = outcome
        .x_before_a_finished
        .clone()
        .expect("B settled X while A was blocked");
    assert_eq!(before.status, "published", "X as B left it: {before:?}");
    assert_eq!(
        outcome.x_final.status, "published",
        "X after A: {:?}",
        outcome.x_final
    );
    assert_eq!(
        outcome.x_final.attempts, 9,
        "X after A: {:?}",
        outcome.x_final
    );
    assert_eq!(
        outcome.x_final.published_at_ms, before.published_at_ms,
        "X published_at after A: {:?} (B left {before:?})",
        outcome.x_final
    );
    assert!(
        !outcome.set_aside.is_held(x_id),
        "X is not set aside when A's late permanent-fail write finds it settled"
    );
    assert_w_and_z_retried(&outcome);
    assert_eq!(sent_ids(&fanout_b), vec![x_id], "B delivered X");
    outcome.db.finish().await;
}

#[tokio::test]
async fn a_retry_write_after_rollback_does_not_overwrite_another_dispatchers_publish() {
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let (w_id, x_id, z_id) = three_ids();
    let fanout_b = RecordingFanout::default();
    let outcome = run_scenario(
        failing_widget_row(w_id, org, user),
        // A's handler error is a retry in its batch. B publishes X while A is blocked.
        failing_widget_row(x_id, org, user),
        panicking_row(z_id, org),
        router_a(),
        None,
        WhileBlocked::PublishWith(delivering_router("widget"), fanout_b.clone()),
    )
    .await;

    assert_interleave(&outcome);
    let before = outcome
        .x_before_a_finished
        .clone()
        .expect("B settled X while A was blocked");
    assert_eq!(before.status, "published", "X as B left it: {before:?}");
    assert_eq!(
        outcome.x_final.status, "published",
        "X after A: {:?}",
        outcome.x_final
    );
    assert_eq!(
        outcome.x_final.attempts, 0,
        "X after A: {:?}",
        outcome.x_final
    );
    assert_eq!(
        outcome.x_final.available_at_ms, before.available_at_ms,
        "X available_at after A: {:?} (B left {before:?})",
        outcome.x_final
    );
    assert_eq!(
        outcome.x_final.updated_at_ms, before.updated_at_ms,
        "X updated_at after A: {:?} (B left {before:?})",
        outcome.x_final
    );
    assert_eq!(
        outcome.x_final.published_at_ms, before.published_at_ms,
        "X published_at after A: {:?} (B left {before:?})",
        outcome.x_final
    );
    assert!(
        !outcome.set_aside.is_held(x_id),
        "X is not set aside when A's late retry write finds it settled"
    );
    assert_w_and_z_retried(&outcome);
    assert_eq!(sent_ids(&fanout_b), vec![x_id], "B delivered X");
    outcome.db.finish().await;
}

#[tokio::test]
async fn a_retry_after_rollback_increments_fresh_attempts_without_moving_availability_earlier() {
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    let (w_id, x_id, z_id) = three_ids();
    let outcome = run_scenario(
        failing_widget_row(w_id, org, user),
        // A's handler error is a retry from the claimed attempts (0). While A is blocked, X is
        // set to attempts 5 available in an hour, as B's later retries would leave it.
        failing_widget_row(x_id, org, user),
        panicking_row(z_id, org),
        router_a(),
        None,
        WhileBlocked::BumpAttempts,
    )
    .await;

    assert!(outcome.blocked, "dispatcher A reached the gate");
    assert_eq!(
        outcome.a_claimed.claimed, 3,
        "dispatcher A claimed W, X and Z"
    );
    let before = outcome
        .x_before_a_finished
        .clone()
        .expect("the test session bumped X while A was blocked");
    assert_eq!(
        before.status, "pending",
        "X as left while A was blocked: {before:?}"
    );
    assert_eq!(
        before.attempts, 5,
        "X as left while A was blocked: {before:?}"
    );
    let test_set_available_at_ms = outcome
        .x_test_set_available_at_ms
        .expect("the test session set X availability while A was blocked");
    assert_eq!(
        outcome.x_final.status, "pending",
        "X after A: {:?}",
        outcome.x_final
    );
    assert_eq!(
        outcome.x_final.attempts, 6,
        "A increments the fresh attempts (5 to 6), not its claimed 0 to 1: {:?}",
        outcome.x_final
    );
    assert!(
        outcome.x_final.available_at_ms >= test_set_available_at_ms,
        "X availability after A: {:?} (the test set {test_set_available_at_ms})",
        outcome.x_final
    );
    assert!(
        !outcome.set_aside.is_held(x_id),
        "X is not set aside when A's late retry write lands on the fresh row"
    );
    assert_w_and_z_retried(&outcome);
    outcome.db.finish().await;
}
