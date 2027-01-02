//! Duplicate hook tests using plain SQL rows for copy semantics and edge cases.

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::AssetDuplicateHook;
use achilles_crdt::CrdtDuplicateHook;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{self, HeadSeed, Snap, TestDb};
use crate::support_rows::{self, HeadRow, OutboxRow, SnapshotRow, UpdateRow, duplicate};

#[derive(Debug, PartialEq, Eq)]
pub struct SourceRows {
    head: Option<HeadRow>,
    snapshots: Vec<SnapshotRow>,
    payloads: Vec<(Uuid, Vec<u8>)>,
    updates: Vec<UpdateRow>,
}

impl SourceRows {
    pub async fn read(pool: &PgPool, asset: Uuid) -> Self {
        Self {
            head: support_rows::head_row(pool, asset).await,
            snapshots: support_rows::snapshot_rows(pool, asset).await,
            payloads: support_rows::payloads_of(pool, asset).await,
            updates: support_rows::update_rows(pool, asset).await,
        }
    }
}

pub async fn seed_source_with_snapshot_and_updates(
    pool: &PgPool,
    kind: &str,
) -> (Uuid, Uuid, Uuid, Vec<u8>, Vec<Vec<u8>>) {
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let source = support::asset(pool, org, owner, kind).await;
    let body = b"plain-sql-snapshot-body".to_vec();
    let snap = support::insert_pg_snapshot_with_body(pool, org, source, "working", &body).await;
    let pending = vec![b"update-one".to_vec(), b"update-two-longer".to_vec()];
    let pending_bytes: i64 = pending
        .iter()
        .map(|u| i64::try_from(u.len()).unwrap())
        .sum();
    support::insert_head(
        pool,
        org,
        source,
        HeadSeed {
            generation: 1,
            last_seq: 2,
            compacted_seq: 0,
            current: Some(snap),
            pending_count: 2,
            pending_bytes,
        },
    )
    .await;
    support::insert_update(pool, org, source, 1, 1, &pending[0]).await;
    support::insert_update(pool, org, source, 1, 2, &pending[1]).await;
    (org, source, snap, body, pending)
}

#[test]
fn the_hook_handles_docs_sheets_and_slides_only() {
    let hook = CrdtDuplicateHook::default();
    assert_eq!(hook.name(), "crdt");
    for kind in AssetKind::ALL {
        let expected = matches!(kind, AssetKind::Doc | AssetKind::Sheet | AssetKind::Slide);
        assert_eq!(hook.handles(kind), expected, "handles({})", kind.as_str());
    }
}

#[tokio::test]
async fn a_duplicate_copies_the_snapshot_and_the_pending_updates() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, source, source_snap, body, pending) =
        seed_source_with_snapshot_and_updates(pool, "doc").await;

    let before = SourceRows::read(pool, source).await;
    let copy = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    assert_eq!(
        SourceRows::read(pool, source).await,
        before,
        "source rows stay unchanged"
    );

    let pending_bytes: i64 = pending
        .iter()
        .map(|u| i64::try_from(u.len()).unwrap())
        .sum();
    let copy_head = support_rows::head_row(pool, copy).await.expect("copy head");
    assert_eq!(copy_head.generation, 1);
    assert_eq!(copy_head.compacted_seq, 0);
    assert_eq!(copy_head.last_seq, 2);
    assert_eq!(copy_head.pending_count, 2);
    assert_eq!(copy_head.pending_bytes, pending_bytes);
    assert!(copy_head.pending_since && copy_head.dirty_since && copy_head.last_update_at);
    assert!(copy_head.pins_incomplete);
    assert!(!copy_head.last_checkpoint_at && !copy_head.last_compacted_at);

    let copied_updates = support_rows::update_rows(pool, copy).await;
    let seqs: Vec<(i64, i64)> = copied_updates
        .iter()
        .map(|row| (row.generation, row.seq))
        .collect();
    assert_eq!(seqs, vec![(1, 1), (1, 2)]);
    let payloads: Vec<Vec<u8>> = copied_updates.into_iter().map(|row| row.payload).collect();
    assert_eq!(payloads, pending);

    let orig_snaps = support_rows::snapshot_rows(pool, source).await;
    let copy_snaps = support_rows::snapshot_rows(pool, copy).await;
    assert_eq!(copy_snaps.len(), 1);
    let (orig_s, copy_s) = (&orig_snaps[0], &copy_snaps[0]);
    assert_eq!(orig_s.id, source_snap);
    assert_ne!(copy_s.id, orig_s.id);
    assert_eq!(copy_s.kind, "working");
    assert_eq!(copy_s.name, None);
    assert_eq!(copy_s.storage_backend, "pg");
    assert_eq!(copy_s.storage_key, None);
    assert_eq!(copy_s.generation, 1);
    assert_eq!(copy_s.compacted_seq, 0);
    assert_eq!(copy_s.size_bytes, orig_s.size_bytes);
    assert_eq!(copy_s.sha256, orig_s.sha256);
    assert_eq!(copy_head.current_snapshot_id, Some(copy_s.id));
    assert_eq!(support_rows::payload_of(pool, copy_s.id).await, Some(body));
    db.finish().await;
}

