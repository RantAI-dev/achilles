//! Acceptance items 13, 14, 18 to 23 and 25a of plan section 5: prepare, the merge, the commit and
//! its compare-and-set, the pins and the releaser, the outbox row, the previous snapshot kinds and
//! re-pinning. Each test panics in todo!() until slice B lands the bodies. Written by slice TB before
//! the build; do not edit to make a test pass.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::test_support::MapBlobsExtractor;
use achilles_crdt::{
    CompactKind, CompactOutcome, CompactionExtractor, CrdtConfig, CrdtError, CrdtStore,
    ExtractError, ExtractedContent, Prepared,
};
use tokio::runtime::Handle;
use tokio::sync::Notify;
use uuid::Uuid;
use yrs::Doc;

use crate::compaction_support::{
    RecordingReleaser, Writer, append, body_text, content_updated_rows, doc_asset, head,
    make_ready, payload_rows, pending_blob, pin_rows, pins_of, reclaim_blobs, replay, set_kind,
    snapshots, store, update_seqs,
};
use crate::support;

#[tokio::test]
async fn prepare_without_a_head_is_nothing_to_do_and_a_missing_asset_is_gone() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);

    let prepared = store
        .prepare_compaction(asset, CompactKind::Working)
        .await
        .unwrap();
    assert!(
        matches!(prepared, Prepared::Nothing(CompactOutcome::NothingToDo)),
        "got {prepared:?}"
    );
    let missing = store
        .prepare_compaction(Uuid::now_v7(), CompactKind::Working)
        .await
        .unwrap();
    assert!(
        matches!(missing, Prepared::Nothing(CompactOutcome::Gone)),
        "got {missing:?}"
    );
    assert_eq!(support::rows(&db.pool, "crdt_snapshots", org).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn an_asset_kind_without_an_extractor_is_never_compacted_and_writes_nothing() {
    let (db, org, asset) = doc_asset().await;
    let bare = CrdtStore::new(db.pool.clone());
    let mut writer = Writer::default();
    append(&bare, org, asset, 1, &[writer.text("hello")]).await;

    let err = bare
        .prepare_compaction(asset, CompactKind::Working)
        .await
        .expect_err("no extractor for doc");
    assert!(
        matches!(err, CrdtError::NoExtractor(AssetKind::Doc)),
        "got {err:?}"
    );
    let err = bare
        .compact(asset, CompactKind::Working)
        .await
        .expect_err("no extractor for doc");
    assert!(
        matches!(err, CrdtError::NoExtractor(AssetKind::Doc)),
        "got {err:?}"
    );
    assert_eq!(snapshots(&db.pool, asset).await.len(), 0);
    assert_eq!(update_seqs(&db.pool, asset, 1).await, vec![1]);
    let row = head(&db.pool, asset).await.unwrap();
    assert_eq!((row.last_seq, row.compacted_seq), (1, 0));
    assert_eq!(row.current_snapshot_id, None);
    db.finish().await;
}

#[tokio::test]
async fn a_working_compaction_with_no_updates_is_nothing_to_do() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.text("one")]).await;
    store.compact(asset, CompactKind::Working).await.unwrap();

    let prepared = store
        .prepare_compaction(asset, CompactKind::Working)
        .await
        .unwrap();
    assert!(
        matches!(prepared, Prepared::Nothing(CompactOutcome::NothingToDo)),
        "got {prepared:?}"
    );
    assert_eq!(snapshots(&db.pool, asset).await.len(), 1);
    db.finish().await;
}

