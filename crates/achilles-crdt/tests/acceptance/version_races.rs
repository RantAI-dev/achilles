//! Naming the live state against a writer that lands between its read phase and the head lock, and
//! against one that holds the head. The guard double writes at exactly that point, so each
//! interleaving is the same on every run. Written before the build; do not edit to make a test pass.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use achilles_crdt::{
    BoxFuture, CompactKind, CompactOutcome, INITIAL_GENERATION, SnapshotKind, VersionError,
};
use sqlx::PgPool;
use uuid::Uuid;

use crate::compaction_support::{
    self, Writer, append, head, join, pins_of, snapshots, update_seqs,
};
use crate::duplicate_race::wait_for_lock_waits;
use crate::support;
use crate::version_support::{Allow, Between, Doc, bookkeeping};

/// A write that appends one text update to the asset.
fn append_text(
    doc: &Doc,
    updates: Vec<Vec<u8>>,
) -> impl Fn(usize) -> BoxFuture<'static, ()> + Send + Sync + use<> {
    let (pool, org, asset) = (doc.pool().clone(), doc.org, doc.asset);
    move |attempt| {
        let (pool, update) = (pool.clone(), updates[attempt].clone());
        Box::pin(async move {
            let store = compaction_support::store(&pool);
            append(&store, org, asset, INITIAL_GENERATION, &[update]).await;
        })
    }
}

/// A write that compacts the asset, so the head's snapshot and compacted seq move.
fn compact(
    pool: PgPool,
    asset: Uuid,
    updates: Vec<Vec<u8>>,
    org: Uuid,
) -> impl Fn(usize) -> BoxFuture<'static, ()> + Send + Sync {
    move |attempt| {
        let (pool, update) = (pool.clone(), updates[attempt].clone());
        Box::pin(async move {
            let store = compaction_support::store(&pool);
            append(&store, org, asset, INITIAL_GENERATION, &[update]).await;
            assert!(matches!(
                store.compact(asset, CompactKind::Working).await.unwrap(),
                CompactOutcome::Compacted { .. }
            ));
        })
    }
}

#[tokio::test]
async fn an_update_after_the_merge_stays_pending_and_the_version_is_not_current() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let guard = Between::new(1, append_text(&doc, vec![writer.text(" two")]));
    let version = doc
        .store
        .name_live_state(&doc.scope(), "Draft", &guard)
        .await
        .unwrap();

    assert_eq!(
        guard.inner.checks.load(Ordering::SeqCst),
        1,
        "a grown tail needs no retry"
    );
    assert!(!version.is_current);
    let row = head(doc.pool(), doc.asset).await.unwrap();
    assert_eq!(
        (row.last_seq, row.compacted_seq, row.pending_count),
        (2, 1, 1)
    );
    assert!(row.pending_since);
    assert_eq!(update_seqs(doc.pool(), doc.asset, 1).await, vec![2]);
    assert_eq!(doc.text().await, "one two");
    doc.db.finish().await;
}

#[tokio::test]
async fn an_update_after_a_read_that_saw_nothing_pending_is_merged_into_the_version() {
    for with_head in [true, false] {
        let doc = Doc::new().await;
        let mut writer = Writer::default();
        let mut expected = String::new();
        if with_head {
            doc.write(&[writer.text("one ")]).await;
            doc.store
                .compact(doc.asset, CompactKind::Working)
                .await
                .unwrap();
            expected.push_str("one ");
        }
        expected.push_str("late");
        let guard = Between::new(1, append_text(&doc, vec![writer.text("late")]));
        let version = doc
            .store
            .name_live_state(&doc.scope(), "Draft", &guard)
            .await
            .unwrap();

        assert_eq!(
            guard.inner.checks.load(Ordering::SeqCst),
            2,
            "with_head: {with_head}"
        );
        assert!(version.is_current);
        let row = head(doc.pool(), doc.asset).await.unwrap();
        assert_eq!(row.current_snapshot_id, Some(version.id));
        assert_eq!(row.last_seq, row.compacted_seq);
        assert_eq!(doc.text().await, expected);
        doc.db.finish().await;
    }
}

