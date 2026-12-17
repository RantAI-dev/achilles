//! The duplicate hook of CRDT assets (W4-21 B1 to B10). Each test runs the hook the way
//! `WorkspaceService::duplicate_asset` runs it: the organization lock, the source row lock, the new
//! row, then the hook. The races, and the snapshot stores other than pg, are in `duplicate_race`.

use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{
    AssetDuplicate, AssetDuplicateHook, HookActor, StorageHookError,
};
use achilles_crdt::{CompactKind, CompactOutcome, CrdtDuplicateHook, INITIAL_GENERATION};
use serde_json::json;
use sqlx::{AssertSqlSafe, PgConnection, PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::compaction_support::{
    HeadRow, OutboxRow, Writer, append, body_text, content_updated_rows, doc_asset, head,
    key_names, pin_rows, pins_of, replay, restore_to_self, set_named, store, update_seqs,
};
use crate::support::{self, TestDb};

/// Runs the hook for `source` the way the service does and returns the new asset's id. Commits on
/// Ok and rolls back on Err.
pub async fn duplicate(
    pool: &PgPool,
    hook: &dyn AssetDuplicateHook<PgConnection>,
    org: Uuid,
    source: Uuid,
) -> Result<Uuid, StorageHookError> {
    let (mut tx, copy, kind) = open_duplicate(pool, org, source).await;
    match hook
        .duplicate(&mut *tx, &dup_of(org, source, copy, kind))
        .await
    {
        Ok(()) => {
            tx.commit().await.unwrap();
            Ok(copy)
        }
        Err(err) => {
            tx.rollback().await.unwrap();
            Err(err)
        }
    }
}

/// Opens the caller's transaction up to the hook, as the service does: the organization lock, the
/// source row lock (which reads its kind and owner), and the new row. The caller runs the hook on it.
pub async fn open_duplicate(
    pool: &PgPool,
    org: Uuid,
    source: Uuid,
) -> (Transaction<'static, Postgres>, Uuid, AssetKind) {
    let mut tx = achilles_db::begin_request(pool).await.unwrap();
    sqlx::query("SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE")
        .bind(org)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let (kind, owner): (String, Uuid) = sqlx::query_as(
        "SELECT kind, owner_id FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR SHARE",
    )
    .bind(org)
    .bind(source)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let kind = AssetKind::parse(&kind).unwrap();
    let copy = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, $3, 'Acceptance copy', $4)",
    )
    .bind(copy)
    .bind(org)
    .bind(kind.as_str())
    .bind(owner)
    .execute(&mut *tx)
    .await
    .unwrap();
    (tx, copy, kind)
}

/// The argument the service passes to the hook.
pub fn dup_of(org: Uuid, source: Uuid, copy: Uuid, kind: AssetKind) -> AssetDuplicate {
    AssetDuplicate {
        org_id: org,
        source_asset_id: source,
        new_asset_id: copy,
        kind,
        actor: HookActor::system(),
    }
}

/// One row of `crdt_snapshots`, every column the duplicate sets or keeps.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct SnapshotRow {
    pub id: Uuid,
    pub kind: String,
    pub generation: i64,
    pub compacted_seq: i64,
    pub name: Option<String>,
    pub size_bytes: i64,
    pub sha256: Vec<u8>,
    pub storage_backend: String,
    pub storage_key: Option<String>,
}

/// One row of `crdt_updates`.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct UpdateRow {
    id: Uuid,
    generation: i64,
    seq: i64,
    payload: Vec<u8>,
}

/// Every row a duplicate must leave alone: the head, the snapshots, their payloads and the updates.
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
            head: head(pool, asset).await,
            snapshots: snapshot_rows(pool, asset).await,
            payloads: payloads_of(pool, asset).await,
            updates: update_rows(pool, asset).await,
        }
    }
}

