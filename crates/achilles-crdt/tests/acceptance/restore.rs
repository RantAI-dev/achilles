//! Restoring a version: what the head, the kept rows, the pins, the updates and the outbox hold after
//! it, and what refuses it. Numbers are the behaviours of the plan. Written before the build; do not
//! edit to make a test pass.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use achilles_crdt::{
    CompactKind, CrdtStore, RestoreOutcome, Restored, SnapshotKind, VersionChange, VersionDenied,
    VersionError,
};
use uuid::Uuid;

use crate::compaction_support::{
    self, RecordingReleaser, Writer, body_text, content_updated_rows, head, join, make_ready,
    pending_blob, pins_of, reclaim_blobs, replay, snapshots, update_seqs,
};
use crate::duplicate_race::wait_for_lock_waits;
use crate::support::{self, Snap};
use crate::version_support::{Allow, Doc, Refuse, bookkeeping, patient, refused, restored};

/// A document named at `one`, then edited to `one two`. Returns it with its writer and the version.
async fn edited_after_a_version() -> (Doc, Writer, Uuid) {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let version = doc.name("First").await.id;
    doc.write(&[writer.text(" two")]).await;
    (doc, writer, version)
}

async fn text_of(store: &CrdtStore, doc: &Doc) -> String {
    body_text(&replay(
        &store.load_state(doc.org, doc.asset).await.unwrap(),
    ))
}

#[tokio::test]
async fn b20_pending_updates_are_kept_as_a_checkpoint_and_the_target_is_live() {
    let (doc, _, version) = edited_after_a_version().await;
    let before = content_updated_rows(doc.pool(), doc.org).await.len();
    let guard = Allow::default();
    let done = restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &guard)
            .await,
    );

    assert_eq!(doc.text().await, "one");
    assert_eq!(done.generation, 2);
    assert_eq!(
        (done.version.id, done.version.kind),
        (version, SnapshotKind::Named)
    );
    assert!(done.version.is_current);
    let row = head(doc.pool(), doc.asset).await.unwrap();
    assert_eq!(
        (
            row.generation,
            row.last_seq,
            row.compacted_seq,
            row.pending_count,
            row.pending_bytes
        ),
        (2, 0, 0, 0, 0)
    );
    assert_eq!(row.current_snapshot_id, Some(version));
    assert!(!row.pending_since && !row.dirty_since && !row.pins_incomplete);
    assert!(!row.next_compaction_at);
    assert_eq!(row.compaction_failures, 0);
    assert!(update_seqs(doc.pool(), doc.asset, 1).await.is_empty());

    let previous = done.previous_version_id.unwrap();
    let kept = snapshots(doc.pool(), doc.asset)
        .await
        .into_iter()
        .find(|r| r.id == previous)
        .unwrap();
    assert_eq!(
        (kept.kind.as_str(), kept.generation, kept.compacted_seq),
        ("checkpoint", 1, 2)
    );
    assert!(bookkeeping(doc.pool(), previous).await.superseded);
    assert!(!bookkeeping(doc.pool(), version).await.superseded);

    let events = content_updated_rows(doc.pool(), doc.org).await;
    assert_eq!(events.len(), before + 1);
    let payload = &events.last().unwrap().payload;
    assert_eq!(payload["reason"], "restore");
    assert_eq!(payload["generation"], 2);
    assert_eq!(payload["snapshotId"], version.to_string());
    assert_eq!(
        *guard.changes.lock().unwrap(),
        [VersionChange::Restored {
            version_id: version,
            previous_version_id: Some(previous),
            generation: 2
        }]
    );
    doc.db.finish().await;
}

#[tokio::test]
async fn b20_the_kept_state_can_be_restored_again_and_edited_after() {
    let (doc, _, version) = edited_after_a_version().await;
    let first = restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &Allow::default())
            .await,
    );
    let back = first.previous_version_id.unwrap();
    let second = restored(
        doc.store
            .restore_version(&doc.scope(), back, 2, &Allow::default())
            .await,
    );
    assert_eq!(second.generation, 3);
    assert_eq!(
        second.previous_version_id,
        Some(version),
        "nothing was pending, so no new row"
    );
    assert_eq!(doc.text().await, "one two");
    assert_eq!(snapshots(doc.pool(), doc.asset).await.len(), 2);

    let state = doc.store.load_state(doc.org, doc.asset).await.unwrap();
    let update = support::key_update("after", "restore");
    crate::compaction_support::append(&doc.store, doc.org, doc.asset, state.generation, &[update])
        .await;
    assert_eq!(update_seqs(doc.pool(), doc.asset, 3).await, vec![1]);
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    assert_eq!(doc.text().await, "one two");
    doc.db.finish().await;
}