#[tokio::test]
async fn a_compaction_in_between_makes_the_naming_merge_again_and_loses_nothing() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let write = compact(
        doc.pool().clone(),
        doc.asset,
        vec![writer.text(" two")],
        doc.org,
    );
    let guard = Between::new(1, write);
    let version = doc
        .store
        .name_live_state(&doc.scope(), "Draft", &guard)
        .await
        .unwrap();

    assert_eq!(guard.inner.checks.load(Ordering::SeqCst), 2);
    let rows = snapshots(doc.pool(), doc.asset).await;
    assert_eq!(rows.len(), 1, "the losing attempt left no row: {rows:?}");
    assert_eq!(rows[0].id, version.id);
    assert_eq!(doc.text().await, "one two");
    doc.db.finish().await;
}

#[tokio::test]
async fn a_head_that_moves_before_every_attempt_ends_in_contended_and_writes_no_version() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("0")]).await;
    let updates: Vec<Vec<u8>> = ["1", "2", "3", "4"]
        .map(|chunk| writer.text(chunk))
        .to_vec();
    let guard = Between::new(4, compact(doc.pool().clone(), doc.asset, updates, doc.org));
    let err = doc
        .store
        .name_live_state(&doc.scope(), "Draft", &guard)
        .await
        .unwrap_err();

    assert!(matches!(err, VersionError::Contended), "{err:?}");
    assert_eq!(guard.inner.checks.load(Ordering::SeqCst), 4);
    assert!(guard.inner.changes.lock().unwrap().is_empty());
    let rows = snapshots(doc.pool(), doc.asset).await;
    assert_eq!(
        rows.iter().map(|r| r.kind.as_str()).collect::<Vec<_>>(),
        ["working"]
    );
    assert_eq!(doc.text().await, "01234");
    doc.db.finish().await;
}

#[tokio::test]
async fn a_name_given_in_between_is_not_overwritten() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    let write = {
        let (pool, scope) = (doc.pool().clone(), doc.scope());
        move |_| -> BoxFuture<'static, ()> {
            let (pool, scope) = (pool.clone(), scope.clone());
            Box::pin(async move {
                compaction_support::store(&pool)
                    .name_live_state(&scope, "Draft A", &Allow::default())
                    .await
                    .unwrap();
            })
        }
    };
    let second = doc
        .store
        .name_live_state(&doc.scope(), "Draft B", &Between::new(1, write))
        .await
        .unwrap();

    let names: Vec<Option<String>> = snapshots(doc.pool(), doc.asset)
        .await
        .into_iter()
        .map(|row| row.name)
        .collect();
    assert_eq!(
        names,
        [Some("Draft A".to_owned()), Some("Draft B".to_owned())]
    );
    assert_eq!(second.kind, SnapshotKind::Named);
    let row = head(doc.pool(), doc.asset).await.unwrap();
    assert_eq!(row.current_snapshot_id, Some(second.id));
    doc.db.finish().await;
}

#[tokio::test]
async fn naming_waits_for_a_writer_that_holds_the_head_and_then_sees_its_update() {
    let doc = Arc::new(Doc::new().await);
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    doc.store.checkpoint(doc.asset).await.unwrap();
    let mut holder = doc.pool().begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crdt_heads WHERE asset_id = $1 FOR UPDATE")
        .bind(doc.asset)
        .execute(&mut *holder)
        .await
        .unwrap();
    let naming = tokio::spawn({
        let doc = doc.clone();
        async move { doc.name("Draft").await }
    });
    wait_for_lock_waits(doc.pool(), 1).await;
    let late = writer.text(" two");
    sqlx::query(
        "INSERT INTO crdt_updates (id, org_id, asset_id, generation, seq, payload) \
         VALUES ($1, $2, $3, 1, 2, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(doc.org)
    .bind(doc.asset)
    .bind(&late)
    .execute(&mut *holder)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE crdt_heads SET last_seq = 2, pending_count = 1, pending_bytes = $2, \
         pending_since = now(), dirty_since = now() WHERE asset_id = $1",
    )
    .bind(doc.asset)
    .bind(i64::try_from(late.len()).unwrap())
    .execute(&mut *holder)
    .await
    .unwrap();
    holder.commit().await.unwrap();

    let version = join(naming).await;
    assert!(version.is_current);
    assert_eq!(doc.text().await, "one two");
    let row = head(doc.pool(), doc.asset).await.unwrap();
    assert_eq!((row.last_seq, row.compacted_seq), (2, 2));
    assert_eq!(snapshots(doc.pool(), doc.asset).await.len(), 2);
    Arc::try_unwrap(doc).ok().unwrap().db.finish().await;
}

