//! Fixtures of the PR B acceptance modules: a Yjs writer whose updates build on each other, pending
//! and ready blobs, the recording releaser double, a replay of a loaded state, the restore-to-self
//! helper, and plain SQL readers of the compaction rows. Written by slice TB before the build; do
//! not edit to make a test pass.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_core::meetings::BoxFuture;
use achilles_core::workspace_hooks::{StorageHookError, UploadReservationReleaser};
use achilles_crdt::test_support::MapBlobsExtractor;
use achilles_crdt::{CrdtStore, DocState, UpdateAck};
use sqlx::{PgConnection, PgPool};
use tokio::task::JoinHandle;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, Map, Text, Transact, Update};

use crate::support::{self, TestDb};

/// An org, one member and one `doc` asset of that org, with no head yet.
pub async fn doc_asset() -> (TestDb, Uuid, Uuid) {
    let db = TestDb::new().await;
    let org = support::org(&db.pool).await;
    let owner = support::member(&db.pool, org).await;
    let asset = support::asset(&db.pool, org, owner, "doc").await;
    (db, org, asset)
}

/// A store with the test extractor for `doc` assets and the default config.
pub fn store(pool: &PgPool) -> CrdtStore {
    CrdtStore::new(pool.clone()).with_extractor(Arc::new(MapBlobsExtractor::new(AssetKind::Doc)))
}

/// Appends `updates` at `generation` as one batch.
pub async fn append(
    store: &CrdtStore,
    org: Uuid,
    asset: Uuid,
    generation: i64,
    updates: &[Vec<u8>],
) -> UpdateAck {
    let refs: Vec<&[u8]> = updates.iter().map(Vec::as_slice).collect();
    store
        .append_updates(org, asset, generation, &refs)
        .await
        .unwrap()
}

/// Awaits a spawned task and resumes its panic, so the test fails with the task's own message.
pub async fn join<T>(handle: JoinHandle<T>) -> T {
    match handle.await {
        Ok(value) => value,
        Err(err) if err.is_panic() => std::panic::resume_unwind(err.into_panic()),
        Err(err) => panic!("task did not finish: {err}"),
    }
}

/// Polls `check` every 20 ms for up to ten seconds, and panics with `what` when it never holds.
pub async fn until<F, Fut>(what: &str, mut check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    for _ in 0..500 {
        if check().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out waiting for {what}");
}

/// Writes Yjs v1 updates from one document, so each update builds on the ones before it. The
/// updates touch a text named `body`, a map named `blobs` and a map named `keys`. Each call returns
/// the update of that one change only.
#[derive(Default)]
pub struct Writer {
    doc: Doc,
}

impl Writer {
    /// Appends `chunk` to the text `body`.
    pub fn text(&mut self, chunk: &str) -> Vec<u8> {
        let text = self.doc.get_or_insert_text("body");
        let mut txn = self.doc.transact_mut();
        let len = text.len(&txn);
        text.insert(&mut txn, len, chunk);
        txn.encode_update_v1()
    }

    /// Sets `key` in the map `blobs` to `blob:<blob>`, the reference form the test extractor reads.
    pub fn blob_entry(&mut self, key: &str, blob: Uuid) -> Vec<u8> {
        let blobs = self.doc.get_or_insert_map("blobs");
        let mut txn = self.doc.transact_mut();
        blobs.insert(&mut txn, key, format!("blob:{blob}"));
        txn.encode_update_v1()
    }

    /// Removes `key` from the map `blobs`, so the content no longer references that blob.
    pub fn blob_remove(&mut self, key: &str) -> Vec<u8> {
        let blobs = self.doc.get_or_insert_map("blobs");
        let mut txn = self.doc.transact_mut();
        blobs.remove(&mut txn, key);
        txn.encode_update_v1()
    }

    /// Sets `key` to `value` in the map `keys`. Every key a writer sets is unique in a test.
    pub fn key(&mut self, key: &str, value: &str) -> Vec<u8> {
        let keys = self.doc.get_or_insert_map("keys");
        let mut txn = self.doc.transact_mut();
        keys.insert(&mut txn, key, value);
        txn.encode_update_v1()
    }
}

/// A blob of `size` bytes that is still `pending`: no storage key and no upload time, so its
/// upload reservation is still held.
pub async fn pending_blob(pool: &PgPool, org: Uuid, size: i64) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, storage_key, \
         expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'picture.png', 'pending', NULL, \
         now() + interval '1 hour', NULL)",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Makes a `pending` blob `ready`, as a finished upload does.
