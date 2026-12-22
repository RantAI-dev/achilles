//! The bookkeeping of superseded versions (plan P8, 26 and 27): the head's pointer trigger, and the
//! worker's re-pin of a version whose blob became ready after it stopped being the head. Written
//! before the build; do not edit to make a test pass.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::test_support::MapBlobsExtractor;
use achilles_crdt::{
    CompactKind, CompactionExtractor, CompactionPolicy, CrdtConfig, CrdtStore, ExtractError,
    ExtractedContent, run_compaction_worker,
};
use sqlx::PgPool;
use tokio::sync::watch;
use uuid::Uuid;

use crate::compaction_support::{
    Writer, body_text, head, join, make_ready, pending_blob, pins_of, snapshots,
};
use crate::support::{self, HeadSeed, Snap};
use crate::version_support::{Allow, Doc, bookkeeping};

/// Runs the worker for one poll of a long interval. The head rules never fire: nothing is idle enough.
async fn one_poll(pool: &PgPool, extractor: Arc<dyn CompactionExtractor>) {
    let config = CrdtConfig {
        policy: CompactionPolicy {
            poll_interval: Duration::from_secs(60),
            ..CompactionPolicy::default()
        },
        ..CrdtConfig::default()
    };
    let store = CrdtStore::new(pool.clone())
        .with_config(config)
        .with_extractor(extractor);
    let (tx, rx) = watch::channel(false);
    let worker = tokio::spawn(run_compaction_worker(Arc::new(store), rx));
    tokio::time::sleep(Duration::from_secs(1)).await;
    tx.send(true).ok();
    join(worker).await;
}

fn reads_blobs() -> Arc<dyn CompactionExtractor> {
    Arc::new(MapBlobsExtractor::new(AssetKind::Doc))
}

/// Moves a version's bookkeeping into the past: superseded `superseded` ago, due for a check since `due`.
async fn age(pool: &PgPool, version: Uuid, superseded: &str, due: &str) {
    sqlx::query(
        "UPDATE crdt_snapshots SET superseded_at = now() - $2::interval, \
         repin_at = now() - $3::interval WHERE id = $1",
    )
    .bind(version)
    .bind(superseded)
    .bind(due)
    .execute(pool)
    .await
    .unwrap();
}