#[tokio::test]
async fn a_working_merge_writes_a_snapshot_moves_the_head_and_prunes_the_updates() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[writer.text("hello "), writer.text("world")],
    )
    .await;

    let outcome = store.compact(asset, CompactKind::Working).await.unwrap();
    let snapshot_id = match outcome {
        CompactOutcome::Compacted {
            snapshot_id,
            compacted_seq,
        } => {
            assert_eq!(compacted_seq, 2);
            snapshot_id
        }
        other => panic!("expected Compacted, got {other:?}"),
    };

    let rows = snapshots(&db.pool, asset).await;
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0].id, snapshot_id);
    assert_eq!(rows[0].kind, "working");
    assert_eq!((rows[0].generation, rows[0].compacted_seq), (1, 2));
    assert!(rows[0].size_bytes > 0);
    assert_eq!(payload_rows(&db.pool, asset).await, 1);

    let row = head(&db.pool, asset).await.unwrap();
    assert_eq!(row.current_snapshot_id, Some(snapshot_id));
    assert_eq!((row.generation, row.last_seq, row.compacted_seq), (1, 2, 2));
    assert_eq!((row.pending_count, row.pending_bytes), (0, 0));
    assert!(!row.pending_since, "nothing is pending after the merge");
    assert!(row.last_compacted_at);
    assert!(
        !row.last_checkpoint_at,
        "a working merge is not a checkpoint"
    );
    assert!(
        row.dirty_since,
        "a working merge leaves dirty_since to the appends"
    );
    assert!(update_seqs(&db.pool, asset, 1).await.is_empty());

    let state = store.load_state(org, asset).await.unwrap();
    assert_eq!(state.current_snapshot_id, Some(snapshot_id));
    assert!(state.updates.is_empty());
    assert_eq!(body_text(&replay(&state)), "hello world");
    db.finish().await;
}

#[tokio::test]
async fn a_merge_with_pending_structs_is_refused_and_writes_nothing() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    let _predecessor = writer.text("a"); // never stored, so the next update has a missing origin
    let successor = writer.text("b");
    append(&store, org, asset, 1, &[successor]).await;

    let err = store
        .compact(asset, CompactKind::Working)
        .await
        .expect_err("a pending struct");
    assert!(matches!(err, CrdtError::PendingStructs), "got {err:?}");
    assert_eq!(snapshots(&db.pool, asset).await.len(), 0);
    assert_eq!(update_seqs(&db.pool, asset, 1).await, vec![1]);
    let row = head(&db.pool, asset).await.unwrap();
    assert_eq!((row.compacted_seq, row.current_snapshot_id), (0, None));
    db.finish().await;
}

#[tokio::test]
async fn a_merged_state_over_max_snapshot_bytes_is_too_large_and_the_updates_stay() {
    let (db, org, asset) = doc_asset().await;
    let config = CrdtConfig {
        max_snapshot_bytes: 16,
        ..CrdtConfig::default()
    };
    let store = store(&db.pool).with_config(config);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[writer.text("a body that is longer than sixteen bytes")],
    )
    .await;

    let err = store
        .compact(asset, CompactKind::Working)
        .await
        .expect_err("over the limit");
    assert!(matches!(err, CrdtError::SnapshotTooLarge), "got {err:?}");
    assert_eq!(snapshots(&db.pool, asset).await.len(), 0);
    assert_eq!(update_seqs(&db.pool, asset, 1).await, vec![1]);
    db.finish().await;
}

