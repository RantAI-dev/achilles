//! Acceptance items 24 and 25 of plan section 5: a checkpoint is a compaction of kind `Checkpoint`,
//! and promotion turns a `working` head into a `checkpoint` under the same id, with its own
//! conflict and no-op paths. Each test panics in todo!() until slice B lands the bodies. Written by
//! slice TB before the build; do not edit to make a test pass.

use std::collections::BTreeSet;

use achilles_crdt::{CompactKind, CompactOutcome, Prepared};

use crate::compaction_support::{
    RecordingReleaser, Writer, append, content_updated_rows, doc_asset, head, make_ready,
    pending_blob, pins_of, set_kind, set_named, snapshots, store,
};

#[tokio::test]
async fn a_checkpoint_merges_into_a_checkpoint_row_and_sets_last_checkpoint_at() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.text("one")]).await;

    let snapshot = match store.checkpoint(asset).await.unwrap() {
        CompactOutcome::Compacted {
            snapshot_id,
            compacted_seq,
        } => {
            assert_eq!(compacted_seq, 1);
            snapshot_id
        }
        other => panic!("expected Compacted, got {other:?}"),
    };

    let rows = snapshots(&db.pool, asset).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (rows[0].id, rows[0].kind.as_str()),
        (snapshot, "checkpoint")
    );
    let row = head(&db.pool, asset).await.unwrap();
    assert!(row.last_checkpoint_at);
    assert!(!row.dirty_since, "nothing is newer than the checkpoint");
    assert!(!row.pending_since);
    let events = content_updated_rows(&db.pool, org).await;
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].payload["reason"], "checkpoint");
    db.finish().await;
}

#[tokio::test]
async fn a_checkpoint_with_a_newer_update_keeps_dirty_since_and_pending_since() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[writer.text("one"), writer.text("two")],
    )
    .await;
    let prepared = store
        .prepare_compaction(asset, CompactKind::Checkpoint)
        .await
        .unwrap();
    append(&store, org, asset, 1, &[writer.text("three")]).await;

    let outcome = store.commit_compaction(prepared).await.unwrap();

    assert!(
        matches!(
            outcome,
            CompactOutcome::Compacted {
                compacted_seq: 2,
                ..
            }
        ),
        "got {outcome:?}"
    );
    let row = head(&db.pool, asset).await.unwrap();
    assert_eq!(
        (row.last_seq, row.compacted_seq, row.pending_count),
        (3, 2, 1)
    );
    assert!(row.pending_since, "seq 3 is not compacted yet");
    assert!(row.dirty_since, "seq 3 is newer than the checkpoint");
    assert!(row.last_checkpoint_at);
    db.finish().await;
}

#[tokio::test]
async fn promotion_turns_the_working_head_into_a_checkpoint_under_the_same_id() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.text("one")]).await;
    let working = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };
    assert!(
        head(&db.pool, asset).await.unwrap().dirty_since,
        "the append set dirty_since"
    );

    let outcome = store.checkpoint(asset).await.unwrap();

    assert_eq!(
        outcome,
        CompactOutcome::Promoted {
            snapshot_id: working
        }
    );
    let rows = snapshots(&db.pool, asset).await;
    assert_eq!(rows.len(), 1, "no new row for a promotion: {rows:?}");
    assert_eq!((rows[0].id, rows[0].kind.as_str()), (working, "checkpoint"));
    let row = head(&db.pool, asset).await.unwrap();
    assert_eq!(row.current_snapshot_id, Some(working));
    assert!(!row.dirty_since, "the promotion clears dirty_since");
    assert!(row.last_checkpoint_at);
    assert_eq!(
        content_updated_rows(&db.pool, org).await.len(),
        1,
        "only the working merge wrote an outbox row"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_promotion_conflicted_by_an_append_is_retried_by_the_next_checkpoint() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.text("one")]).await;
    let working = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };
    let prepared = store
        .prepare_compaction(asset, CompactKind::Checkpoint)
        .await
        .unwrap();
    assert!(matches!(prepared, Prepared::Promote(_)), "got {prepared:?}");
    // An append lands between prepare and commit, so last_seq no longer equals compacted_seq.
    append(&store, org, asset, 1, &[writer.text("two")]).await;

    let outcome = store.commit_compaction(prepared).await.unwrap();
    assert_eq!(outcome, CompactOutcome::Conflicted);
    let row = head(&db.pool, asset).await.unwrap();
    assert_eq!(row.current_snapshot_id, Some(working));
    assert!(
        row.dirty_since,
        "a conflicted promotion leaves dirty_since set"
    );

    // The next checkpoint sees the newer update, so it merges rather than promotes.
    let retried = store.checkpoint(asset).await.unwrap();
    let merged = match retried {
        CompactOutcome::Compacted {
            snapshot_id,
            compacted_seq,
        } => {
            assert_eq!(compacted_seq, 2);
            snapshot_id
        }
        other => panic!("expected Compacted on the retry, got {other:?}"),
    };
    let rows = snapshots(&db.pool, asset).await;
    assert_eq!(
        rows.len(),
        1,
        "the working row is replaced by the merge: {rows:?}"
    );
    assert_eq!((rows[0].id, rows[0].kind.as_str()), (merged, "checkpoint"));
    assert!(head(&db.pool, asset).await.unwrap().last_checkpoint_at);
    db.finish().await;
}

