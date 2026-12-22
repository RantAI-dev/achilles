//! Version history, the store side of list and naming. Numbers are the behaviours of the plan.
//! Written before the build; do not edit to make a test pass.

use std::collections::BTreeSet;
use std::sync::atomic::Ordering;

use achilles_crdt::{
    CompactKind, INITIAL_GENERATION, SnapshotKind, VersionChange, VersionDenied, VersionError,
    VersionScope,
};
use uuid::Uuid;

use crate::compaction_support::{
    Writer, append, content_updated_rows, head, make_ready, payload_rows, pending_blob, pins_of,
    reclaim_blobs, restore_to_self, snapshots, update_seqs,
};
use crate::support;
use crate::version_support::{Allow, Doc, Refuse, bookkeeping};

#[tokio::test]
async fn b5_b8_a_document_with_no_head_lists_nothing_at_generation_one() {
    let doc = Doc::new().await;
    let page = doc
        .store
        .list_versions(doc.org, doc.asset, None, 50)
        .await
        .unwrap();
    assert!(page.versions.is_empty());
    assert!(page.next.is_none());
    assert_eq!(page.generation, INITIAL_GENERATION);
    doc.db.finish().await;
}

#[tokio::test]
async fn b6_the_list_leaves_out_working_rows_and_reads_no_payload() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let kept = doc.name("Kept").await;
    doc.write(&[writer.text(" two")]).await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    // With every payload gone, a list that touched them would fail or drop the row.
    sqlx::query("DELETE FROM crdt_snapshot_payloads WHERE asset_id = $1")
        .bind(doc.asset)
        .execute(doc.pool())
        .await
        .unwrap();

    let page = doc
        .store
        .list_versions(doc.org, doc.asset, None, 50)
        .await
        .unwrap();
    assert_eq!(snapshots(doc.pool(), doc.asset).await.len(), 2);
    let ids: Vec<Uuid> = page.versions.iter().map(|v| v.id).collect();
    assert_eq!(ids, vec![kept.id]);
    assert!(!page.versions[0].is_current, "the head is the working row");
    doc.db.finish().await;
}

#[tokio::test]
async fn b5_rows_of_one_millisecond_are_neither_skipped_nor_repeated() {
    let doc = Doc::new().await;
    let mut made = Vec::new();
    for name in ["a", "b", "c", "d", "e"] {
        made.push(doc.name(name).await.id);
    }
    // Five versions inside one millisecond: two share a microsecond, so the id decides between them.
    // created_at is immutable, so the trigger is off for this setup.
    let mut tx = doc.pool().begin().await.unwrap();
    sqlx::raw_sql("ALTER TABLE crdt_snapshots DISABLE TRIGGER trg_crdt_snapshots_immutable")
        .execute(&mut *tx)
        .await
        .unwrap();
    for (id, micros) in made.iter().zip([100, 200, 200, 300, 400]) {
        sqlx::query(
            "UPDATE crdt_snapshots SET created_at = \
             timestamptz '2026-12-20T08:00:00Z' + $2 * interval '1 microsecond' WHERE id = $1",
        )
        .bind(id)
        .bind(f64::from(micros))
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    sqlx::raw_sql("ALTER TABLE crdt_snapshots ENABLE TRIGGER trg_crdt_snapshots_immutable")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let mut seen = Vec::new();
    let mut after = None;
    loop {
        let page = doc
            .store
            .list_versions(doc.org, doc.asset, after.as_ref(), 1)
            .await
            .unwrap();
        seen.extend(page.versions.iter().map(|v| v.id));
        after = page.next;
        if after.is_none() {
            break;
        }
    }
    made.reverse();
    assert_eq!(seen, made);
    doc.db.finish().await;
}

#[tokio::test]
async fn b10_naming_a_checkpoint_promotes_it_and_a_second_name_renames_it() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    doc.store.checkpoint(doc.asset).await.unwrap();
    let id = snapshots(doc.pool(), doc.asset).await[0].id;
    let before = head(doc.pool(), doc.asset).await;
    let other = support::member(doc.pool(), doc.org).await;

    let guard = Allow::default();
    let named = doc
        .store
        .name_version(&doc.scope(), id, "Draft", &guard)
        .await
        .unwrap();
    assert_eq!((named.id, named.kind), (id, SnapshotKind::Named));
    assert_eq!(named.name.as_deref(), Some("Draft"));
    assert_eq!(named.named_by.map(|by| by.id), Some(doc.actor));
    assert!(named.is_current);
    let scope = VersionScope {
        actor_id: other,
        ..doc.scope()
    };
    let renamed = doc
        .store
        .name_version(&scope, id, "Final", &guard)
        .await
        .unwrap();
    assert_eq!(renamed.name.as_deref(), Some("Final"));
    assert_eq!(renamed.named_by.map(|by| by.id), Some(other));

    assert_eq!(snapshots(doc.pool(), doc.asset).await.len(), 1);
    assert_eq!(head(doc.pool(), doc.asset).await, before);
    assert_eq!(
        *guard.changes.lock().unwrap(),
        vec![
            VersionChange::Named {
                version_id: id,
                name: "Draft".to_owned()
            },
            VersionChange::Named {
                version_id: id,
                name: "Final".to_owned()
            },
        ]
    );
    doc.db.finish().await;
}