pub async fn make_ready(pool: &PgPool, org: Uuid, blob: Uuid) {
    sqlx::query(
        "UPDATE blobs SET status = 'ready', storage_key = $3, uploaded_at = now() \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(blob)
    .bind(format!("blobs/{org}/{blob}"))
    .execute(pool)
    .await
    .unwrap();
}

/// One call of [`RecordingReleaser`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseCall {
    /// The org the call names.
    pub org: Uuid,
    /// The blob ids it was asked to release, as given.
    pub blob_ids: BTreeSet<Uuid>,
    /// The pin rows of the org that the connection saw at the call.
    pub pins_visible: i64,
}

/// A releaser double that records every call. A failing one returns an error after recording.
#[derive(Default)]
pub struct RecordingReleaser {
    calls: Mutex<Vec<ReleaseCall>>,
    fail: bool,
}

impl RecordingReleaser {
    /// A releaser that succeeds.
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// A releaser that fails every call.
    pub fn failing() -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            fail: true,
        })
    }

    /// The calls so far, in order.
    pub fn calls(&self) -> Vec<ReleaseCall> {
        self.calls.lock().unwrap().clone()
    }
}

impl UploadReservationReleaser<PgConnection> for RecordingReleaser {
    fn release_pinned<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<u64, StorageHookError>> {
        Box::pin(async move {
            let pins_visible: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM crdt_snapshot_blob_pins WHERE org_id = $1",
            )
            .bind(org_id)
            .fetch_one(conn)
            .await
            .map_err(|err| test_hook_error(err.to_string(), false))?;
            self.calls.lock().unwrap().push(ReleaseCall {
                org: org_id,
                blob_ids: blob_ids.iter().copied().collect(),
                pins_visible,
            });
            if self.fail {
                return Err(test_hook_error("forced release failure".to_owned(), false));
            }
            Ok(blob_ids.len() as u64)
        })
    }
}

fn test_hook_error(message: String, is_retryable: bool) -> StorageHookError {
    StorageHookError {
        hook: "test",
        message,
        is_retryable,
    }
}

/// The document a loaded state holds: the snapshot, then every update after it.
pub fn replay(state: &DocState) -> Doc {
    let doc = Doc::new();
    if let Some(snapshot) = &state.snapshot {
        apply(&doc, snapshot);
    }
    for update in &state.updates {
        apply(&doc, &update.payload);
    }
    doc
}

fn apply(doc: &Doc, bytes: &[u8]) {
    let update = Update::decode_v1(bytes).expect("stored bytes are a Yjs v1 update");
    doc.transact_mut()
        .apply_update(update)
        .expect("the update applies");
}

/// The text `body` of `doc`.
pub fn body_text(doc: &Doc) -> String {
    let text = doc.get_or_insert_text("body");
    let txn = doc.transact();
    text.get_string(&txn)
}

/// The keys of the map `keys` of `doc`.
pub fn key_names(doc: &Doc) -> BTreeSet<String> {
    let keys = doc.get_or_insert_map("keys");
    let txn = doc.transact();
    keys.iter(&txn).map(|(key, _)| key.to_owned()).collect()
}

/// One row of `crdt_heads` as the tests read it. The three timestamp columns are booleans: whether
/// they are set.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct HeadRow {
    pub generation: i64,
    pub last_seq: i64,
    pub compacted_seq: i64,
    pub current_snapshot_id: Option<Uuid>,
    pub pending_count: i64,
    pub pending_bytes: i64,
    pub pending_since: bool,
    pub dirty_since: bool,
    pub last_checkpoint_at: bool,
    pub last_compacted_at: bool,
    pub pins_incomplete: bool,
    pub compaction_failures: i64,
    pub next_compaction_at: bool,
}

/// The head of `asset`, if it has one.
pub async fn head(pool: &PgPool, asset: Uuid) -> Option<HeadRow> {
    sqlx::query_as(
        "SELECT generation, last_seq, compacted_seq, current_snapshot_id, \
         pending_count::bigint AS pending_count, pending_bytes, \
         pending_since IS NOT NULL AS pending_since, dirty_since IS NOT NULL AS dirty_since, \
         last_checkpoint_at IS NOT NULL AS last_checkpoint_at, \
         last_compacted_at IS NOT NULL AS last_compacted_at, pins_incomplete, \
         compaction_failures::bigint AS compaction_failures, \
         next_compaction_at IS NOT NULL AS next_compaction_at \
         FROM crdt_heads WHERE asset_id = $1",
    )
    .bind(asset)
    .fetch_optional(pool)
    .await
    .unwrap()
}

/// One row of `crdt_snapshots`.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct SnapRow {
    pub id: Uuid,
    pub kind: String,
    pub generation: i64,
    pub compacted_seq: i64,
    pub size_bytes: i64,
    pub name: Option<String>,
}