#[tokio::test]
async fn a_new_working_merge_deletes_the_previous_working_snapshot_with_its_payload_and_pins() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let blob = support::blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[writer.text("one"), writer.blob_entry("pic", blob)],
    )
    .await;
    let first = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };
    assert_eq!(pins_of(&db.pool, first).await, BTreeSet::from([blob]));

    append(&store, org, asset, 1, &[writer.text("two")]).await;
    let second = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };

    let rows = snapshots(&db.pool, asset).await;
    assert_eq!(rows.len(), 1, "the previous working row is gone: {rows:?}");
    assert_eq!(rows[0].id, second);
    assert_eq!(payload_rows(&db.pool, asset).await, 1);
    assert_eq!(pins_of(&db.pool, second).await, BTreeSet::from([blob]));
    assert!(
        reclaim_blobs(&db.pool, org).await.is_empty(),
        "the blob is still referenced"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_previous_checkpoint_is_kept_with_its_pins_when_a_working_merge_follows() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let blob = support::blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[writer.text("one"), writer.blob_entry("pic", blob)],
    )
    .await;
    let checkpoint = match store.checkpoint(asset).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };

    append(&store, org, asset, 1, &[writer.text("two")]).await;
    let working = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };

    let rows = snapshots(&db.pool, asset).await;
    assert_eq!(rows.len(), 2, "{rows:?}");
    let kept = rows.iter().find(|row| row.id == checkpoint).unwrap();
    assert_eq!(kept.kind, "checkpoint");
    assert_eq!(kept.compacted_seq, 2);
    assert_eq!(pins_of(&db.pool, checkpoint).await, BTreeSet::from([blob]));
    assert_eq!(
        head(&db.pool, asset).await.unwrap().current_snapshot_id,
        Some(working)
    );
    db.finish().await;
}

#[tokio::test]
async fn a_previous_named_snapshot_is_kept_with_its_pins_when_a_merge_follows() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let blob = support::blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[writer.text("one"), writer.blob_entry("pic", blob)],
    )
    .await;
    let first = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };
    crate::compaction_support::set_named(&db.pool, first, "v1").await;

    append(&store, org, asset, 1, &[writer.blob_remove("pic")]).await;
    store.compact(asset, CompactKind::Working).await.unwrap();

    let rows = snapshots(&db.pool, asset).await;
    let named = rows.iter().find(|row| row.id == first).unwrap();
    assert_eq!(
        (named.kind.as_str(), named.name.as_deref()),
        ("named", Some("v1"))
    );
    assert_eq!(pins_of(&db.pool, first).await, BTreeSet::from([blob]));
    assert!(
        reclaim_blobs(&db.pool, org).await.is_empty(),
        "a named snapshot still pins the blob"
    );
    db.finish().await;
}

#[tokio::test]
async fn reclaim_is_scheduled_for_each_old_working_pin_the_new_snapshot_drops() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let kept = support::blob(&db.pool, org, 100).await;
    let dropped = support::blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[
            writer.blob_entry("kept", kept),
            writer.blob_entry("dropped", dropped),
        ],
    )
    .await;
    store.compact(asset, CompactKind::Working).await.unwrap();

    append(&store, org, asset, 1, &[writer.blob_remove("dropped")]).await;
    let second = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };

    assert_eq!(pins_of(&db.pool, second).await, BTreeSet::from([kept]));
    assert_eq!(
        reclaim_blobs(&db.pool, org).await,
        BTreeSet::from([dropped.to_string()])
    );
    db.finish().await;
}

#[tokio::test]
async fn a_dropped_blob_another_snapshot_still_pins_gets_a_reclaim_job() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let blob = support::blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.blob_entry("pic", blob)]).await;
    store.compact(asset, CompactKind::Working).await.unwrap();

    // A non-current checkpoint row that also pins the blob.
    let other =
        support::insert_snapshot(&db.pool, &support::Snap::new(org, asset, "checkpoint", 10)).await;
    support::insert_pin(&db.pool, org, asset, other, blob).await;

    append(&store, org, asset, 1, &[writer.blob_remove("pic")]).await;
    store.compact(asset, CompactKind::Working).await.unwrap();

    // The job goes out even though `other` still pins the blob: no pin check runs, because a
    // check under READ COMMITTED can race. The pin FK keeps a pinned blob through `blob.reclaim`.
    assert!(pins_of(&db.pool, other).await.contains(&blob));
    assert_eq!(
        reclaim_blobs(&db.pool, org).await,
        BTreeSet::from([blob.to_string()])
    );
    db.finish().await;
}

