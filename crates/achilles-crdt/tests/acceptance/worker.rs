//! Acceptance items 26 to 28 of plan section 5 for the background worker: shutdown, a due head, the
//! backoff columns after a failure and after a success, and the keyset paging past more than 32
//! stuck heads. Each test panics in todo!() until slice B lands the worker. Written by slice TB
//! before the build; do not edit to make a test pass.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::test_support::MapBlobsExtractor;
use achilles_crdt::{
    CompactionExtractor, CompactionPolicy, CrdtConfig, CrdtStore, ExtractError, ExtractedContent,
    run_compaction_worker,
};
use sqlx::PgPool;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use uuid::Uuid;
use yrs::Doc;

use crate::compaction_support::{
    Writer, append, body_text, doc_asset, head, join, set_next_compaction_at, snapshots,
};
use crate::support::{self, TestDb};

/// A config under which every head with pending updates is due at once, polled every 20 ms.
fn worker_config() -> CrdtConfig {
    CrdtConfig {
        policy: CompactionPolicy {
            small_idle: Duration::ZERO,
            poll_interval: Duration::from_millis(20),
            ..CompactionPolicy::default()
        },
        ..CrdtConfig::default()
    }
}

/// An extractor that fails while `failing` is set, and reads like the test extractor otherwise.
struct Flaky {
    inner: MapBlobsExtractor,
    failing: AtomicBool,
}

impl CompactionExtractor for Flaky {
    fn kind(&self) -> AssetKind {
        AssetKind::Doc
    }

    fn extract(&self, doc: &Doc) -> Result<ExtractedContent, ExtractError> {
        if self.failing.load(Ordering::SeqCst) {
            return Err(ExtractError("forced failure".to_owned()));
        }
        self.inner.extract(doc)
    }
}

/// An extractor that fails on every document whose body is `stuck`.
struct StuckOnMarker {
    inner: MapBlobsExtractor,
}

impl CompactionExtractor for StuckOnMarker {
    fn kind(&self) -> AssetKind {
        AssetKind::Doc
    }

    fn extract(&self, doc: &Doc) -> Result<ExtractedContent, ExtractError> {
        if body_text(doc) == "stuck" {
            return Err(ExtractError("marked as stuck".to_owned()));
        }
        self.inner.extract(doc)
    }
}

/// The seconds until the head's `next_compaction_at`.
async fn backoff_seconds(pool: &PgPool, asset: Uuid) -> f64 {
    sqlx::query_scalar(
        "SELECT EXTRACT(EPOCH FROM (next_compaction_at - now()))::float8 \
         FROM crdt_heads WHERE asset_id = $1",
    )
    .bind(asset)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Polls `check` like `until`, but when the worker has already ended (it panicked), the test fails
/// with the worker's own panic instead of waiting out the timeout.
async fn until_worker<F, Fut>(worker: &mut JoinHandle<()>, what: &str, mut check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    for _ in 0..500 {
        if check().await {
            return;
        }
        if worker.is_finished() {
            match worker.await {
                Err(err) if err.is_panic() => std::panic::resume_unwind(err.into_panic()),
                _ => panic!("the worker ended before {what}"),
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test]
async fn the_worker_stops_when_shutdown_is_signalled() {
    let (db, _org, _asset) = doc_asset().await;
    let store = Arc::new(
        CrdtStore::new(db.pool.clone())
            .with_config(worker_config())
            .with_extractor(Arc::new(MapBlobsExtractor::new(AssetKind::Doc))),
    );
    let (tx, rx) = watch::channel(false);
    let worker = tokio::spawn(run_compaction_worker(store, rx));

    tokio::time::sleep(Duration::from_millis(100)).await;
    // A worker that already panicked has dropped its receiver. The join below reports that panic.
    tx.send(true).ok();
    let finished = tokio::time::timeout(Duration::from_secs(5), worker)
        .await
        .expect("the worker stops within five seconds of shutdown");
    if let Err(err) = finished {
        std::panic::resume_unwind(err.into_panic());
    }
    db.finish().await;
}

#[tokio::test]
async fn the_worker_compacts_a_head_with_pending_updates_once_it_is_due() {
    let (db, org, asset) = doc_asset().await;
    let store = Arc::new(
        CrdtStore::new(db.pool.clone())
            .with_config(worker_config())
            .with_extractor(Arc::new(MapBlobsExtractor::new(AssetKind::Doc))),
    );
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.text("due")]).await;
    let (tx, rx) = watch::channel(false);
    let mut worker = tokio::spawn(run_compaction_worker(store.clone(), rx));

    until_worker(&mut worker, "the worker to compact the head", || {
        let pool = db.pool.clone();
        async move {
            head(&pool, asset)
                .await
                .is_some_and(|row| row.current_snapshot_id.is_some())
        }
    })
    .await;
    tx.send(true).ok();
    join(worker).await;

    let rows = snapshots(&db.pool, asset).await;
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0].kind, "working");
    let row = head(&db.pool, asset).await.unwrap();
    assert_eq!((row.pending_count, row.pending_bytes), (0, 0));
    db.finish().await;
}