pub async fn snapshot_rows(pool: &PgPool, asset: Uuid) -> Vec<SnapshotRow> {
    sqlx::query_as(
        "SELECT id, kind, generation, compacted_seq, name, size_bytes, sha256, storage_backend, \
         storage_key FROM crdt_snapshots WHERE asset_id = $1 ORDER BY id",
    )
    .bind(asset)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn payloads_of(pool: &PgPool, asset: Uuid) -> Vec<(Uuid, Vec<u8>)> {
    sqlx::query_as(
        "SELECT snapshot_id, payload FROM crdt_snapshot_payloads WHERE asset_id = $1 \
         ORDER BY snapshot_id",
    )
    .bind(asset)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// The stored payload of `snapshot`, if it has one.
pub async fn payload_of(pool: &PgPool, snapshot: Uuid) -> Option<Vec<u8>> {
    sqlx::query_scalar("SELECT payload FROM crdt_snapshot_payloads WHERE snapshot_id = $1")
        .bind(snapshot)
        .fetch_optional(pool)
        .await
        .unwrap()
}

async fn update_rows(pool: &PgPool, asset: Uuid) -> Vec<UpdateRow> {
    sqlx::query_as(
        "SELECT id, generation, seq, payload FROM crdt_updates WHERE asset_id = $1 \
         ORDER BY generation, seq",
    )
    .bind(asset)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// The rows of `table` that belong to `asset`. The table name is a constant of the caller.
async fn asset_rows(pool: &PgPool, table: &str, asset: Uuid) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT count(*) FROM {table} WHERE asset_id = $1"
    )))
    .bind(asset)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The byte length of each update, summed.
fn byte_len(updates: &[Vec<u8>]) -> i64 {
    updates
        .iter()
        .map(|update| i64::try_from(update.len()).unwrap())
        .sum()
}

#[tokio::test]
async fn the_hook_handles_docs_sheets_and_slides_only() {
    let hook = CrdtDuplicateHook::default();
    assert_eq!(hook.name(), "crdt");
    for kind in AssetKind::ALL {
        let expected = matches!(kind, AssetKind::Doc | AssetKind::Sheet | AssetKind::Slide);
        assert_eq!(hook.handles(kind), expected, "handles({})", kind.as_str());
    }
}

#[tokio::test]
async fn a_duplicate_copies_the_snapshot_and_the_pending_updates() {
    let (db, org, source) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text("Hello"), writer.key("first", "1")],
    )
    .await;
    assert!(matches!(
        store.compact(source, CompactKind::Working).await.unwrap(),
        CompactOutcome::Compacted { .. }
    ));
    let pending = [writer.text(", world"), writer.key("second", "2")];
    append(&store, org, source, INITIAL_GENERATION, &pending).await;

    let source_head = head(&db.pool, source).await.unwrap();
    let before = SourceRows::read(&db.pool, source).await;
    let copy = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    assert_eq!(
        SourceRows::read(&db.pool, source).await,
        before,
        "the source rows are unchanged"
    );

    let original = replay(&store.load_state(org, source).await.unwrap());
    let copied = replay(&store.load_state(org, copy).await.unwrap());
    assert_eq!(body_text(&copied), body_text(&original));
    assert_eq!(key_names(&copied), key_names(&original));

    let copy_head = head(&db.pool, copy).await.expect("the copy has a head");
    assert_eq!(copy_head.generation, 1);
    assert_eq!(copy_head.compacted_seq, 0);
    assert_eq!(copy_head.last_seq, 2, "the two pending updates");
    assert_eq!(copy_head.pending_count, 2);
    assert_eq!(copy_head.pending_bytes, byte_len(&pending));
    assert!(copy_head.pending_since && copy_head.dirty_since);
    assert!(copy_head.pins_incomplete);
    assert!(!copy_head.last_checkpoint_at);
    assert!(!copy_head.last_compacted_at);
    assert_eq!(update_seqs(&db.pool, copy, 1).await, vec![1, 2]);
    let copied_updates: Vec<Vec<u8>> = update_rows(&db.pool, copy)
        .await
        .into_iter()
        .map(|row| row.payload)
        .collect();
    assert_eq!(copied_updates, pending.to_vec());

    let original_snapshot = snapshot_rows(&db.pool, source).await;
    let copy_snapshots = snapshot_rows(&db.pool, copy).await;
    assert_eq!(
        copy_snapshots.len(),
        1,
        "one snapshot copied: {copy_snapshots:?}"
    );
    let (original_snapshot, copy_snapshot) = (&original_snapshot[0], &copy_snapshots[0]);
    assert_eq!(Some(original_snapshot.id), source_head.current_snapshot_id);
    assert_ne!(copy_snapshot.id, original_snapshot.id, "a new snapshot id");
    assert_eq!(copy_snapshot.kind, "working");
    assert_eq!(copy_snapshot.name, None);
    assert_eq!(copy_snapshot.storage_backend, "pg");
    assert_eq!(copy_snapshot.storage_key, None);
    assert_eq!(copy_snapshot.generation, 1);
    assert_eq!(copy_snapshot.compacted_seq, 0);
    assert_eq!(copy_snapshot.size_bytes, original_snapshot.size_bytes);
    assert_eq!(copy_snapshot.sha256, original_snapshot.sha256);
    assert_eq!(copy_head.current_snapshot_id, Some(copy_snapshot.id));
    assert_eq!(
        payload_of(&db.pool, copy_snapshot.id).await,
        payload_of(&db.pool, original_snapshot.id).await,
        "the same stored bytes"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_duplicate_does_not_copy_pins() {
    let (db, org, source) = doc_asset().await;
    let store = store(&db.pool);
    let blob = support::blob(&db.pool, org, 100).await;
    let mut writer = Writer::default();
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text("picture"), writer.blob_entry("pic", blob)],
    )
    .await;
    assert!(matches!(
        store.compact(source, CompactKind::Working).await.unwrap(),
        CompactOutcome::Compacted { .. }
    ));
    let source_snapshot = head(&db.pool, source)
        .await
        .unwrap()
        .current_snapshot_id
        .unwrap();
    assert_eq!(
        pins_of(&db.pool, source_snapshot).await,
        BTreeSet::from([blob])
    );

    let copy = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_head = head(&db.pool, copy).await.unwrap();
    let copy_snapshot = copy_head.current_snapshot_id.unwrap();
    assert!(copy_head.pins_incomplete);
    assert!(pins_of(&db.pool, copy_snapshot).await.is_empty());
    assert_eq!(
        pin_rows(&db.pool, org).await,
        1,
        "only the source's pin exists"
    );

    // The compaction re-pins the copy's current snapshot.
    store.compact(copy, CompactKind::Working).await.unwrap();
    assert_eq!(
        pins_of(&db.pool, copy_snapshot).await,
        BTreeSet::from([blob])
    );
    assert!(!head(&db.pool, copy).await.unwrap().pins_incomplete);
    db.finish().await;
}

