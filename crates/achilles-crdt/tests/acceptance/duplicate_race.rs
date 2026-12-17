//! A duplicate that meets a writer or a snapshot store it does not control (W4-21 B3, B5, B7 and
//! B10). An open duplicate holds `FOR KEY SHARE` on the source head: a compaction waits for it, and an
//! append does not. The copy keeps the state the duplicate read. A source snapshot that the pg store
//! cannot read is refused, and an object store that serves its bytes lands the copy in pg.

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_core::workspace_hooks::{AssetDuplicateHook, BoxFuture};
use achilles_crdt::{
    CompactKind, CompactOutcome, CrdtDuplicateHook, CrdtError, INITIAL_GENERATION, PgSnapshotStore,
    SnapshotMeta, SnapshotStore, StorageBackend,
};
use sqlx::{PgConnection, PgPool};
use tokio::time::sleep;
use uuid::Uuid;

use crate::compaction_support::{
    self, Writer, append, body_text, content_updated_rows, doc_asset, head, key_names,
    payload_rows, replay, update_seqs,
};
use crate::duplicate::{SourceRows, dup_of, duplicate, open_duplicate, payload_of, snapshot_rows};
use crate::support::{self, HeadSeed, Snap};

/// Polls `pg_stat_activity` until `count` backends of this database wait on a lock. Fails after 5 s.
async fn wait_for_lock_waits(pool: &PgPool, count: i64) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting >= count {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "{count} backend(s) never waited on a lock; saw {waiting}"
        );
        sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn an_append_to_the_source_is_not_blocked_by_an_open_duplicate() {
    let (db, org, source) = doc_asset().await;
    let store = compaction_support::store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text("one")],
    )
    .await;

    let (mut tx, copy, kind) = open_duplicate(&db.pool, org, source).await;
    CrdtDuplicateHook::default()
        .duplicate(&mut *tx, &dup_of(org, source, copy, kind))
        .await
        .unwrap();

    // The caller's transaction is still open here.
    let late = support::key_update("late", "yes");
    let ack = tokio::time::timeout(
        Duration::from_secs(2),
        store.append_updates(org, source, INITIAL_GENERATION, &[late.as_slice()]),
    )
    .await
    .expect("the append finished within 2 s while the duplicate was open")
    .unwrap();
    assert_eq!(ack.first_seq, 2);
    tx.commit().await.unwrap();

    assert_eq!(
        update_seqs(&db.pool, copy, INITIAL_GENERATION).await,
        vec![1],
        "the late update is not in the copy"
    );
    assert_eq!(
        update_seqs(&db.pool, source, INITIAL_GENERATION).await,
        vec![1, 2],
        "the late update is in the source"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_source_compaction_waits_for_an_open_duplicate() {
    let (db, org, source) = doc_asset().await;
    let store = Arc::new(compaction_support::store(&db.pool));
    let mut writer = Writer::default();
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text("one")],
    )
    .await;
    assert!(matches!(
        store.compact(source, CompactKind::Working).await.unwrap(),
        CompactOutcome::Compacted { .. }
    ));
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text(" two")],
    )
    .await;
    let before = replay(&store.load_state(org, source).await.unwrap());
    let (before_text, before_keys) = (body_text(&before), key_names(&before));

    let prepared = store
        .prepare_compaction(source, CompactKind::Working)
        .await
        .unwrap();
    let (mut tx, copy, kind) = open_duplicate(&db.pool, org, source).await;
    CrdtDuplicateHook::default()
        .duplicate(&mut *tx, &dup_of(org, source, copy, kind))
        .await
        .unwrap();

    let committing = tokio::spawn({
        let store = store.clone();
        async move { store.commit_compaction(prepared).await }
    });
    wait_for_lock_waits(&db.pool, 1).await;
    tx.commit().await.unwrap();

    let outcome = compaction_support::join(committing).await.unwrap();
    assert!(
        matches!(outcome, CompactOutcome::Compacted { .. }),
        "the compaction runs after the duplicate: {outcome:?}"
    );
    let copied = replay(&store.load_state(org, copy).await.unwrap());
    assert_eq!(body_text(&copied), before_text);
    assert_eq!(key_names(&copied), before_keys);
    db.finish().await;
}

