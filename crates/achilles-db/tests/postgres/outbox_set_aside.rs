//! A row no UPDATE can mark must not stall the dispatcher behind it: when recording its outcome
//! outside the batch fails too, the dispatcher sets it aside in memory and carries on with the
//! rows after it. The row stays `pending`, so a restart tries it again.

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_db::outbox::{OutboxRouter, SetAside, process_outbox_batch_with, run_dispatcher};
use sqlx::PgPool;
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::outbox_batch::{sent_ids, targeted};
use crate::pg::TestDb;
use crate::{RecordingFanout, insert, row_state};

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