#[tokio::test]
async fn b11_a_working_missing_or_foreign_row_is_not_found_and_stays_as_it_was() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    let working = snapshots(doc.pool(), doc.asset).await[0].id;
    let other = support::asset(doc.pool(), doc.org, doc.actor, "doc").await;
    let elsewhere = doc
        .store
        .name_live_state(
            &VersionScope {
                asset_id: other,
                ..doc.scope()
            },
            "Elsewhere",
            &Allow::default(),
        )
        .await
        .unwrap()
        .id;

    for id in [working, elsewhere, Uuid::now_v7()] {
        let err = doc
            .store
            .name_version(&doc.scope(), id, "Draft", &Allow::default())
            .await
            .unwrap_err();
        assert!(matches!(err, VersionError::NotFound), "{err:?}");
    }
    assert_eq!(bookkeeping(doc.pool(), working).await.kind, "working");
    assert_eq!(
        snapshots(doc.pool(), other).await[0].name.as_deref(),
        Some("Elsewhere")
    );
    doc.db.finish().await;
}

#[tokio::test]
async fn b12_pending_updates_merge_into_a_named_head_and_the_working_head_goes() {
    let doc = Doc::new().await;
    let kept_blob = support::blob(doc.pool(), doc.org, 10).await;
    let dropped_blob = support::blob(doc.pool(), doc.org, 10).await;
    let mut writer = Writer::default();
    doc.write(&[
        writer.text("one"),
        writer.blob_entry("keep", kept_blob),
        writer.blob_entry("drop", dropped_blob),
    ])
    .await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    doc.write(&[writer.text(" two"), writer.blob_remove("drop")])
        .await;

    let version = doc.name("Draft").await;
    let rows = snapshots(doc.pool(), doc.asset).await;
    assert_eq!(
        rows.len(),
        1,
        "the superseded working head is deleted: {rows:?}"
    );
    assert_eq!((rows[0].id, rows[0].kind.as_str()), (version.id, "named"));
    let row = head(doc.pool(), doc.asset).await.unwrap();
    assert_eq!(row.current_snapshot_id, Some(version.id));
    assert_eq!(
        (
            row.last_seq,
            row.compacted_seq,
            row.pending_count,
            row.pending_bytes
        ),
        (5, 5, 0, 0)
    );
    assert!(!row.pending_since && !row.dirty_since && row.last_checkpoint_at);
    assert!(
        update_seqs(doc.pool(), doc.asset, INITIAL_GENERATION)
            .await
            .is_empty()
    );
    assert_eq!(
        pins_of(doc.pool(), version.id).await,
        BTreeSet::from([kept_blob])
    );
    assert!(
        reclaim_blobs(doc.pool(), doc.org)
            .await
            .contains(&dropped_blob.to_string())
    );
    let events = content_updated_rows(doc.pool(), doc.org).await;
    let last = events.last().unwrap();
    assert_eq!(last.payload["reason"], "named");
    assert_eq!(last.payload["snapshotId"], version.id.to_string());
    assert_eq!(doc.text().await, "one two");
    doc.db.finish().await;
}

