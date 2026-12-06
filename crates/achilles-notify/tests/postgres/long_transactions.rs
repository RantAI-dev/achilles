//! W2-26: a long transaction that never writes an outbox row does not hold notifications back, and a
//! transaction the cursor passed while it was open is still ingested exactly once when it commits.

use std::time::{Duration, Instant};

use achilles_notify::run_consumer_every;
use sqlx::{Postgres, Transaction};
use tokio::sync::{Notify, watch};

use super::*;

/// W2-20 measured `notification.created` at p90 267 ms under load; the fallback poll is 500 ms.
const LATENCY_BUDGET: Duration = Duration::from_secs(1);

/// Opens a transaction that takes an xid by writing a table other than `outbox_events`, the way a
/// long unrelated transaction, a migration or an idle-in-transaction session would.
async fn unrelated_writer(f: &Fixture) -> Transaction<'static, Postgres> {
    let mut tx = f.db.pool.begin().await.unwrap();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Quarterly Planning Import')")
        .bind(Uuid::now_v7())
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

async fn insert_committed(f: &Fixture, preview: &str) -> Uuid {
    let id = Uuid::now_v7();
    let mut conn = f.db.pool.acquire().await.unwrap();
    f.insert_outbox(
        &mut conn,
        id,
        "test.notify",
        json!({ "actorId": f.actor_id, "targetId": Uuid::now_v7(), "preview": preview }),
    )
    .await;
    id
}

async fn stored_previews(f: &Fixture) -> Vec<String> {
    sqlx::query_scalar("SELECT preview FROM notifications ORDER BY preview")
        .fetch_all(&f.db.pool)
        .await
        .unwrap()
}

async fn xid_of(tx: &mut Transaction<'static, Postgres>) -> String {
    sqlx::query_scalar("SELECT pg_current_xact_id()::text")
        .fetch_one(&mut **tx)
        .await
        .unwrap()
}

/// Whether the consumer remembers `xid` as passed while open. Other tests' databases have open
/// transactions too, and the consumer may remember those, so tests ask about their own xid only.
async fn is_pending(f: &Fixture, xid: &str) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM outbox_consumer_pending_xids WHERE tx_id = $1::text::xid8)",
    )
    .bind(xid)
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn an_unrelated_open_transaction_does_not_delay_a_notification() {
    let f = Fixture::new().await;
    let wake = Arc::new(Notify::new());
    let (stop, shutdown) = watch::channel(false);
    // A 60 s fallback poll, so only the wake can ingest the row within the budget.
    let consumer = tokio::spawn(run_consumer_every(
        f.db.pool.clone(),
        Arc::clone(&f.registry),
        Arc::new(f.publisher.clone()),
        Arc::clone(&wake),
        Duration::from_secs(60),
        shutdown,
    ));
    tokio::time::sleep(Duration::from_millis(200)).await;

    let holder = unrelated_writer(&f).await;
    insert_committed(&f, "budget review moved to Thursday").await;
    let woke_at = Instant::now();
    wake.notify_one();

    while f.publisher.take().is_empty() {
        assert!(
            woke_at.elapsed() < LATENCY_BUDGET,
            "the notification waited on an unrelated open transaction for over {LATENCY_BUDGET:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    holder.rollback().await.unwrap();
    stop.send(true).unwrap();
    consumer.await.unwrap();
    f.finish().await;
}

#[tokio::test]
async fn a_transaction_the_cursor_passed_is_ingested_once_when_it_commits() {
    let f = Fixture::new().await;

    // The holder takes its xid first, then a later transaction commits a row above it.
    let mut holder = unrelated_writer(&f).await;
    let xid = xid_of(&mut holder).await;
    insert_committed(&f, "later row").await;
    assert_eq!(f.poll_until(1).await, 1);
    assert!(is_pending(&f, &xid).await, "the passed xid is remembered");

    // Only now does the holder write its outbox row, below the cursor, and commit.
    f.insert_outbox(
        &mut holder,
        Uuid::now_v7(),
        "test.notify",
        json!({ "actorId": f.actor_id, "targetId": Uuid::now_v7(), "preview": "earlier xid" }),
    )
    .await;
    holder.commit().await.unwrap();

    assert_eq!(f.poll_until(1).await, 1);
    assert_eq!(f.poll().await, 0);
    assert_eq!(stored_previews(&f).await, ["earlier xid", "later row"]);
    assert_eq!(f.publisher.take().len(), 2);
    assert!(!is_pending(&f, &xid).await);

    f.finish().await;
}

#[tokio::test]
async fn a_passed_transaction_that_rolls_back_leaves_nothing_pending() {
    let f = Fixture::new().await;

    let mut holder = unrelated_writer(&f).await;
    let xid = xid_of(&mut holder).await;
    insert_committed(&f, "after the holder").await;
    assert_eq!(f.poll_until(1).await, 1);
    assert!(is_pending(&f, &xid).await);

    f.insert_outbox(
        &mut holder,
        Uuid::now_v7(),
        "test.notify",
        json!({ "actorId": f.actor_id, "targetId": Uuid::now_v7(), "preview": "rolled back" }),
    )
    .await;
    holder.rollback().await.unwrap();

    assert_eq!(f.poll().await, 0);
    assert!(!is_pending(&f, &xid).await);
    assert_eq!(stored_previews(&f).await, ["after the holder"]);

    f.finish().await;
}

#[tokio::test]
async fn a_passed_transaction_larger_than_a_batch_is_drained_once() {
    let f = Fixture::new().await;

    let mut holder = unrelated_writer(&f).await;
    let xid = xid_of(&mut holder).await;
    insert_committed(&f, "first").await;
    assert_eq!(f.poll_until(1).await, 1);

    // More rows than one 500-row batch, all from the passed xid.
    sqlx::query(
        "INSERT INTO outbox_events \
         (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, payload) \
         SELECT gen_random_uuid(), $1, 'test.notify', 'item', gen_random_uuid(), $1, $2, \
                jsonb_build_object('actorId', $3::uuid, 'targetId', gen_random_uuid(), \
                                   'preview', 'bulk ' || lpad(n::text, 4, '0')) \
         FROM generate_series(1, 650) AS n",
    )
    .bind(f.org_id)
    .bind(f.recipient_id)
    .bind(f.actor_id)
    .execute(&mut *holder)
    .await
    .unwrap();
    holder.commit().await.unwrap();

    assert_eq!(f.poll_until(650).await, 650);
    assert_eq!(f.poll().await, 0);
    let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM notifications")
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(stored, 651);
    assert!(!is_pending(&f, &xid).await);

    f.finish().await;
}