/// A `blob.reclaim` holds the blob's row, then its delete checks the pins. The merge that replaces a
/// working snapshot must not have deleted the pin it waits on while it waits for that row itself.
#[tokio::test]
async fn a_reclaim_of_a_kept_blob_in_the_middle_of_a_merge_does_not_deadlock() {
    for named in [true, false] {
        let doc = Arc::new(Doc::new().await);
        let blob = support::blob(doc.pool(), doc.org, 10).await;
        let mut writer = Writer::default();
        doc.write(&[writer.blob_entry("pic", blob)]).await;
        doc.store
            .compact(doc.asset, CompactKind::Working)
            .await
            .unwrap();
        doc.write(&[writer.text("one")]).await;

        let mut reclaim = doc.pool().begin().await.unwrap();
        sqlx::query("SELECT 1 FROM blobs WHERE id = $1 FOR UPDATE")
            .bind(blob)
            .execute(&mut *reclaim)
            .await
            .unwrap();
        let merging = tokio::spawn({
            let doc = doc.clone();
            async move {
                if named {
                    doc.name("Draft").await;
                } else {
                    doc.store
                        .compact(doc.asset, CompactKind::Working)
                        .await
                        .unwrap();
                }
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

        join(merging).await;
        let row = head(doc.pool(), doc.asset).await.unwrap();
        let current = row.current_snapshot_id.unwrap();
        assert_eq!(
            pins_of(doc.pool(), current).await,
            BTreeSet::from([blob]),
            "named: {named}"
        );
        assert_eq!(snapshots(doc.pool(), doc.asset).await.len(), 1);
        Arc::try_unwrap(doc).ok().unwrap().db.finish().await;
    }
}

#[tokio::test]
async fn naming_appends_and_compactions_at_once_lose_no_update_and_no_name() {
    let doc = Arc::new(Doc::new().await);
    let mut writer = Writer::default();
    let updates: Vec<Vec<u8>> = (0..60).map(|i| writer.key(&format!("k{i}"), "v")).collect();
    let appending = tokio::spawn({
        let doc = doc.clone();
        async move {
            for update in updates {
                doc.write(&[update]).await;
            }
        }
    });
    let compacting = tokio::spawn({
        let doc = doc.clone();
        async move {
            for _ in 0..15 {
                doc.store
                    .compact(doc.asset, CompactKind::Working)
                    .await
                    .unwrap();
            }
        }
    });
    let mut named = Vec::new();
    for i in 0..10 {
        // Contended is a legal answer here; the caller of the API gets a 503 and tries again.
        match doc
            .store
            .name_live_state(&doc.scope(), &format!("v{i}"), &Allow::default())
            .await
        {
            Ok(version) => named.push(version.id),
            Err(VersionError::Contended) => {}
            Err(err) => panic!("{err:?}"),
        }
    }
    join(appending).await;
    join(compacting).await;

    let state = doc.store.load_state(doc.org, doc.asset).await.unwrap();
    let keys = compaction_support::key_names(&compaction_support::replay(&state));
    assert_eq!(keys.len(), 60);
    assert!(!named.is_empty());
    let current = head(doc.pool(), doc.asset)
        .await
        .unwrap()
        .current_snapshot_id;
    for id in named {
        let row = bookkeeping(doc.pool(), id).await;
        assert_eq!(row.kind, "named");
        assert_eq!(row.superseded, Some(id) != current);
    }
    Arc::try_unwrap(doc).ok().unwrap().db.finish().await;
}