#[tokio::test]
async fn b20_a_working_head_without_pending_updates_is_promoted() {
    let (doc, _, version) = edited_after_a_version().await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    let working = head(doc.pool(), doc.asset)
        .await
        .unwrap()
        .current_snapshot_id;
    let done = restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &Allow::default())
            .await,
    );
    assert_eq!(done.previous_version_id, working);
    let kept = bookkeeping(doc.pool(), working.unwrap()).await;
    assert_eq!(kept.kind, "checkpoint");
    assert!(kept.superseded);
    doc.db.finish().await;
}

#[tokio::test]
async fn b20_a_promoted_head_that_waits_for_an_upload_is_checked_again_as_a_version() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let version = doc.name("First").await.id;
    let uploading = pending_blob(doc.pool(), doc.org, 10).await;
    doc.write(&[writer.blob_entry("pic", uploading)]).await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    assert!(head(doc.pool(), doc.asset).await.unwrap().pins_incomplete);
    let done = restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &Allow::default())
            .await,
    );
    let kept = bookkeeping(doc.pool(), done.previous_version_id.unwrap()).await;
    assert_eq!(kept.kind, "checkpoint");
    assert!(kept.pins_incomplete);
    assert!(!head(doc.pool(), doc.asset).await.unwrap().pins_incomplete);
    doc.db.finish().await;
}

/// A `blob.reclaim` holds the blob's row, then its delete checks the pins. The restore must not have
/// deleted the working head's pin while it waits for that row itself.
#[tokio::test]
async fn b20_a_reclaim_of_a_kept_blob_in_the_middle_of_a_restore_does_not_deadlock() {
    let doc = Arc::new(Doc::new().await);
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let version = doc.name("First").await.id;
    let blob = support::blob(doc.pool(), doc.org, 10).await;
    doc.write(&[writer.blob_entry("pic", blob)]).await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    doc.write(&[writer.text(" two")]).await;

    let mut reclaim = doc.pool().begin().await.unwrap();
    sqlx::query("SELECT 1 FROM blobs WHERE id = $1 FOR UPDATE")
        .bind(blob)
        .execute(&mut *reclaim)
        .await
        .unwrap();
    let restoring = tokio::spawn({
        let doc = doc.clone();
        async move {
            doc.store
                .restore_version(&doc.scope(), version, 1, &Allow::default())
                .await
        }
    });
    wait_for_lock_waits(doc.pool(), 1).await;
    support::expect_sqlstate(
        sqlx::query("DELETE FROM blobs WHERE id = $1")
            .bind(blob)
            .execute(&mut *reclaim)
            .await,
        "23503",
    );
    reclaim.rollback().await.unwrap();
    let done = restored(join(restoring).await);
    assert_eq!(
        pins_of(doc.pool(), done.previous_version_id.unwrap()).await,
        BTreeSet::from([blob])
    );
    Arc::try_unwrap(doc).ok().unwrap().db.finish().await;
}

#[tokio::test]
async fn b20_a_working_head_with_pending_updates_is_replaced_and_its_dropped_blob_reclaimed() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let version = doc.name("First").await.id;
    let blob = support::blob(doc.pool(), doc.org, 10).await;
    doc.write(&[writer.blob_entry("pic", blob)]).await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    let working = head(doc.pool(), doc.asset)
        .await
        .unwrap()
        .current_snapshot_id
        .unwrap();
    assert_eq!(pins_of(doc.pool(), working).await, BTreeSet::from([blob]));
    doc.write(&[writer.blob_remove("pic")]).await;

    let done = restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &Allow::default())
            .await,
    );
    let rows = snapshots(doc.pool(), doc.asset).await;
    assert!(rows.iter().all(|r| r.id != working), "{rows:?}");
    assert!(
        pins_of(doc.pool(), done.previous_version_id.unwrap())
            .await
            .is_empty()
    );
    assert_eq!(
        reclaim_blobs(doc.pool(), doc.org).await,
        BTreeSet::from([blob.to_string()])
    );
    doc.db.finish().await;
}