#[tokio::test]
async fn release_pinned_gets_exactly_the_ready_pinned_ids_before_the_pins_are_inserted() {
    let (db, org, asset) = doc_asset().await;
    let releaser = RecordingReleaser::new();
    let store = store(&db.pool).with_reservation_releaser(releaser.clone());
    let first = support::blob(&db.pool, org, 100).await;
    let second = support::blob(&db.pool, org, 100).await;
    let pending = pending_blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[
            writer.blob_entry("a", first),
            writer.blob_entry("b", second),
            writer.blob_entry("c", pending),
        ],
    )
    .await;

    store.compact(asset, CompactKind::Working).await.unwrap();

    let calls = releaser.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(calls[0].org, org);
    assert_eq!(calls[0].blob_ids, BTreeSet::from([first, second]));
    assert_eq!(
        calls[0].pins_visible, 0,
        "the release runs before the pin inserts"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_pending_blob_gets_no_pin_keeps_its_reservation_and_sets_pins_incomplete() {
    let (db, org, asset) = doc_asset().await;
    let releaser = RecordingReleaser::new();
    let store = store(&db.pool).with_reservation_releaser(releaser.clone());
    let ready = support::blob(&db.pool, org, 100).await;
    let pending = pending_blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[
            writer.blob_entry("a", ready),
            writer.blob_entry("b", pending),
        ],
    )
    .await;

    let snapshot = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };

    assert_eq!(pins_of(&db.pool, snapshot).await, BTreeSet::from([ready]));
    let calls = releaser.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(calls[0].blob_ids, BTreeSet::from([ready]));
    assert!(head(&db.pool, asset).await.unwrap().pins_incomplete);
    db.finish().await;
}

#[tokio::test]
async fn a_blob_that_becomes_ready_is_pinned_by_a_repin_with_no_further_edit() {
    let (db, org, asset) = doc_asset().await;
    let releaser = RecordingReleaser::new();
    let store = store(&db.pool).with_reservation_releaser(releaser.clone());
    let pending = pending_blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.blob_entry("b", pending)]).await;
    let snapshot = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };
    assert!(pins_of(&db.pool, snapshot).await.is_empty());

    make_ready(&db.pool, org, pending).await;
    let outcome = store.compact(asset, CompactKind::Working).await.unwrap();

    assert_eq!(
        outcome,
        CompactOutcome::NothingToDo,
        "a repin writes no snapshot"
    );
    assert_eq!(pins_of(&db.pool, snapshot).await, BTreeSet::from([pending]));
    assert_eq!(snapshots(&db.pool, asset).await.len(), 1, "no new snapshot");
    let calls = releaser.calls();
    assert_eq!(calls.last().unwrap().blob_ids, BTreeSet::from([pending]));
    assert!(!head(&db.pool, asset).await.unwrap().pins_incomplete);
    db.finish().await;
}

#[tokio::test]
async fn a_repin_keeps_pins_incomplete_while_the_blob_is_still_pending() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let pending = pending_blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.blob_entry("b", pending)]).await;
    let snapshot = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };

    let outcome = store.compact(asset, CompactKind::Working).await.unwrap();

    assert_eq!(outcome, CompactOutcome::NothingToDo);
    assert!(pins_of(&db.pool, snapshot).await.is_empty());
    assert!(head(&db.pool, asset).await.unwrap().pins_incomplete);
    db.finish().await;
}

