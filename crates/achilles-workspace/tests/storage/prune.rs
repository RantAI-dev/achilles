//! Behaviour 7 of the W4-2c plan (pruning expired upload reservations, with the caller's lock and in
//! a committed transaction of its own) and Decision 5 (the committed prune survives a rollback of
//! the caller's later work).

use std::collections::BTreeSet;

use achilles_workspace::storage::{prune_expired, prune_expired_committed};
use uuid::Uuid;

use crate::support::{self, TestDb};

#[tokio::test]
async fn prune_deletes_only_expired_reservations_and_lowers_reserved_by_their_sum() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let live = support::pending_blob(pool, org, 100).await;
    let expired_first = support::ready_blob(pool, org, 200).await;
    let expired_second = support::ready_blob(pool, org, 50).await;
    support::reservation(pool, org, live, 100, 3_600.0).await;
    support::reservation(pool, org, expired_first, 200, -60.0).await;
    support::reservation(pool, org, expired_second, 50, -60.0).await;

    let mut tx = pool.begin().await.unwrap();
    support::lock_row(&mut tx, org).await;
    let outcome = prune_expired(&mut tx, org).await.unwrap();
    tx.commit().await.unwrap();

    assert_eq!(outcome.released_bytes, 250);
    assert_eq!(
        support::reservations(pool, org).await,
        vec![(live, 100)],
        "only the unexpired reservation remains"
    );
    assert_eq!(support::ledger(pool, org).await, (0, 0, 100));
    let scheduled: BTreeSet<Uuid> = outcome.blob_ids.iter().copied().collect();
    assert_eq!(scheduled, BTreeSet::from([expired_first, expired_second]));
    db.finish().await;
}

#[tokio::test]
async fn prune_schedules_one_reclaim_for_each_pruned_blob_with_no_refs_row_and_no_pin() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let unreferenced = support::ready_blob(pool, org, 10).await;
    let with_refs = support::ready_blob(pool, org, 20).await;
    let pinned = support::ready_blob(pool, org, 30).await;
    support::refs_row(pool, org, with_refs, 20, 1, 0).await;
    support::snapshot_pin(pool, org, asset, pinned).await;
    support::reservation(pool, org, unreferenced, 10, -60.0).await;
    support::reservation(pool, org, with_refs, 20, -60.0).await;
    support::reservation(pool, org, pinned, 30, -60.0).await;

    let mut tx = pool.begin().await.unwrap();
    support::lock_row(&mut tx, org).await;
    let outcome = prune_expired(&mut tx, org).await.unwrap();
    tx.commit().await.unwrap();

    assert_eq!(outcome.released_bytes, 60);
    assert_eq!(outcome.blob_ids, vec![unreferenced]);
    assert_eq!(
        support::reclaim_jobs(pool, org).await,
        vec![unreferenced.to_string()],
        "exactly one blob.reclaim, for the blob with neither a refs row nor a pin"
    );
    db.finish().await;
}

#[tokio::test]
async fn prune_expired_committed_commits_its_work_without_a_caller_transaction() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 100).await;
    support::reservation(pool, org, blob, 100, -60.0).await;

    let outcome = prune_expired_committed(pool, org).await.unwrap();

    assert_eq!(outcome.released_bytes, 100);
    assert_eq!(outcome.blob_ids, vec![blob]);
    assert!(support::reservations(pool, org).await.is_empty());
    assert_eq!(support::ledger(pool, org).await, (0, 0, 0));
    assert_eq!(
        support::reclaim_jobs(pool, org).await,
        vec![blob.to_string()]
    );
    db.finish().await;
}

#[tokio::test]
async fn prune_expired_committed_survives_a_later_failure_in_the_callers_transaction() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 100).await;
    support::reservation(pool, org, blob, 100, -60.0).await;

    let mut caller = pool.begin().await.unwrap();
    sqlx::query("SELECT 1").execute(&mut *caller).await.unwrap();
    let outcome = prune_expired_committed(pool, org).await.unwrap();
    let later = sqlx::query("SELECT 1 / 0").execute(&mut *caller).await;
    assert!(later.is_err(), "the caller's later statement fails");
    caller.rollback().await.unwrap();

    assert_eq!(outcome.released_bytes, 100);
    assert!(
        support::reservations(pool, org).await.is_empty(),
        "the committed prune survives the caller's rollback"
    );
    assert_eq!(support::ledger(pool, org).await, (0, 0, 0));
    db.finish().await;
}