#[tokio::test]
async fn a_duplicate_does_not_copy_pins() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, source, source_snap, _, _) = seed_source_with_snapshot_and_updates(pool, "doc").await;
    let blob = support::blob(pool, org, 100).await;
    support::insert_pin(pool, org, source, source_snap, blob).await;

    let copy = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_head = support_rows::head_row(pool, copy).await.unwrap();
    assert!(copy_head.pins_incomplete);
    assert_eq!(
        support::asset_rows(pool, "crdt_snapshot_blob_pins", copy).await,
        0
    );
    assert_eq!(support::rows(pool, "crdt_snapshot_blob_pins", org).await, 1);
    db.finish().await;
}

#[tokio::test]
async fn a_later_generation_is_renumbered_from_one() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let source = support::asset(pool, org, owner, "doc").await;

    let body = b"gen-3-body".to_vec();
    let snap = Snap::new(org, source, "checkpoint", 1)
        .with_bytes(&body)
        .with_generation(3, 10);
    let snap_id = support::insert_snapshot(pool, &snap).await;
    support::insert_payload(pool, org, source, snap_id, &body).await;
    let pending = vec![b"g3-u11".to_vec(), b"g3-u12".to_vec()];
    let pending_bytes: i64 = pending
        .iter()
        .map(|u| i64::try_from(u.len()).unwrap())
        .sum();
    support::insert_head(
        pool,
        org,
        source,
        HeadSeed {
            generation: 3,
            last_seq: 12,
            compacted_seq: 10,
            current: Some(snap_id),
            pending_count: 2,
            pending_bytes,
        },
    )
    .await;
    // Older generation row and already-compacted row must be ignored.
    support::insert_update(pool, org, source, 1, 11, b"stale-gen").await;
    support::insert_update(pool, org, source, 3, 10, b"compacted").await;
    support::insert_update(pool, org, source, 3, 11, &pending[0]).await;
    support::insert_update(pool, org, source, 3, 12, &pending[1]).await;

    let copy = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_head = support_rows::head_row(pool, copy).await.unwrap();
    assert_eq!(copy_head.generation, 1);
    assert_eq!(copy_head.compacted_seq, 0);
    assert_eq!(copy_head.last_seq, 2);
    assert_eq!(copy_head.pending_count, 2);

    let copied_updates = support_rows::update_rows(pool, copy).await;
    assert_eq!(
        copied_updates
            .iter()
            .map(|r| (r.generation, r.seq))
            .collect::<Vec<_>>(),
        vec![(1, 1), (1, 2)]
    );
    assert_eq!(
        copied_updates
            .into_iter()
            .map(|r| r.payload)
            .collect::<Vec<_>>(),
        pending
    );
    db.finish().await;
}

#[tokio::test]
async fn a_named_snapshot_is_copied_as_an_unnamed_working_snapshot() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let source = support::asset(pool, org, owner, "doc").await;
    let body = b"named-snapshot-body".to_vec();
    let snap = Snap::new(org, source, "checkpoint", 1)
        .named("Launch draft")
        .with_bytes(&body);
    let snap_id = support::insert_snapshot(pool, &snap).await;
    support::insert_payload(pool, org, source, snap_id, &body).await;
    support::insert_head(
        pool,
        org,
        source,
        HeadSeed {
            current: Some(snap_id),
            ..HeadSeed::empty()
        },
    )
    .await;

    let copy = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_snaps = support_rows::snapshot_rows(pool, copy).await;
    assert_eq!(copy_snaps.len(), 1);
    assert_eq!(copy_snaps[0].kind, "working");
    assert_eq!(copy_snaps[0].name, None);
    let orig_snaps = support_rows::snapshot_rows(pool, source).await;
    assert_eq!(orig_snaps[0].kind, "named");
    assert_eq!(orig_snaps[0].name.as_deref(), Some("Launch draft"));
    assert_eq!(copy_snaps[0].sha256, orig_snaps[0].sha256);
    db.finish().await;
}

#[tokio::test]
async fn a_duplicate_writes_one_content_updated_row_for_the_copy() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, source, _, _, _) = seed_source_with_snapshot_and_updates(pool, "doc").await;

    let copy = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_snapshot = support_rows::head_row(pool, copy)
        .await
        .unwrap()
        .current_snapshot_id
        .unwrap();
    let rows: Vec<OutboxRow> = support_rows::content_updated_rows(pool, org)
        .await
        .into_iter()
        .filter(|row| row.aggregate_id == copy)
        .collect();
    assert_eq!(rows.len(), 1, "{rows:?}");
    let row = &rows[0];
    assert_eq!(row.event_type, "asset.content_updated");
    assert_eq!(row.aggregate_type, "asset");
    assert_eq!(row.delivery_mode, "consumer_only");
    assert_eq!(
        row.payload,
        json!({
            "assetId": copy.to_string(),
            "assetKind": "doc",
            "generation": 1,
            "snapshotId": copy_snapshot.to_string(),
            "compactedSeq": 0,
            "reason": "duplicate",
        })
    );
    db.finish().await;
}