#[tokio::test]
async fn a_missing_blob_id_is_skipped_without_a_pin_or_an_error() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let ready = support::blob(&db.pool, org, 100).await;
    let missing = Uuid::now_v7();
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[
            writer.blob_entry("a", ready),
            writer.blob_entry("gone", missing),
        ],
    )
    .await;

    let snapshot = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };

    assert_eq!(pins_of(&db.pool, snapshot).await, BTreeSet::from([ready]));
    assert!(
        !head(&db.pool, asset).await.unwrap().pins_incomplete,
        "a missing blob is not pending"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_releaser_error_rolls_the_whole_compaction_back() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool).with_reservation_releaser(RecordingReleaser::failing());
    let ready = support::blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.blob_entry("a", ready)]).await;

    let err = store
        .compact(asset, CompactKind::Working)
        .await
        .expect_err("the releaser fails");
    assert!(matches!(err, CrdtError::Hook(_)), "got {err:?}");

    assert_eq!(snapshots(&db.pool, asset).await.len(), 0);
    assert_eq!(payload_rows(&db.pool, asset).await, 0);
    assert_eq!(pin_rows(&db.pool, org).await, 0);
    assert!(content_updated_rows(&db.pool, org).await.is_empty());
    assert_eq!(update_seqs(&db.pool, asset, 1).await, vec![1]);
    let row = head(&db.pool, asset).await.unwrap();
    assert_eq!((row.compacted_seq, row.current_snapshot_id), (0, None));
    db.finish().await;
}

#[tokio::test]
async fn the_merge_writes_one_content_updated_event_with_the_plan_fields_and_no_text() {
    let (db, org, asset) = doc_asset().await;
    let wake = Arc::new(Notify::new());
    let store = store(&db.pool).with_outbox_wake(wake.clone());
    let ready = support::blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[
            writer.text("secret body text"),
            writer.blob_entry("a", ready),
        ],
    )
    .await;

    let snapshot = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };

    let rows = content_updated_rows(&db.pool, org).await;
    assert_eq!(rows.len(), 1, "{rows:?}");
    let row = &rows[0];
    assert_eq!(row.event_type, "asset.content_updated");
    assert_eq!(row.aggregate_type, "asset");
    assert_eq!(row.aggregate_id, asset);
    assert_eq!(row.org_id, Some(org));
    assert_eq!((row.target_org_id, row.target_user_id), (None, None));
    assert_eq!(row.delivery_mode, "consumer_only");
    let keys: BTreeSet<&str> = row
        .payload
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        BTreeSet::from([
            "assetId",
            "assetKind",
            "generation",
            "snapshotId",
            "compactedSeq",
            "reason",
        ])
    );
    assert_eq!(row.payload["assetId"], asset.to_string());
    assert_eq!(row.payload["assetKind"], "doc");
    assert_eq!(row.payload["generation"], 1);
    assert_eq!(row.payload["snapshotId"], snapshot.to_string());
    assert_eq!(row.payload["compactedSeq"], 2);
    assert_eq!(row.payload["reason"], "working");
    assert!(
        !row.payload.to_string().contains("secret body text"),
        "extracted text stays out of the outbox"
    );
    tokio::time::timeout(Duration::from_secs(1), wake.notified())
        .await
        .expect("the outbox is woken after the commit");
    db.finish().await;
}

#[tokio::test]
async fn a_promotion_between_prepare_and_commit_keeps_the_promoted_row_and_its_pins() {
    let (db, org, asset) = doc_asset().await;
    let releaser = RecordingReleaser::new();
    let store = store(&db.pool).with_reservation_releaser(releaser.clone());
    let blob = support::blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[writer.blob_entry("pic", blob), writer.text("one")],
    )
    .await;
    let previous = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };

    // The newer update drops the blob, so a merge that deleted the previous working row would
    // reclaim it.
    append(
        &store,
        org,
        asset,
        1,
        &[writer.blob_remove("pic"), writer.text("two")],
    )
    .await;
    let prepared = store
        .prepare_compaction(asset, CompactKind::Working)
        .await
        .unwrap();
    set_kind(&db.pool, previous, "checkpoint").await;

    let outcome = store.commit_compaction(prepared).await.unwrap();

    assert!(
        matches!(outcome, CompactOutcome::Compacted { .. }),
        "got {outcome:?}"
    );
    let rows = snapshots(&db.pool, asset).await;
    let kept = rows.iter().find(|row| row.id == previous).unwrap();
    assert_eq!(kept.kind, "checkpoint");
    assert_eq!(pins_of(&db.pool, previous).await, BTreeSet::from([blob]));
    assert!(reclaim_blobs(&db.pool, org).await.is_empty());
    db.finish().await;
}

