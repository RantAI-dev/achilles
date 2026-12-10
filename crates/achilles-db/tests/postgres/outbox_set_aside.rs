//! A row no UPDATE can mark must not stall the dispatcher behind it: when recording its outcome
//! outside the batch fails too, the dispatcher sets it aside in memory and carries on with the
//! rows after it. The row stays `pending`, so a restart tries it again.

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_db::outbox::{
    DeliveryMode, NewOutboxEvent, OutboxRouter, SetAside, process_outbox_batch_with, run_dispatcher,
};
use serde_json::json;
use sqlx::PgPool;
use tokio::sync::{Notify, watch};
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
    let mut set_aside = SetAside::new(Duration::ZERO);

    let claimed = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(claimed, 1);
    assert_eq!(sent_ids(&fanout), vec![stuck.id]);

    // The zero hold has passed by the next call, so the row is claimed and delivered again.
    tokio::time::sleep(Duration::from_millis(10)).await;
    let claimed = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(claimed, 1);
    assert_eq!(
        sent_ids(&fanout),
        vec![stuck.id],
        "the row is delivered again once its hold has expired"
    );
    assert_eq!(
        row_state(&db.pool, stuck.id).await,
        ("pending".to_owned(), 0, "targeted".to_owned(), false)
    );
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

    let claimed = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(claimed, 2);
    assert_eq!(sent_ids(&fanout), vec![stuck.id]);

    let claimed = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(claimed, 1, "only the row behind the stuck row is claimed");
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
    let claimed = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(claimed, 3);
    assert!(sent_ids(&fanout).is_empty());

    let claimed = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(claimed, 2, "only the rows behind the stuck row are claimed");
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
    let claimed = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(claimed, 3);
    assert!(sent_ids(&fanout).is_empty());

    let claimed = process_outbox_batch_with(&db.pool, &router, &fanout, 100, &mut set_aside)
        .await
        .unwrap();
    assert_eq!(claimed, 2, "only the rows behind the stuck row are claimed");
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