#[tokio::test]
async fn a_failing_head_backs_off_for_30_then_60_seconds_and_a_success_resets_the_backoff() {
    let (db, org, asset) = doc_asset().await;
    let flaky = Arc::new(Flaky {
        inner: MapBlobsExtractor::new(AssetKind::Doc),
        failing: AtomicBool::new(true),
    });
    let store = Arc::new(
        CrdtStore::new(db.pool.clone())
            .with_config(worker_config())
            .with_extractor(flaky.clone()),
    );
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.text("due")]).await;
    let (tx, rx) = watch::channel(false);
    let mut worker = tokio::spawn(run_compaction_worker(store.clone(), rx));

    until_worker(&mut worker, "the first failure", || {
        let pool = db.pool.clone();
        async move {
            head(&pool, asset)
                .await
                .is_some_and(|row| row.compaction_failures >= 1)
        }
    })
    .await;
    let first = head(&db.pool, asset).await.unwrap();
    assert_eq!(first.compaction_failures, 1);
    let seconds = backoff_seconds(&db.pool, asset).await;
    assert!(
        (25.0..=31.0).contains(&seconds),
        "first backoff was {seconds} s"
    );

    // Due again, and still failing: the second backoff is twice the first.
    set_next_compaction_at(&db.pool, asset, "-1 second").await;
    until_worker(&mut worker, "the second failure", || {
        let pool = db.pool.clone();
        async move {
            head(&pool, asset)
                .await
                .is_some_and(|row| row.compaction_failures >= 2)
        }
    })
    .await;
    let seconds = backoff_seconds(&db.pool, asset).await;
    assert!(
        (55.0..=61.0).contains(&seconds),
        "second backoff was {seconds} s"
    );

    // The extractor recovers: the next attempt compacts and clears the backoff columns.
    flaky.failing.store(false, Ordering::SeqCst);
    set_next_compaction_at(&db.pool, asset, "-1 second").await;
    until_worker(&mut worker, "the compaction after the recovery", || {
        let pool = db.pool.clone();
        async move {
            head(&pool, asset)
                .await
                .is_some_and(|row| row.current_snapshot_id.is_some())
        }
    })
    .await;
    let row = head(&db.pool, asset).await.unwrap();
    assert_eq!(
        (row.compaction_failures, row.next_compaction_at),
        (0, false)
    );
    tx.send(true).ok();
    join(worker).await;
    db.finish().await;
}

#[tokio::test]
async fn more_than_32_stuck_heads_do_not_keep_a_due_head_out_of_the_queue() {
    let db = TestDb::new().await;
    let org = support::org(&db.pool).await;
    let owner = support::member(&db.pool, org).await;
    let store = Arc::new(
        CrdtStore::new(db.pool.clone())
            .with_config(worker_config())
            .with_extractor(Arc::new(StuckOnMarker {
                inner: MapBlobsExtractor::new(AssetKind::Doc),
            })),
    );

    // Forty stuck heads that were pending before the due head, so the queue reaches them first.
    let mut stuck = Vec::new();
    for _ in 0..40 {
        let asset = support::asset(&db.pool, org, owner, "doc").await;
        let mut writer = Writer::default();
        append(&store, org, asset, 1, &[writer.text("stuck")]).await;
        stuck.push(asset);
    }
    let due = support::asset(&db.pool, org, owner, "doc").await;
    let mut writer = Writer::default();
    append(&store, org, due, 1, &[writer.text("fine")]).await;

    let (tx, rx) = watch::channel(false);
    let mut worker = tokio::spawn(run_compaction_worker(store.clone(), rx));
    until_worker(&mut worker, "the due head to be compacted", || {
        let pool = db.pool.clone();
        async move {
            head(&pool, due)
                .await
                .is_some_and(|row| row.current_snapshot_id.is_some())
        }
    })
    .await;
    tx.send(true).ok();
    join(worker).await;

    for asset in stuck {
        let row = head(&db.pool, asset).await.unwrap();
        assert_eq!(row.compaction_failures, 1, "each stuck head was tried once");
        assert_eq!(row.current_snapshot_id, None);
    }
    db.finish().await;
}