#[tokio::test]
async fn b13_a_working_or_current_checkpoint_head_is_named_in_place() {
    for kind in [CompactKind::Working, CompactKind::Checkpoint] {
        let doc = Doc::new().await;
        let blob = pending_blob(doc.pool(), doc.org, 10).await;
        let mut writer = Writer::default();
        doc.write(&[writer.text("one"), writer.blob_entry("pic", blob)])
            .await;
        doc.store.compact(doc.asset, kind).await.unwrap();
        let id = snapshots(doc.pool(), doc.asset).await[0].id;
        let events = content_updated_rows(doc.pool(), doc.org).await.len();

        let version = doc.name("Draft").await;
        assert_eq!(version.id, id, "{kind:?}");
        assert!(version.is_current);
        assert_eq!(snapshots(doc.pool(), doc.asset).await.len(), 1);
        let row = head(doc.pool(), doc.asset).await.unwrap();
        assert!(
            row.pins_incomplete,
            "the worker still owes the head its pin"
        );
        assert!(!row.dirty_since && row.last_checkpoint_at);
        assert_eq!(
            content_updated_rows(doc.pool(), doc.org).await.len(),
            events
        );
        // The worker's re-pin still works on the named head.
        make_ready(doc.pool(), doc.org, blob).await;
        doc.store
            .compact(doc.asset, CompactKind::Working)
            .await
            .unwrap();
        assert_eq!(pins_of(doc.pool(), id).await, BTreeSet::from([blob]));
        doc.db.finish().await;
    }
}

#[tokio::test]
async fn b14_a_named_head_or_one_of_an_earlier_generation_gets_a_new_row_beside_it() {
    for earlier_generation in [false, true] {
        let doc = Doc::new().await;
        let blob = support::blob(doc.pool(), doc.org, 10).await;
        let mut writer = Writer::default();
        doc.write(&[writer.text("one"), writer.blob_entry("pic", blob)])
            .await;
        doc.store.checkpoint(doc.asset).await.unwrap();
        let first = snapshots(doc.pool(), doc.asset).await[0].id;
        let generation = if earlier_generation {
            restore_to_self(&doc.store, doc.pool(), doc.org, doc.asset).await
        } else {
            assert_eq!(doc.name("First").await.id, first);
            INITIAL_GENERATION
        };
        let events = content_updated_rows(doc.pool(), doc.org).await.len();

        let second = doc.name("First").await;
        assert_ne!(second.id, first);
        let rows = snapshots(doc.pool(), doc.asset).await;
        assert_eq!(rows.len(), 2);
        let new = rows.iter().find(|row| row.id == second.id).unwrap();
        let row = head(doc.pool(), doc.asset).await.unwrap();
        assert_eq!(
            (new.generation, new.compacted_seq),
            (generation, row.compacted_seq)
        );
        assert_eq!(row.current_snapshot_id, Some(second.id));
        assert_eq!(
            row.generation, generation,
            "only a restore bumps the generation"
        );
        assert_eq!(payload_rows(doc.pool(), doc.asset).await, 2);
        assert_eq!(pins_of(doc.pool(), first).await, BTreeSet::from([blob]));
        assert_eq!(pins_of(doc.pool(), second.id).await, BTreeSet::from([blob]));
        assert!(bookkeeping(doc.pool(), first).await.superseded);
        assert!(!bookkeeping(doc.pool(), second.id).await.superseded);
        assert_eq!(
            content_updated_rows(doc.pool(), doc.org).await.len(),
            events
        );
        assert_eq!(doc.text().await, "one");
        doc.db.finish().await;
    }
}

