//! A restore of an old version against the real deletion pass, in both orders, each forced by the
//! file's row. `restore_races.rs` has the same orders with the deletion written in plain SQL.

use axum::http::StatusCode;

use crate::history::{History, expect, history, restore};
use crate::rows::release;
use crate::thinning_support::{report, superseded, thin};
use crate::world::{Call, ROOMY};

/// A file at version 3 whose version 1 is old enough for the pass.
async fn one_expired() -> History {
    let h = history(3, ROOMY).await;
    superseded(&h.world.pool, h.versions[0], "40 days").await;
    h
}

fn restore_first(h: &History) -> Call {
    restore(&h.editor, h.asset, h.versions[0], h.versions[2])
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_in_front_of_the_pass_keeps_the_blob_counted_once() {
    let h = one_expired().await;
    let holder = h.world.holding_asset(h.asset).await;
    let restoring = h.world.spawn(restore_first(&h));
    h.world.queued(1, &restoring).await;
    let pool = h.world.pool.clone();
    let passing = tokio::spawn(async move { thin(&pool).await });
    h.world.queued(2, &passing).await;
    release(holder).await;

    expect(&restoring.await.unwrap(), StatusCode::CREATED, "");
    assert_eq!(passing.await.unwrap(), report(1, 1));
    assert_eq!(h.world.ref_row(h.blobs[0]).await, (1_000, 1, 0));
    assert_eq!(h.world.ledger().await, (2_000, 0, 0));
    assert_eq!(h.world.reclaim_jobs(h.blobs[0]).await, 0);
    h.world.run_reclaims().await;
    assert_eq!(h.world.blob_rows(h.blobs[0]).await, 1);
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_behind_the_pass_finds_no_version() {
    let h = one_expired().await;
    let holder = h.world.holding_asset(h.asset).await;
    let pool = h.world.pool.clone();
    let passing = tokio::spawn(async move { thin(&pool).await });
    h.world.queued(1, &passing).await;
    let restoring = h.world.spawn(restore_first(&h));
    h.world.queued(2, &restoring).await;
    release(holder).await;

    assert_eq!(passing.await.unwrap(), report(1, 1));
    expect(
        &restoring.await.unwrap(),
        StatusCode::NOT_FOUND,
        "not_found",
    );
    assert_eq!(h.world.refs(h.blobs[0]).await, None);
    assert_eq!(h.world.ledger().await, (1_000, 0, 0));
    assert_eq!(h.world.reclaim_jobs(h.blobs[0]).await, 1);
    h.world.finish().await;
}