#[tokio::test]
async fn the_content_updated_event_names_each_crdt_kind() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    for kind in [AssetKind::Doc, AssetKind::Sheet, AssetKind::Slide] {
        let (org, source, _, _, _) =
            seed_source_with_snapshot_and_updates(pool, kind.as_str()).await;
        let copy = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
            .await
            .unwrap();
        let copy_snapshot = support_rows::head_row(pool, copy)
            .await
            .unwrap()
            .current_snapshot_id
            .unwrap();
        let rows: Vec<OutboxRow> = support_rows::content_updated_rows(pool, org)
            .await
            .into_iter()
            .filter(|row| row.aggregate_id == copy)
            .collect();
        assert_eq!(rows.len(), 1, "{kind:?}");
        assert_eq!(
            rows[0].payload,
            json!({
                "assetId": copy.to_string(),
                "assetKind": kind.as_str(),
                "generation": 1,
                "snapshotId": copy_snapshot.to_string(),
                "compactedSeq": 0,
                "reason": "duplicate",
            }),
            "{kind:?}"
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn the_head_of_a_copy_starts_fresh() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, source, _, _, _) = seed_source_with_snapshot_and_updates(pool, "doc").await;
    sqlx::query(
        "UPDATE crdt_heads SET compaction_failures = 3, \
         next_compaction_at = now() + interval '1 hour', \
         last_compacted_at = now(), last_checkpoint_at = now() \
         WHERE org_id = $1 AND asset_id = $2",
    )
    .bind(org)
    .bind(source)
    .execute(pool)
    .await
    .unwrap();

    let copy = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let h = support_rows::head_row(pool, copy).await.unwrap();
    assert!(h.last_update_at);
    assert_eq!(h.compaction_failures, 0);
    assert!(!h.next_compaction_at);
    assert!(!h.last_compacted_at);
    assert!(!h.last_checkpoint_at);
    db.finish().await;
}

#[tokio::test]
async fn a_source_without_a_head_writes_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let source = support::asset(pool, org, owner, "doc").await;

    let copy = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    for table in [
        "crdt_heads",
        "crdt_updates",
        "crdt_snapshots",
        "crdt_snapshot_payloads",
        "crdt_snapshot_blob_pins",
    ] {
        assert_eq!(support::asset_rows(pool, table, copy).await, 0, "{table}");
    }
    assert!(
        support_rows::content_updated_rows(pool, org)
            .await
            .is_empty()
    );
    db.finish().await;
}

#[tokio::test]
async fn a_head_without_a_snapshot_copies_the_updates_only() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let source = support::asset(pool, org, owner, "doc").await;
    let pending = [b"draft-1".to_vec(), b"draft-2".to_vec()];
    support::insert_head(
        pool,
        org,
        source,
        HeadSeed {
            generation: 1,
            last_seq: 2,
            compacted_seq: 0,
            current: None,
            pending_count: 2,
            pending_bytes: 14,
        },
    )
    .await;
    support::insert_update(pool, org, source, 1, 1, &pending[0]).await;
    support::insert_update(pool, org, source, 1, 2, &pending[1]).await;

    let copy = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_head = support_rows::head_row(pool, copy).await.expect("copy head");
    assert_eq!(copy_head.current_snapshot_id, None);
    assert!(!copy_head.pins_incomplete);
    assert!(!copy_head.last_checkpoint_at);
    assert_eq!(copy_head.last_seq, 2);
    assert_eq!(copy_head.pending_count, 2);
    assert!(support_rows::snapshot_rows(pool, copy).await.is_empty());
    assert!(
        support_rows::content_updated_rows(pool, org)
            .await
            .iter()
            .all(|row| row.aggregate_id != copy)
    );
    let copied_updates = support_rows::update_rows(pool, copy).await;
    assert_eq!(
        copied_updates
            .iter()
            .map(|r| (r.generation, r.seq))
            .collect::<Vec<_>>(),
        vec![(1, 1), (1, 2)]
    );
    db.finish().await;
}

#[tokio::test]
async fn a_head_with_a_snapshot_and_no_pending_update_copies_the_snapshot_only() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let source = support::asset(pool, org, owner, "doc").await;
    let body = b"settled-snapshot".to_vec();
    let snap = support::insert_pg_snapshot_with_body(pool, org, source, "working", &body).await;
    support::insert_head(
        pool,
        org,
        source,
        HeadSeed {
            current: Some(snap),
            ..HeadSeed::empty()
        },
    )
    .await;

    let copy = duplicate(pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_head = support_rows::head_row(pool, copy).await.expect("copy head");
    assert_eq!(copy_head.last_seq, 0);
    assert_eq!(copy_head.pending_count, 0);
    assert_eq!(copy_head.pending_bytes, 0);
    assert!(!copy_head.pending_since);
    assert!(!copy_head.dirty_since);
    assert!(!copy_head.last_update_at);
    assert!(!copy_head.last_checkpoint_at);
    assert!(copy_head.current_snapshot_id.is_some());
    assert!(support_rows::update_rows(pool, copy).await.is_empty());
    assert_eq!(support_rows::snapshot_rows(pool, copy).await.len(), 1);
    db.finish().await;
}