#[tokio::test]
async fn b20_the_replaced_state_pins_its_ready_blob_and_waits_for_the_one_still_uploading() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let version = doc.name("First").await.id;
    let ready = support::blob(doc.pool(), doc.org, 10).await;
    let uploading = pending_blob(doc.pool(), doc.org, 10).await;
    doc.write(&[
        writer.blob_entry("a", ready),
        writer.blob_entry("b", uploading),
    ])
    .await;

    let done = restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &Allow::default())
            .await,
    );
    let previous = done.previous_version_id.unwrap();
    assert_eq!(pins_of(doc.pool(), previous).await, BTreeSet::from([ready]));
    assert!(bookkeeping(doc.pool(), previous).await.pins_incomplete);
    assert!(!head(doc.pool(), doc.asset).await.unwrap().pins_incomplete);
    doc.db.finish().await;
}

#[tokio::test]
async fn b20_the_head_is_flagged_for_a_blob_the_target_lacks_only_while_the_blob_exists() {
    for deleted in [false, true] {
        let doc = Doc::new().await;
        let mut writer = Writer::default();
        let blob = pending_blob(doc.pool(), doc.org, 10).await;
        doc.write(&[writer.text("one"), writer.blob_entry("pic", blob)])
            .await;
        let version = doc.name("With picture").await.id;
        doc.write(&[writer.blob_remove("pic")]).await;
        if deleted {
            sqlx::query("DELETE FROM blobs WHERE id = $1")
                .bind(blob)
                .execute(doc.pool())
                .await
                .unwrap();
        }
        restored(
            doc.store
                .restore_version(&doc.scope(), version, 1, &Allow::default())
                .await,
        );
        let row = head(doc.pool(), doc.asset).await.unwrap();
        assert_eq!(row.pins_incomplete, !deleted, "deleted: {deleted}");
        assert!(!bookkeeping(doc.pool(), version).await.pins_incomplete);
        doc.db.finish().await;
    }
}

/// Left to the worker, the pin could be put off by restoring to and fro until the blob is reclaimed.
#[tokio::test]
async fn b20_a_blob_that_became_ready_is_pinned_by_the_restore_itself() {
    let doc = Doc::new().await;
    let releaser = RecordingReleaser::new();
    let store =
        patient(compaction_support::store(doc.pool())).with_reservation_releaser(releaser.clone());
    let mut writer = Writer::default();
    let uploaded = pending_blob(doc.pool(), doc.org, 10).await;
    doc.write(&[writer.text("one"), writer.blob_entry("a", uploaded)])
        .await;
    let version = doc.name("With picture").await.id;
    let replaced = support::blob(doc.pool(), doc.org, 10).await;
    doc.write(&[writer.blob_remove("a"), writer.blob_entry("b", replaced)])
        .await;
    make_ready(doc.pool(), doc.org, uploaded).await;

    let done = restored(
        store
            .restore_version(&doc.scope(), version, 1, &Allow::default())
            .await,
    );
    let previous = done.previous_version_id.unwrap();
    assert_eq!(
        pins_of(doc.pool(), version).await,
        BTreeSet::from([uploaded])
    );
    assert_eq!(
        pins_of(doc.pool(), previous).await,
        BTreeSet::from([replaced])
    );
    assert!(!head(doc.pool(), doc.asset).await.unwrap().pins_incomplete);
    // One call for both, before any pin: a second one would lock the storage row after the blobs.
    let calls = releaser.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(calls[0].blob_ids, BTreeSet::from([uploaded, replaced]));
    assert_eq!(calls[0].pins_visible, 0);
    doc.db.finish().await;
}

#[tokio::test]
async fn b20_a_blob_that_became_ready_is_pinned_also_when_nothing_was_pending() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    let blob = pending_blob(doc.pool(), doc.org, 10).await;
    doc.write(&[writer.text("one"), writer.blob_entry("pic", blob)])
        .await;
    let version = doc.name("With picture").await.id;
    make_ready(doc.pool(), doc.org, blob).await;
    restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &Allow::default())
            .await,
    );
    assert_eq!(pins_of(doc.pool(), version).await, BTreeSet::from([blob]));
    assert!(!head(doc.pool(), doc.asset).await.unwrap().pins_incomplete);
    doc.db.finish().await;
}

#[tokio::test]
async fn b18_restoring_the_live_version_is_a_restore_like_any_other() {
    let (doc, _, version) = edited_after_a_version().await;
    let done = restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &Allow::default())
            .await,
    );
    let again = restored(
        doc.store
            .restore_version(&doc.scope(), version, done.generation, &Allow::default())
            .await,
    );
    assert_eq!(
        (again.generation, again.previous_version_id),
        (3, Some(version))
    );
    assert_eq!(doc.text().await, "one");
    doc.db.finish().await;
}