/// The snapshots of `asset`, oldest first.
pub async fn snapshots(pool: &PgPool, asset: Uuid) -> Vec<SnapRow> {
    sqlx::query_as(
        "SELECT id, kind, generation, compacted_seq, size_bytes, name FROM crdt_snapshots \
         WHERE asset_id = $1 ORDER BY created_at, id",
    )
    .bind(asset)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// The blob ids pinned by `snapshot`.
pub async fn pins_of(pool: &PgPool, snapshot: Uuid) -> BTreeSet<Uuid> {
    sqlx::query_scalar("SELECT blob_id FROM crdt_snapshot_blob_pins WHERE snapshot_id = $1")
        .bind(snapshot)
        .fetch_all(pool)
        .await
        .unwrap()
        .into_iter()
        .collect()
}

/// How many pin rows of `org` exist, across every snapshot.
pub async fn pin_rows(pool: &PgPool, org: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM crdt_snapshot_blob_pins WHERE org_id = $1")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// How many payload rows `asset` has.
pub async fn payload_rows(pool: &PgPool, asset: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM crdt_snapshot_payloads WHERE asset_id = $1")
        .bind(asset)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The seqs of the updates `asset` has in `generation`, ascending.
pub async fn update_seqs(pool: &PgPool, asset: Uuid, generation: i64) -> Vec<i64> {
    sqlx::query_scalar(
        "SELECT seq FROM crdt_updates WHERE asset_id = $1 AND generation = $2 ORDER BY seq",
    )
    .bind(asset)
    .bind(generation)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// The blob ids of the `blob.reclaim` jobs of `org`.
pub async fn reclaim_blobs(pool: &PgPool, org: Uuid) -> BTreeSet<String> {
    sqlx::query_scalar(
        "SELECT payload->>'blobId' FROM scheduled_jobs WHERE org_id = $1 AND kind = 'blob.reclaim'",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap()
    .into_iter()
    .collect()
}

/// One `asset.content_updated` outbox row of an org.
#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct OutboxRow {
    pub event_type: String,
    pub aggregate_type: String,
    pub aggregate_id: Uuid,
    pub org_id: Option<Uuid>,
    pub target_org_id: Option<Uuid>,
    pub target_user_id: Option<Uuid>,
    pub delivery_mode: String,
    pub payload: serde_json::Value,
}

/// The `asset.content_updated` rows of `org`, oldest first.
pub async fn content_updated_rows(pool: &PgPool, org: Uuid) -> Vec<OutboxRow> {
    sqlx::query_as(
        "SELECT event_type, aggregate_type, aggregate_id, org_id, target_org_id, target_user_id, \
         delivery_mode, payload FROM outbox_events \
         WHERE org_id = $1 AND event_type = 'asset.content_updated' ORDER BY created_at, id",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Sets the kind of a snapshot by SQL, the way a later promotion does: `working` to `checkpoint`.
pub async fn set_kind(pool: &PgPool, snapshot: Uuid, kind: &str) {
    sqlx::query("UPDATE crdt_snapshots SET kind = $2, updated_at = now() WHERE id = $1")
        .bind(snapshot)
        .bind(kind)
        .execute(pool)
        .await
        .unwrap();
}

/// Names a snapshot by SQL, which makes it `named`.
pub async fn set_named(pool: &PgPool, snapshot: Uuid, name: &str) {
    sqlx::query(
        "UPDATE crdt_snapshots SET kind = 'named', name = $2, updated_at = now() WHERE id = $1",
    )
    .bind(snapshot)
    .bind(name)
    .execute(pool)
    .await
    .unwrap();
}

/// Sets the `next_compaction_at` of an asset's head by SQL, so the worker retries it at once or
/// not at all.
pub async fn set_next_compaction_at(pool: &PgPool, asset: Uuid, interval: &str) {
    sqlx::query(
        "UPDATE crdt_heads SET next_compaction_at = now() + $2::interval WHERE asset_id = $1",
    )
    .bind(asset)
    .bind(interval)
    .execute(pool)
    .await
    .unwrap();
}

/// Restore-to-self (plan section 6): checkpoints the asset, then bumps the generation under the
/// head lock. Retries the checkpoint when a compaction moved the head meanwhile.
pub async fn restore_to_self(store: &CrdtStore, pool: &PgPool, org: Uuid, asset: Uuid) -> i64 {
    for _ in 0..50 {
        store.checkpoint(asset).await.unwrap();
        if let Some(generation) =
            achilles_crdt::test_support::bump_generation_for_test(pool, org, asset)
                .await
                .unwrap()
        {
            return generation;
        }
    }
    panic!("the head never reached a state the bump accepts");
}