/// An extractor that, on its first `conflicts` calls, checkpoints the asset and appends one update
/// through a second store before it returns. The outer compaction's commit then finds the head
/// moved and retries.
struct Conflicting {
    inner: MapBlobsExtractor,
    nested: Arc<CrdtStore>,
    org: Uuid,
    asset: Uuid,
    conflicts: AtomicUsize,
    calls: AtomicUsize,
}

impl CompactionExtractor for Conflicting {
    fn kind(&self) -> AssetKind {
        AssetKind::Doc
    }

    fn extract(&self, doc: &Doc) -> Result<ExtractedContent, ExtractError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let injected = self
            .conflicts
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |left| {
                left.checked_sub(1)
            })
            .is_ok();
        if injected {
            let nested = self.nested.clone();
            let (org, asset) = (self.org, self.asset);
            tokio::task::block_in_place(|| {
                Handle::current().block_on(async move {
                    nested.checkpoint(asset).await.unwrap();
                    let mut writer = Writer::default();
                    let update = writer.key("late", "value");
                    nested
                        .append_updates(org, asset, 1, &[update.as_slice()])
                        .await
                        .unwrap();
                });
            });
        }
        self.inner.extract(doc)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_head_moved_during_the_merge_is_retried_and_the_retry_merges_the_newer_update() {
    let (db, org, asset) = doc_asset().await;
    let conflicting = Arc::new(Conflicting {
        inner: MapBlobsExtractor::new(AssetKind::Doc),
        nested: Arc::new(store(&db.pool)),
        org,
        asset,
        conflicts: AtomicUsize::new(1),
        calls: AtomicUsize::new(0),
    });
    let store = CrdtStore::new(db.pool.clone()).with_extractor(conflicting.clone());
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.text("one")]).await;

    let outcome = store.compact(asset, CompactKind::Working).await.unwrap();

    assert_eq!(conflicting.calls.load(Ordering::SeqCst), 2, "one retry");
    match outcome {
        CompactOutcome::Compacted { compacted_seq, .. } => assert_eq!(compacted_seq, 2),
        other => panic!("expected Compacted on the retry, got {other:?}"),
    }
    let rows = snapshots(&db.pool, asset).await;
    assert_eq!(
        rows.len(),
        2,
        "the nested checkpoint and the retried merge: {rows:?}"
    );
    assert_eq!(rows[0].kind, "checkpoint");
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_head_that_moves_on_every_attempt_gives_conflicted_after_three_attempts() {
    let (db, org, asset) = doc_asset().await;
    let conflicting = Arc::new(Conflicting {
        inner: MapBlobsExtractor::new(AssetKind::Doc),
        nested: Arc::new(store(&db.pool)),
        org,
        asset,
        conflicts: AtomicUsize::new(usize::MAX),
        calls: AtomicUsize::new(0),
    });
    let store = CrdtStore::new(db.pool.clone()).with_extractor(conflicting.clone());
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.text("one")]).await;

    let outcome = store.compact(asset, CompactKind::Working).await.unwrap();

    assert_eq!(outcome, CompactOutcome::Conflicted);
    assert_eq!(
        conflicting.calls.load(Ordering::SeqCst),
        3,
        "three attempts in all"
    );
    let rows = snapshots(&db.pool, asset).await;
    assert_eq!(
        rows.len(),
        3,
        "only the nested checkpoints were written: {rows:?}"
    );
    assert!(rows.iter().all(|row| row.kind == "checkpoint"));
    assert_eq!(
        head(&db.pool, asset).await.unwrap().current_snapshot_id,
        Some(rows[2].id)
    );
    db.finish().await;
}