#[tokio::test]
async fn b18_a_stale_generation_is_refused_before_a_missing_version_and_changes_nothing() {
    let (doc, _, version) = edited_after_a_version().await;
    let before = (
        head(doc.pool(), doc.asset).await,
        snapshots(doc.pool(), doc.asset).await,
    );
    let missing = Uuid::now_v7();
    for (target, generation, stale) in [(version, 2, true), (missing, 2, true), (missing, 1, false)]
    {
        let guard = Allow::default();
        let err = refused(
            doc.store
                .restore_version(&doc.scope(), target, generation, &guard)
                .await,
        );
        match err {
            VersionError::StaleGeneration => assert!(stale),
            VersionError::NotFound => assert!(!stale),
            other => panic!("{other:?}"),
        }
        assert!(guard.changes.lock().unwrap().is_empty());
    }
    assert_eq!(
        before,
        (
            head(doc.pool(), doc.asset).await,
            snapshots(doc.pool(), doc.asset).await
        )
    );
    doc.db.finish().await;
}

#[tokio::test]
async fn b18_a_working_row_a_foreign_row_and_a_document_without_a_head_are_not_found() {
    let doc = Doc::new().await;
    assert!(matches!(
        refused(
            doc.store
                .restore_version(&doc.scope(), Uuid::now_v7(), 1, &Allow::default())
                .await
        ),
        VersionError::NotFound
    ));
    assert!(matches!(
        refused(
            doc.store
                .restore_version(&doc.scope(), Uuid::now_v7(), 2, &Allow::default())
                .await
        ),
        VersionError::StaleGeneration
    ));
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    let working = head(doc.pool(), doc.asset)
        .await
        .unwrap()
        .current_snapshot_id
        .unwrap();
    let sibling = support::asset(doc.pool(), doc.org, doc.actor, "doc").await;
    let foreign =
        support::insert_snapshot(doc.pool(), &Snap::new(doc.org, sibling, "checkpoint", 4)).await;
    for target in [working, foreign] {
        assert!(matches!(
            refused(
                doc.store
                    .restore_version(&doc.scope(), target, 1, &Allow::default())
                    .await
            ),
            VersionError::NotFound
        ));
    }
    doc.db.finish().await;
}

#[tokio::test]
async fn b19_a_version_whose_bytes_are_damaged_never_becomes_the_head() {
    let (doc, _, _) = edited_after_a_version().await;
    let broken =
        support::insert_snapshot(doc.pool(), &Snap::new(doc.org, doc.asset, "checkpoint", 4)).await;
    support::insert_payload(doc.pool(), doc.org, doc.asset, broken, b"junk").await;
    let err = refused(
        doc.store
            .restore_version(&doc.scope(), broken, 1, &Allow::default())
            .await,
    );
    assert!(matches!(err, VersionError::Storage(_)), "{err:?}");
    assert_eq!(head(doc.pool(), doc.asset).await.unwrap().generation, 1);
    assert_eq!(doc.text().await, "one two");
    doc.db.finish().await;
}

#[tokio::test]
async fn b4_a_refused_restore_or_a_failed_audit_row_writes_nothing() {
    for at_record in [false, true] {
        let (doc, _, version) = edited_after_a_version().await;
        let err = refused(
            doc.store
                .restore_version(&doc.scope(), version, 1, &Refuse { at_record })
                .await,
        );
        match err {
            VersionError::Denied(VersionDenied::Forbidden) => assert!(!at_record),
            VersionError::Denied(VersionDenied::Failed(_)) => assert!(at_record),
            other => panic!("{other:?}"),
        }
        assert_eq!(text_of(&doc.store, &doc).await, "one two");
        assert_eq!(head(doc.pool(), doc.asset).await.unwrap().generation, 1);
        assert_eq!(snapshots(doc.pool(), doc.asset).await.len(), 1);
        doc.db.finish().await;
    }
}

#[tokio::test]
async fn b20_a_blank_version_restores_to_an_empty_document() {
    let doc = Doc::new().await;
    let blank = doc.name("Blank").await.id;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let done: Restored = restored(
        doc.store
            .restore_version(&doc.scope(), blank, 1, &Allow::default())
            .await,
    );
    assert_eq!(doc.text().await, "");
    assert!(done.previous_version_id.is_some());
    doc.db.finish().await;
}

#[tokio::test]
async fn b20_one_attempt_is_enough_when_nobody_writes() {
    let (doc, _, version) = edited_after_a_version().await;
    let guard = Allow::default();
    assert!(matches!(
        doc.store
            .restore_version(&doc.scope(), version, 1, &guard)
            .await,
        RestoreOutcome::Settled(Ok(_))
    ));
    assert_eq!(guard.checks.load(Ordering::SeqCst), 1);
    doc.db.finish().await;
}