#[tokio::test]
async fn an_s3_snapshot_is_refused_and_nothing_is_written() {
    let (db, org, source) = doc_asset().await;
    let snapshot = Snap::new(org, source, "checkpoint", 100).in_s3();
    let snapshot_id = support::insert_snapshot(&db.pool, &snapshot).await;
    support::insert_head(
        &db.pool,
        org,
        source,
        HeadSeed {
            generation: 1,
            last_seq: 0,
            compacted_seq: 0,
            current: Some(snapshot_id),
        },
    )
    .await;
    let before = SourceRows::read(&db.pool, source).await;

    let err = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .expect_err("an s3 snapshot is refused by the pg store");
    assert!(!err.is_retryable, "{err}");
    assert_eq!(SourceRows::read(&db.pool, source).await, before);
    assert_eq!(support::rows(&db.pool, "workspace_assets", org).await, 1);
    assert_eq!(support::rows(&db.pool, "crdt_heads", org).await, 1);
    assert_eq!(support::rows(&db.pool, "crdt_snapshots", org).await, 1);
    assert_eq!(
        support::rows(&db.pool, "crdt_snapshot_payloads", org).await,
        0
    );
    assert!(content_updated_rows(&db.pool, org).await.is_empty());
    db.finish().await;
}

/// A snapshot store whose object store holds one snapshot. Its `s3` row reads the bytes the object
/// store serves. Every write, and every read of a `pg` snapshot, is the PostgreSQL store's.
struct ObjectStoreDouble {
    pg: PgSnapshotStore,
    snapshot: Uuid,
    bytes: Vec<u8>,
}

impl SnapshotStore for ObjectStoreDouble {
    fn put<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        meta: &'a SnapshotMeta,
        bytes: &'a [u8],
    ) -> BoxFuture<'a, Result<(), CrdtError>> {
        self.pg.put(conn, meta, bytes)
    }

    fn get<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        meta: &'a SnapshotMeta,
    ) -> BoxFuture<'a, Result<Vec<u8>, CrdtError>> {
        if meta.id == self.snapshot && meta.storage_backend == StorageBackend::S3 {
            let bytes = self.bytes.clone();
            return Box::pin(async move { Ok(bytes) });
        }
        self.pg.get(conn, meta)
    }
}

#[tokio::test]
async fn a_snapshot_store_that_serves_s3_bytes_lands_the_copy_in_pg() {
    let (db, org, source) = doc_asset().await;
    let bytes = b"stored snapshot bytes from the object store".to_vec();
    let mut snapshot = Snap::new(
        org,
        source,
        "checkpoint",
        i64::try_from(bytes.len()).unwrap(),
    )
    .in_s3();
    snapshot.sha256 = support::sha256(&bytes);
    let snapshot_id = support::insert_snapshot(&db.pool, &snapshot).await;
    support::insert_head(
        &db.pool,
        org,
        source,
        HeadSeed {
            generation: 1,
            last_seq: 0,
            compacted_seq: 0,
            current: Some(snapshot_id),
        },
    )
    .await;
    let hook = CrdtDuplicateHook::new(Arc::new(ObjectStoreDouble {
        pg: PgSnapshotStore,
        snapshot: snapshot_id,
        bytes: bytes.clone(),
    }));

    let copy = duplicate(&db.pool, &hook, org, source).await.unwrap();
    let copy_snapshots = snapshot_rows(&db.pool, copy).await;
    assert_eq!(copy_snapshots.len(), 1);
    let copy_snapshot = &copy_snapshots[0];
    assert_eq!(copy_snapshot.storage_backend, "pg");
    assert_eq!(copy_snapshot.storage_key, None);
    assert_eq!(copy_snapshot.sha256, snapshot.sha256.to_vec());
    assert_eq!(payload_of(&db.pool, copy_snapshot.id).await, Some(bytes));
    assert_eq!(payload_rows(&db.pool, copy).await, 1);
    assert_eq!(
        head(&db.pool, copy).await.unwrap().current_snapshot_id,
        Some(copy_snapshot.id)
    );
    db.finish().await;
}
