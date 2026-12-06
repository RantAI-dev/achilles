//! W2-20: a row held back by another transaction's xid is read soon after that transaction ends,
//! not on the next fallback poll.

use std::time::Duration;

use achilles_notify::run_consumer_every;
use tokio::sync::{Notify, watch};

use super::*;

#[tokio::test]
async fn a_row_held_below_xmin_is_ingested_soon_after_the_holder_ends() {
    let f = Fixture::new().await;
    let wake = Arc::new(Notify::new());
    let (stop, shutdown) = watch::channel(false);
    // A 60 s fallback poll, so only the re-poll after a held scan can ingest the row in time.
    let consumer = tokio::spawn(run_consumer_every(
        f.db.pool.clone(),
        Arc::clone(&f.registry),
        Arc::new(f.publisher.clone()),
        Arc::clone(&wake),
        Duration::from_secs(60),
        shutdown,
    ));
    tokio::time::sleep(Duration::from_millis(200)).await;

    // The holder writes an outbox row first, so it has the lower xid and holds back the row a later
    // transaction commits. A holder that only takes an xid no longer holds rows back (W2-26).
    let mut holder = f.db.pool.begin().await.unwrap();
    f.insert_outbox(
        &mut holder,
        Uuid::now_v7(),
        "test.notify",
        json!({ "actorId": f.actor_id, "targetId": Uuid::now_v7(), "preview": "holder" }),
    )
    .await;
    let mut conn = f.db.pool.acquire().await.unwrap();
    f.insert_outbox(
        &mut conn,
        Uuid::now_v7(),
        "test.notify",
        json!({ "actorId": f.actor_id, "targetId": Uuid::now_v7(), "preview": "held" }),
    )
    .await;
    drop(conn);
    // The dispatcher's wake: the consumer polls now and finds the row held.
    wake.notify_one();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        f.publisher.take().is_empty(),
        "the row was read while it was held"
    );

    holder.commit().await.unwrap();
    // Other tests in this binary create and drop databases, which also hold the cluster's xmin
    // for seconds, so the bound is well under the 60 s poll rather than tight.
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    while f.publisher.take().is_empty() {
        assert!(
            std::time::Instant::now() < deadline,
            "the held row was not ingested within 15 s of the holder ending"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    stop.send(true).unwrap();
    consumer.await.unwrap();
    f.finish().await;
}