#[tokio::test]
async fn a_promotion_after_another_promotion_returns_nothing_to_do_and_clears_dirty_since() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.text("one")]).await;
    let working = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };
    let prepared = store
        .prepare_compaction(asset, CompactKind::Checkpoint)
        .await
        .unwrap();
    // Another promoter (W4-3b) promotes the row first, so the promote update matches no row.
    set_kind(&db.pool, working, "checkpoint").await;

    let outcome = store.commit_compaction(prepared).await.unwrap();

    assert_eq!(outcome, CompactOutcome::NothingToDo);
    let row = head(&db.pool, asset).await.unwrap();
    assert!(!row.dirty_since, "the head leaves the worker's queue");
    assert_eq!(snapshots(&db.pool, asset).await[0].kind, "checkpoint");
    db.finish().await;
}

#[tokio::test]
async fn a_checkpoint_with_no_updates_on_a_checkpoint_or_named_head_clears_dirty_since() {
    for kind in ["checkpoint", "named"] {
        let (db, org, asset) = doc_asset().await;
        let store = store(&db.pool);
        let mut writer = Writer::default();
        append(&store, org, asset, 1, &[writer.text("one")]).await;
        let snapshot = match store.compact(asset, CompactKind::Working).await.unwrap() {
            CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
            other => panic!("expected Compacted, got {other:?}"),
        };
        // The appends left dirty_since set; the head now has no update after its snapshot.
        assert!(head(&db.pool, asset).await.unwrap().dirty_since);
        if kind == "checkpoint" {
            set_kind(&db.pool, snapshot, "checkpoint").await;
        } else {
            set_named(&db.pool, snapshot, "release").await;
        }

        let outcome = store.checkpoint(asset).await.unwrap();

        assert_eq!(outcome, CompactOutcome::NothingToDo, "kind {kind}");
        let row = head(&db.pool, asset).await.unwrap();
        assert!(!row.dirty_since, "kind {kind}");
        assert_eq!(row.current_snapshot_id, Some(snapshot), "kind {kind}");
        db.finish().await;
    }
}

#[tokio::test]
async fn a_checkpoint_of_an_asset_without_a_head_changes_nothing() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);

    let outcome = store.checkpoint(asset).await.unwrap();

    assert_eq!(outcome, CompactOutcome::NothingToDo);
    assert!(snapshots(&db.pool, asset).await.is_empty());
    assert!(head(&db.pool, asset).await.is_none());
    assert!(content_updated_rows(&db.pool, org).await.is_empty());
    db.finish().await;
}

/// A `working` head whose content names one blob, with no update after the merge. The merge leaves
/// `pins_incomplete` set while the blob is `pending`.
async fn working_head_with_pending_blob(
    store: &achilles_crdt::CrdtStore,
    pool: &sqlx::PgPool,
    org: uuid::Uuid,
    asset: uuid::Uuid,
) -> (uuid::Uuid, uuid::Uuid) {
    let pending = pending_blob(pool, org, 100).await;
    let mut writer = Writer::default();
    append(store, org, asset, 1, &[writer.blob_entry("b", pending)]).await;
    let working = match store.compact(asset, CompactKind::Working).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };
    assert!(head(pool, asset).await.unwrap().pins_incomplete);
    (working, pending)
}

#[tokio::test]
async fn a_checkpoint_promotes_a_working_head_even_while_its_blob_is_still_pending() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let (working, _pending) = working_head_with_pending_blob(&store, &db.pool, org, asset).await;

    let outcome = store.checkpoint(asset).await.unwrap();

    assert_eq!(
        outcome,
        CompactOutcome::Promoted {
            snapshot_id: working
        },
        "a promotion is not a repin-only write"
    );
    let rows = snapshots(&db.pool, asset).await;
    assert_eq!(
        (rows.len(), rows[0].id, rows[0].kind.as_str()),
        (1, working, "checkpoint")
    );
    let row = head(&db.pool, asset).await.unwrap();
    assert!(!row.dirty_since, "the promotion clears dirty_since");
    assert!(row.last_checkpoint_at);
    assert!(row.pins_incomplete, "the blob is still pending");
    db.finish().await;
}

#[tokio::test]
async fn a_checkpoint_promotes_a_working_head_and_pins_the_blob_that_became_ready() {
    let (db, org, asset) = doc_asset().await;
    let releaser = RecordingReleaser::new();
    let store = store(&db.pool).with_reservation_releaser(releaser.clone());
    let (working, pending) = working_head_with_pending_blob(&store, &db.pool, org, asset).await;
    make_ready(&db.pool, org, pending).await;

    let outcome = store.checkpoint(asset).await.unwrap();

    assert_eq!(
        outcome,
        CompactOutcome::Promoted {
            snapshot_id: working
        }
    );
    assert_eq!(
        snapshots(&db.pool, asset).await[0].kind,
        "checkpoint",
        "the same row, promoted"
    );
    assert_eq!(pins_of(&db.pool, working).await, BTreeSet::from([pending]));
    let row = head(&db.pool, asset).await.unwrap();
    assert!(!row.pins_incomplete, "the only referenced blob is pinned");
    assert!(!row.dirty_since);
    let calls = releaser.calls();
    assert_eq!(
        calls.last().unwrap().blob_ids,
        BTreeSet::from([pending]),
        "the releaser saw exactly the blob the repin pinned: {calls:?}"
    );
    db.finish().await;
}