#[tokio::test]
async fn b14_the_copy_keeps_the_heads_missing_pin_on_both_rows() {
    let doc = Doc::new().await;
    let blob = pending_blob(doc.pool(), doc.org, 10).await;
    let mut writer = Writer::default();
    doc.write(&[writer.blob_entry("pic", blob)]).await;
    let first = doc.name("First").await.id;
    let second = doc.name("Second").await.id;
    assert!(head(doc.pool(), doc.asset).await.unwrap().pins_incomplete);
    assert!(bookkeeping(doc.pool(), first).await.pins_incomplete);
    assert!(!bookkeeping(doc.pool(), second).await.pins_incomplete);
    doc.db.finish().await;
}

#[tokio::test]
async fn b16_a_document_nobody_edited_is_named_and_can_be_edited_after() {
    let doc = Doc::new().await;
    let version = doc.name("Blank").await;
    assert!(version.is_current);
    assert_eq!(version.kind, SnapshotKind::Named);
    let row = head(doc.pool(), doc.asset).await.unwrap();
    assert_eq!((row.generation, row.last_seq, row.compacted_seq), (1, 0, 0));
    assert!(content_updated_rows(doc.pool(), doc.org).await.is_empty());
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    assert_eq!(doc.text().await, "one");
    doc.db.finish().await;
}

#[tokio::test]
async fn b16_a_restored_blank_version_loads_as_an_empty_document() {
    let doc = Doc::new().await;
    doc.name("Blank").await;
    let generation = restore_to_self(&doc.store, doc.pool(), doc.org, doc.asset).await;
    let mut writer = Writer::default();
    append(
        &doc.store,
        doc.org,
        doc.asset,
        generation,
        &[writer.text("after")],
    )
    .await;
    assert_eq!(doc.text().await, "after");
    doc.db.finish().await;
}

#[tokio::test]
async fn b4_a_refusal_or_a_failed_audit_row_writes_nothing() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    doc.store.checkpoint(doc.asset).await.unwrap();
    doc.write(&[writer.text(" two")]).await;
    let id = snapshots(doc.pool(), doc.asset).await[0].id;
    let before = (
        head(doc.pool(), doc.asset).await,
        snapshots(doc.pool(), doc.asset).await,
        content_updated_rows(doc.pool(), doc.org).await.len(),
    );
    for at_record in [false, true] {
        let guard = Refuse { at_record };
        let errors = [
            doc.store
                .name_version(&doc.scope(), id, "Draft", &guard)
                .await
                .unwrap_err(),
            doc.store
                .name_live_state(&doc.scope(), "Draft", &guard)
                .await
                .unwrap_err(),
        ];
        for err in errors {
            match err {
                VersionError::Denied(VersionDenied::Forbidden) => assert!(!at_record),
                VersionError::Denied(VersionDenied::Failed(_)) => assert!(at_record),
                other => panic!("unexpected error: {other:?}"),
            }
        }
    }
    let after = (
        head(doc.pool(), doc.asset).await,
        snapshots(doc.pool(), doc.asset).await,
        content_updated_rows(doc.pool(), doc.org).await.len(),
    );
    assert_eq!(after, before);
    doc.db.finish().await;
}

#[tokio::test]
async fn b11_a_missing_asset_is_not_found_before_the_guard_is_asked() {
    let doc = Doc::new().await;
    let guard = Allow::default();
    let scope = VersionScope {
        asset_id: Uuid::now_v7(),
        ..doc.scope()
    };
    let err = doc
        .store
        .name_live_state(&scope, "Draft", &guard)
        .await
        .unwrap_err();
    assert!(matches!(err, VersionError::NotFound), "{err:?}");
    assert_eq!(guard.checks.load(Ordering::SeqCst), 0);
    doc.db.finish().await;
}

#[tokio::test]
async fn b13_an_s3_checkpoint_of_the_current_generation_is_named_in_place_without_its_bytes() {
    let doc = Doc::new().await;
    let snap = support::Snap::new(doc.org, doc.asset, "checkpoint", 9).in_s3();
    let id = support::insert_snapshot(doc.pool(), &snap).await;
    support::insert_head(
        doc.pool(),
        doc.org,
        doc.asset,
        support::HeadSeed {
            current: Some(id),
            ..support::HeadSeed::empty()
        },
    )
    .await;
    assert_eq!(doc.name("Tiered").await.id, id);
    doc.db.finish().await;
}