#[tokio::test]
async fn a_source_without_a_head_writes_nothing() {
    let (db, org, source) = doc_asset().await;
    let store = store(&db.pool);
    let copy = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    for table in [
        "crdt_heads",
        "crdt_updates",
        "crdt_snapshots",
        "crdt_snapshot_payloads",
        "crdt_snapshot_blob_pins",
    ] {
        assert_eq!(asset_rows(&db.pool, table, copy).await, 0, "{table}");
    }
    assert!(content_updated_rows(&db.pool, org).await.is_empty());
    let state = store.load_state(org, copy).await.unwrap();
    assert_eq!(state.generation, INITIAL_GENERATION);
    assert_eq!((state.last_seq, state.compacted_seq), (0, 0));
    assert_eq!(state.current_snapshot_id, None);
    assert!(state.snapshot.is_none());
    assert!(state.updates.is_empty());
    db.finish().await;
}

#[tokio::test]
async fn a_head_without_a_snapshot_copies_the_updates_only() {
    let (db, org, source) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text("draft"), writer.key("title", "Draft")],
    )
    .await;

    let copy = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_head = head(&db.pool, copy).await.expect("the copy has a head");
    assert_eq!(copy_head.current_snapshot_id, None);
    assert!(!copy_head.pins_incomplete);
    assert!(!copy_head.last_checkpoint_at);
    assert_eq!(copy_head.last_seq, 2);
    assert_eq!(copy_head.pending_count, 2);
    assert!(snapshot_rows(&db.pool, copy).await.is_empty());
    assert!(
        content_updated_rows(&db.pool, org)
            .await
            .iter()
            .all(|row| row.aggregate_id != copy),
        "no content-updated row for the copy"
    );
    assert_eq!(update_seqs(&db.pool, copy, 1).await, vec![1, 2]);
    let copied = replay(&store.load_state(org, copy).await.unwrap());
    assert_eq!(body_text(&copied), "draft");
    db.finish().await;
}

#[tokio::test]
async fn a_head_with_a_snapshot_and_no_pending_update_copies_the_snapshot_only() {
    let (db, org, source) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text("settled"), writer.key("k", "v")],
    )
    .await;
    assert!(matches!(
        store.compact(source, CompactKind::Working).await.unwrap(),
        CompactOutcome::Compacted { .. }
    ));

    let copy = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_head = head(&db.pool, copy).await.expect("the copy has a head");
    assert_eq!(copy_head.last_seq, 0);
    assert_eq!(copy_head.pending_count, 0);
    assert_eq!(copy_head.pending_bytes, 0);
    assert!(!copy_head.pending_since);
    assert!(!copy_head.dirty_since);
    assert!(!copy_head.last_checkpoint_at);
    assert!(copy_head.current_snapshot_id.is_some());
    assert!(update_rows(&db.pool, copy).await.is_empty());
    assert_eq!(snapshot_rows(&db.pool, copy).await.len(), 1);
    db.finish().await;
}