/// Whether the next check of a version lies between `from` and `to` from now.
async fn next_check_in(pool: &PgPool, version: Uuid, from: &str, to: &str) -> bool {
    sqlx::query_scalar(
        "SELECT repin_at BETWEEN now() + $2::interval AND now() + $3::interval \
         FROM crdt_snapshots WHERE id = $1",
    )
    .bind(version)
    .bind(from)
    .bind(to)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// A document whose first version names a blob that was still uploading, and which was edited and
/// compacted since: the version is superseded without its pin.
async fn superseded_without_its_pin() -> (Doc, Uuid, Uuid) {
    let doc = Doc::new().await;
    let blob = pending_blob(doc.pool(), doc.org, 10).await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one"), writer.blob_entry("pic", blob)])
        .await;
    let version = doc.name("With picture").await.id;
    doc.write(&[writer.blob_remove("pic")]).await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    (doc, version, blob)
}

#[tokio::test]
async fn b26_a_compaction_off_a_kept_head_hands_the_missing_pin_to_the_version() {
    let (doc, version, _) = superseded_without_its_pin().await;
    let kept = bookkeeping(doc.pool(), version).await;
    assert!(kept.superseded && kept.pins_incomplete, "{kept:?}");
    let row = head(doc.pool(), doc.asset).await.unwrap();
    assert!(!row.pins_incomplete, "the new head names no blob");
    let current = bookkeeping(doc.pool(), row.current_snapshot_id.unwrap()).await;
    assert!(!current.superseded && !current.pins_incomplete);
    doc.db.finish().await;
}

#[tokio::test]
async fn p8_the_pointer_moves_the_marks_whoever_writes_it() {
    let doc = Doc::new().await;
    let mut ids = Vec::new();
    for kind in ["checkpoint", "checkpoint", "working"] {
        ids.push(
            support::insert_snapshot(doc.pool(), &Snap::new(doc.org, doc.asset, kind, 4)).await,
        );
    }
    support::insert_head(
        doc.pool(),
        doc.org,
        doc.asset,
        HeadSeed {
            current: Some(ids[0]),
            ..HeadSeed::empty()
        },
    )
    .await;
    let point = async |to: Option<Uuid>, flag: bool| {
        sqlx::query(
            "UPDATE crdt_heads SET current_snapshot_id = $2, pins_incomplete = $3 WHERE asset_id = $1",
        )
        .bind(doc.asset)
        .bind(to)
        .bind(flag)
        .execute(doc.pool())
        .await
        .unwrap();
    };
    let marks = async |id: Uuid| {
        let row = bookkeeping(doc.pool(), id).await;
        (row.superseded, row.pins_incomplete)
    };
    point(Some(ids[0]), true).await;
    assert_eq!(
        marks(ids[0]).await,
        (false, false),
        "the pointer did not move"
    );
    point(Some(ids[1]), false).await;
    assert_eq!(
        marks(ids[0]).await,
        (true, true),
        "it takes the flag the head had"
    );
    point(Some(ids[0]), true).await;
    assert_eq!(marks(ids[0]).await, (false, false), "a head again");
    assert_eq!(marks(ids[1]).await, (true, false));
    point(Some(ids[2]), false).await;
    point(None, false).await;
    assert_eq!(
        marks(ids[2]).await,
        (false, false),
        "a working row is never superseded"
    );
    doc.db.finish().await;
}

#[tokio::test]
async fn b27_a_superseded_version_gets_its_pin_once_the_blob_is_ready() {
    let (doc, version, blob) = superseded_without_its_pin().await;
    make_ready(doc.pool(), doc.org, blob).await;
    one_poll(doc.pool(), reads_blobs()).await;
    assert!(
        pins_of(doc.pool(), version).await.is_empty(),
        "not due in the first minute"
    );

    age(doc.pool(), version, "2 minutes", "1 minute").await;
    one_poll(doc.pool(), reads_blobs()).await;
    assert_eq!(pins_of(doc.pool(), version).await, BTreeSet::from([blob]));
    let row = bookkeeping(doc.pool(), version).await;
    assert!(row.superseded && !row.pins_incomplete);
    doc.db.finish().await;
}

#[tokio::test]
async fn b27_a_blob_still_uploading_keeps_the_flag_and_waits_longer_each_time() {
    let (doc, version, blob) = superseded_without_its_pin().await;
    // An upload may finish after its expiry, so an expired one is not given up.
    sqlx::query("UPDATE blobs SET expires_at = now() - interval '1 day' WHERE id = $1")
        .bind(blob)
        .execute(doc.pool())
        .await
        .unwrap();
    // (superseded ago, the next check is at least and at most this far away)
    let cases = [
        ("10 seconds", "50 seconds", "1 minute"),
        ("8 minutes", "7 minutes", "9 minutes"),
        // A cancelled upload is reclaimed after an hour, so the wait stays well below it.
        ("20 hours", "29 minutes", "30 minutes"),
        // No upload is still running a day later.
        ("10 days", "359 minutes", "6 hours"),
    ];
    for (superseded, from, to) in cases {
        age(doc.pool(), version, superseded, "1 second").await;
        one_poll(doc.pool(), reads_blobs()).await;
        assert!(
            next_check_in(doc.pool(), version, from, to).await,
            "superseded {superseded} ago"
        );
    }
    assert!(bookkeeping(doc.pool(), version).await.superseded);
    doc.db.finish().await;
}

#[tokio::test]
async fn b27_a_rename_does_not_move_the_next_check() {
    let (doc, version, _) = superseded_without_its_pin().await;
    let next_check = async || -> String {
        sqlx::query_scalar("SELECT repin_at::text FROM crdt_snapshots WHERE id = $1")
            .bind(version)
            .fetch_one(doc.pool())
            .await
            .unwrap()
    };
    let before = next_check().await;
    doc.store
        .name_version(&doc.scope(), version, "Renamed", &Allow::default())
        .await
        .unwrap();
    assert_eq!(next_check().await, before);
    doc.db.finish().await;
}

/// Fails on every document whose body is `one`.
struct FailsOnOne;

impl CompactionExtractor for FailsOnOne {
    fn kind(&self) -> AssetKind {
        AssetKind::Doc
    }

    fn extract(&self, doc: &yrs::Doc) -> Result<ExtractedContent, ExtractError> {
        if body_text(doc) == "one" {
            return Err(ExtractError("forced failure".to_owned()));
        }
        MapBlobsExtractor::new(AssetKind::Doc).extract(doc)
    }
}

#[tokio::test]
async fn b27_a_version_that_fails_waits_its_turn_and_does_not_stop_the_next() {
    let (doc, broken, _) = superseded_without_its_pin().await;
    let blob = support::blob(doc.pool(), doc.org, 10).await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("two"), writer.blob_entry("late", blob)])
        .await;
    let fine = doc.name("Second").await.id;
    doc.name("Third").await;
    sqlx::query("DELETE FROM crdt_snapshot_blob_pins WHERE snapshot_id = $1")
        .bind(fine)
        .execute(doc.pool())
        .await
        .unwrap();
    sqlx::query("UPDATE crdt_snapshots SET repin_at = now() WHERE id = $1")
        .bind(fine)
        .execute(doc.pool())
        .await
        .unwrap();
    age(doc.pool(), broken, "20 minutes", "20 minutes").await;
    age(doc.pool(), fine, "10 minutes", "10 minutes").await;

    one_poll(doc.pool(), Arc::new(FailsOnOne)).await;
    assert_eq!(pins_of(doc.pool(), fine).await, BTreeSet::from([blob]));
    assert!(
        next_check_in(doc.pool(), broken, "19 minutes", "21 minutes").await,
        "the failed version waits before its next check"
    );
    doc.db.finish().await;
}

#[tokio::test]
async fn b27_a_version_whose_kind_has_no_extractor_is_left_alone() {
    let (doc, version, blob) = superseded_without_its_pin().await;
    make_ready(doc.pool(), doc.org, blob).await;
    age(doc.pool(), version, "1 hour", "1 hour").await;
    one_poll(
        doc.pool(),
        Arc::new(MapBlobsExtractor::new(AssetKind::Sheet)),
    )
    .await;
    let untouched: bool = sqlx::query_scalar(
        "SELECT repin_at < now() - interval '59 minutes' FROM crdt_snapshots WHERE id = $1",
    )
    .bind(version)
    .fetch_one(doc.pool())
    .await
    .unwrap();
    assert!(untouched);
    assert_eq!(snapshots(doc.pool(), doc.asset).await.len(), 2);
    doc.db.finish().await;
}

#[tokio::test]
async fn the_backfill_marks_old_superseded_versions_and_leaves_heads_and_working_rows() {
    let doc = Doc::new().await;
    let mut ids = Vec::new();
    for snap in [
        Snap::new(doc.org, doc.asset, "checkpoint", 4),
        Snap::new(doc.org, doc.asset, "named", 4).named("Old"),
        Snap::new(doc.org, doc.asset, "working", 4),
        Snap::new(doc.org, doc.asset, "checkpoint", 4),
    ] {
        ids.push(support::insert_snapshot(doc.pool(), &snap).await);
    }
    support::insert_head(
        doc.pool(),
        doc.org,
        doc.asset,
        HeadSeed {
            current: Some(ids[3]),
            ..HeadSeed::empty()
        },
    )
    .await;

    // The statement as the migration holds it, on rows written the way the old server wrote them.
    let migration =
        include_str!("../../../../migrations/20270123100000_crdt_heads_supersede_trigger.sql");
    let start = migration
        .find("UPDATE crdt_snapshots s\n")
        .expect("the migration has its backfill");
    sqlx::raw_sql(&migration[start..])
        .execute(doc.pool())
        .await
        .unwrap();

    let mut marks = Vec::new();
    for id in ids {
        let row = bookkeeping(doc.pool(), id).await;
        marks.push((row.superseded, row.pins_incomplete));
    }
    assert_eq!(
        marks,
        [(true, true), (true, true), (false, false), (false, false)]
    );
    doc.db.finish().await;
}