#[tokio::test]
async fn a_later_generation_is_renumbered_from_one() {
    let (db, org, source) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text("first")],
    )
    .await;
    restore_to_self(&store, &db.pool, org, source).await;
    assert_eq!(restore_to_self(&store, &db.pool, org, source).await, 3);
    let pending = [writer.text(" second"), writer.key("later", "yes")];
    append(&store, org, source, 3, &pending).await;

    let copy = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_head = head(&db.pool, copy).await.unwrap();
    assert_eq!(copy_head.generation, 1);
    assert_eq!(copy_head.compacted_seq, 0);
    assert_eq!(copy_head.last_seq, 2);
    assert_eq!(copy_head.pending_count, 2);
    assert_eq!(update_seqs(&db.pool, copy, 1).await, vec![1, 2]);
    let copied_updates: Vec<Vec<u8>> = update_rows(&db.pool, copy)
        .await
        .into_iter()
        .map(|row| row.payload)
        .collect();
    assert_eq!(copied_updates, pending.to_vec());

    let original = replay(&store.load_state(org, source).await.unwrap());
    let copied = replay(&store.load_state(org, copy).await.unwrap());
    assert_eq!(body_text(&copied), body_text(&original));
    assert_eq!(key_names(&copied), key_names(&original));

    let ack = append(
        &store,
        org,
        copy,
        INITIAL_GENERATION,
        &[support::key_update("after", "copy")],
    )
    .await;
    assert_eq!(ack.first_seq, 3, "the next seq after the copied two");
    db.finish().await;
}

#[tokio::test]
async fn a_named_snapshot_is_copied_as_an_unnamed_working_snapshot() {
    let (db, org, source) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text("named"), writer.key("k", "v")],
    )
    .await;
    assert!(matches!(
        store.compact(source, CompactKind::Working).await.unwrap(),
        CompactOutcome::Compacted { .. }
    ));
    let source_snapshot = head(&db.pool, source)
        .await
        .unwrap()
        .current_snapshot_id
        .unwrap();
    set_named(&db.pool, source_snapshot, "Launch draft").await;

    let copy = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_snapshots = snapshot_rows(&db.pool, copy).await;
    assert_eq!(copy_snapshots.len(), 1);
    assert_eq!(copy_snapshots[0].kind, "working");
    assert_eq!(copy_snapshots[0].name, None);
    let original = snapshot_rows(&db.pool, source).await;
    assert_eq!(original[0].kind, "named", "the source keeps its name");
    assert_eq!(original[0].name.as_deref(), Some("Launch draft"));
    assert_eq!(copy_snapshots[0].sha256, original[0].sha256);
    db.finish().await;
}

#[tokio::test]
async fn a_missing_organization_is_refused() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    let dup = dup_of(org, Uuid::now_v7(), Uuid::now_v7(), AssetKind::Doc);
    // No organization lock here: the hook takes it itself, and the row does not exist.
    let mut tx = achilles_db::begin_request(&db.pool).await.unwrap();
    let err = CrdtDuplicateHook::default()
        .duplicate(&mut *tx, &dup)
        .await
        .expect_err("a missing organization is refused");
    tx.rollback().await.unwrap();
    assert!(!err.is_retryable, "{err}");
    assert_eq!(support::rows(&db.pool, "crdt_heads", org).await, 0);
    assert_eq!(support::rows(&db.pool, "workspace_assets", org).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn a_duplicate_writes_one_content_updated_row_for_the_copy() {
    let (db, org, source) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text("outbox"), writer.key("k", "v")],
    )
    .await;
    assert!(matches!(
        store.compact(source, CompactKind::Working).await.unwrap(),
        CompactOutcome::Compacted { .. }
    ));

    let copy = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    let copy_snapshot = head(&db.pool, copy)
        .await
        .unwrap()
        .current_snapshot_id
        .unwrap();
    let rows: Vec<OutboxRow> = content_updated_rows(&db.pool, org)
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
