//! A restore against a writer that lands between its read and the head lock, and against a commit whose
//! reply is lost. The guard double writes at exactly that point, and the commit seam holds the
//! transaction open, so each interleaving is the same on every run. Written before the build; do not
//! edit to make a test pass.

use std::collections::BTreeSet;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::test_support::MapBlobsExtractor;
use achilles_crdt::{
    BoxFuture, CommitSeam, CompactKind, CompactionExtractor, CrdtConfig, CrdtError, CrdtStore,
    ExtractError, ExtractedContent, INITIAL_GENERATION, RestoreOutcome, UnsettledRestore,
    UpdateAck, VersionChange, VersionDenied, VersionError, VersionGuard,
};
use achilles_workspace::storage::PgUploadReservationReleaser;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::compaction_support::{
    self, Writer, append, body_text, content_updated_rows, head, join, key_names, pins_of, replay,
    restore_to_self, snapshots, update_seqs,
};
use crate::duplicate_race::wait_for_lock_waits;
use crate::reservation_ledger::{pin, reserve_row};
use crate::support;
use crate::version_support::{Allow, Between, Doc, Relay, patient, refused, restored};

async fn edited_after_a_version() -> (Doc, Writer, Uuid) {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let version = doc.name("First").await.id;
    doc.write(&[writer.text(" two")]).await;
    (doc, writer, version)
}

type Write = Box<dyn Fn(usize) -> BoxFuture<'static, ()> + Send + Sync>;

/// Appends one prepared update per attempt, then compacts when `compacted`.
fn edits(doc: &Doc, updates: Vec<Vec<u8>>, compacted: bool) -> Write {
    let (pool, org, asset) = (doc.pool().clone(), doc.org, doc.asset);
    Box::new(move |attempt| {
        let (pool, update) = (pool.clone(), updates[attempt].clone());
        Box::pin(async move {
            let store = compaction_support::store(&pool);
            append(&store, org, asset, INITIAL_GENERATION, &[update]).await;
            if compacted {
                store.compact(asset, CompactKind::Working).await.unwrap();
            }
        })
    })
}

/// The text of a kept version, read by restoring it at `generation`.
async fn text_of_version(doc: &Doc, version: Uuid, generation: i64) -> String {
    restored(
        doc.store
            .restore_version(&doc.scope(), version, generation, &Allow::default())
            .await,
    );
    doc.text().await
}

#[tokio::test]
async fn an_acknowledged_update_in_between_is_in_the_kept_state() {
    for compacted in [false, true] {
        let (doc, mut writer, version) = edited_after_a_version().await;
        let guard = Between::new(1, edits(&doc, vec![writer.text(" three")], compacted));
        let done = restored(
            doc.store
                .restore_version(&doc.scope(), version, 1, &guard)
                .await,
        );
        assert_eq!(
            guard.inner.checks.load(Ordering::SeqCst),
            2,
            "compacted: {compacted}"
        );
        assert_eq!(doc.text().await, "one");
        let kept = text_of_version(&doc, done.previous_version_id.unwrap(), 2).await;
        assert_eq!(kept, "one two three", "compacted: {compacted}");
        doc.db.finish().await;
    }
}

#[tokio::test]
async fn a_restore_ends_although_someone_types_before_every_attempt() {
    let (doc, mut writer, version) = edited_after_a_version().await;
    let updates = ["a", "b", "c", "d"]
        .map(|chunk| writer.text(chunk))
        .to_vec();
    let guard = Between::new(4, edits(&doc, updates, false));
    let done = restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &guard)
            .await,
    );
    assert_eq!(guard.inner.checks.load(Ordering::SeqCst), 4);
    assert_eq!(done.generation, 2);
    let kept = text_of_version(&doc, done.previous_version_id.unwrap(), 2).await;
    assert_eq!(kept, "one twoabcd");
    doc.db.finish().await;
}

#[tokio::test]
async fn an_append_that_waits_for_the_restore_is_refused_as_stale() {
    let (doc, mut writer, version) = edited_after_a_version().await;
    let late = writer.text(" late");
    let (started, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let store = compaction_support::store(doc.pool())
        .with_commit_seam_for_test(slow_commit(started.clone(), release.clone()));
    let scope = doc.scope();
    let restoring = tokio::spawn(async move {
        store
            .restore_version(&scope, version, 1, &Allow::default())
            .await
    });
    wait(&started).await;
    let appending = tokio::spawn({
        let (pool, org, asset) = (doc.pool().clone(), doc.org, doc.asset);
        async move {
            compaction_support::store(&pool)
                .append_updates(org, asset, 1, &[late.as_slice()])
                .await
        }
    });
    wait_for_lock_waits(doc.pool(), 1).await;
    release.notify_one();
    restored(join(restoring).await);
    assert!(
        join(appending).await.is_err(),
        "the old generation takes no update"
    );
    assert_eq!(doc.text().await, "one");
    doc.db.finish().await;
}

#[tokio::test]
async fn a_rename_of_the_target_in_between_is_in_the_answer() {
    let (doc, _, version) = edited_after_a_version().await;
    let write: Write = Box::new({
        let (pool, scope) = (doc.pool().clone(), doc.scope());
        move |_| {
            let (pool, scope) = (pool.clone(), scope.clone());
            Box::pin(async move {
                compaction_support::store(&pool)
                    .name_version(&scope, version, "Renamed", &Allow::default())
                    .await
                    .unwrap();
            })
        }
    });
    let done = restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &Between::new(1, write))
            .await,
    );
    assert_eq!(done.version.name.as_deref(), Some("Renamed"));
    doc.db.finish().await;
}

#[tokio::test]
async fn a_head_named_in_between_is_kept_as_named() {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    doc.write(&[writer.text("one")]).await;
    let version = doc.name("First").await.id;
    doc.write(&[writer.text(" two")]).await;
    doc.store
        .compact(doc.asset, CompactKind::Working)
        .await
        .unwrap();
    let write: Write = Box::new({
        let (pool, scope) = (doc.pool().clone(), doc.scope());
        move |_| {
            let (pool, scope) = (pool.clone(), scope.clone());
            Box::pin(async move {
                compaction_support::store(&pool)
                    .name_live_state(&scope, "Second", &Allow::default())
                    .await
                    .unwrap();
            })
        }
    });
    let done = restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &Between::new(1, write))
            .await,
    );
    let previous = done.previous_version_id.unwrap();
    let row = snapshots(doc.pool(), doc.asset)
        .await
        .into_iter()
        .find(|r| r.id == previous)
        .unwrap();
    assert_eq!(
        (row.kind.as_str(), row.name.as_deref()),
        ("named", Some("Second"))
    );
    doc.db.finish().await;
}

/// Deletes a superseded version under the head lock, as thinning will.
fn thin(pool: PgPool, asset: Uuid, version: Uuid) -> Write {
    Box::new(move |_| {
        let pool = pool.clone();
        Box::pin(async move {
            let mut tx = pool.begin().await.unwrap();
            for sql in [
                "SELECT 1 FROM crdt_heads WHERE asset_id = $2 AND $1::uuid IS NOT NULL FOR UPDATE",
                "DELETE FROM crdt_snapshot_blob_pins WHERE snapshot_id = $1 AND asset_id = $2",
                "DELETE FROM crdt_snapshots WHERE id = $1 AND asset_id = $2",
            ] {
                sqlx::query(sql)
                    .bind(version)
                    .bind(asset)
                    .execute(&mut *tx)
                    .await
                    .unwrap();
            }
            tx.commit().await.unwrap();
        })
    })
}

#[tokio::test]
async fn a_target_thinned_in_between_is_not_found_and_nothing_changes() {
    let (doc, mut writer, _) = edited_after_a_version().await;
    doc.store.checkpoint(doc.asset).await.unwrap();
    let target = head(doc.pool(), doc.asset)
        .await
        .unwrap()
        .current_snapshot_id
        .unwrap();
    doc.write(&[writer.text(" three")]).await;
    doc.store.checkpoint(doc.asset).await.unwrap();
    let guard = Between::new(1, thin(doc.pool().clone(), doc.asset, target));
    let err = refused(
        doc.store
            .restore_version(&doc.scope(), target, 1, &guard)
            .await,
    );
    assert!(matches!(err, VersionError::NotFound), "{err:?}");
    assert_eq!(head(doc.pool(), doc.asset).await.unwrap().generation, 1);
    assert_eq!(doc.text().await, "one two three");
    doc.db.finish().await;
}

#[tokio::test]
async fn a_second_restore_in_between_makes_the_first_one_stale() {
    let (doc, _, version) = edited_after_a_version().await;
    let write: Write = Box::new({
        let (pool, org, asset) = (doc.pool().clone(), doc.org, doc.asset);
        move |_| {
            let pool = pool.clone();
            Box::pin(async move {
                let store = compaction_support::store(&pool);
                restore_to_self(&store, &pool, org, asset).await;
            })
        }
    });
    let err = refused(
        doc.store
            .restore_version(&doc.scope(), version, 1, &Between::new(1, write))
            .await,
    );
    assert!(matches!(err, VersionError::StaleGeneration), "{err:?}");
    assert_eq!(doc.text().await, "one two");
    doc.db.finish().await;
}

#[tokio::test]
async fn restores_appends_and_compactions_at_once_lose_no_acknowledged_update() {
    let doc = Arc::new(Doc::new().await);
    let blank = doc.name("Blank").await.id;
    let mut writer = Writer::default();
    let updates: Vec<Vec<u8>> = (0..60).map(|i| writer.key(&format!("k{i}"), "v")).collect();
    let appending = tokio::spawn({
        let doc = doc.clone();
        async move {
            let mut stored = 0;
            for update in updates {
                // Refused as soon as the restore committed, and then for good.
                if doc
                    .store
                    .append_updates(doc.org, doc.asset, 1, &[update.as_slice()])
                    .await
                    .is_err()
                {
                    break;
                }
                stored += 1;
            }
            stored
        }
    });
    let compacting = tokio::spawn({
        let doc = doc.clone();
        async move {
            for _ in 0..10 {
                doc.store
                    .compact(doc.asset, CompactKind::Working)
                    .await
                    .unwrap();
            }
        }
    });
    tokio::time::sleep(Duration::from_millis(60)).await;
    let done = restored(
        doc.store
            .restore_version(&doc.scope(), blank, 1, &Allow::default())
            .await,
    );
    let stored = join(appending).await;
    join(compacting).await;
    assert!(update_seqs(doc.pool(), doc.asset, 1).await.is_empty());
    let kept = done.previous_version_id.unwrap();
    let generation = head(doc.pool(), doc.asset).await.unwrap().generation;
    restored(
        doc.store
            .restore_version(&doc.scope(), kept, generation, &Allow::default())
            .await,
    );
    let state = doc.store.load_state(doc.org, doc.asset).await.unwrap();
    assert_eq!(key_names(&replay(&state)).len(), stored);
    Arc::try_unwrap(doc).ok().unwrap().db.finish().await;
}

/// A purge of another document deletes a pin and then wants the storage row, a reclaim holds the blob
/// and waits for that pin, and the restore holds the storage row and waits for the blob.
#[tokio::test]
async fn a_restore_ended_to_break_a_deadlock_runs_again() {
    let (doc, mut writer, version) = edited_after_a_version().await;
    let reserved = support::blob(doc.pool(), doc.org, 10).await;
    let shared = support::blob(doc.pool(), doc.org, 10).await;
    doc.write(&[
        writer.blob_entry("a", reserved),
        writer.blob_entry("b", shared),
    ])
    .await;
    reserve_row(doc.pool(), doc.org, reserved, 10).await;
    let other = support::asset(doc.pool(), doc.org, doc.actor, "doc").await;
    pin(doc.pool(), doc.org, other, shared).await;

    let mut purge = doc.pool().begin().await.unwrap();
    sqlx::query("DELETE FROM crdt_snapshot_blob_pins WHERE asset_id = $1")
        .bind(other)
        .execute(&mut *purge)
        .await
        .unwrap();
    let mut reclaim = doc.pool().begin().await.unwrap();
    let reclaiming = tokio::spawn(async move {
        sqlx::query("DELETE FROM blobs WHERE id = $1")
            .bind(shared)
            .execute(&mut *reclaim)
            .await
            .map(|_| ())
    });
    wait_for_lock_waits(doc.pool(), 1).await;
    // PostgreSQL looks for a deadlock once, 1 s into a wait. Past it, the reclaim is not the one ended.
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    let guard = Arc::new(Allow::default());
    let restoring = tokio::spawn({
        let store = patient(compaction_support::store(doc.pool()))
            .with_reservation_releaser(Arc::new(PgUploadReservationReleaser));
        let (scope, guard) = (doc.scope(), guard.clone());
        async move {
            store
                .restore_version(&scope, version, 1, guard.as_ref())
                .await
        }
    });
    wait_for_lock_waits(doc.pool(), 2).await;
    sqlx::query("SELECT 1 FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(doc.org)
        .execute(&mut *purge)
        .await
        .unwrap();
    purge.rollback().await.unwrap();
    // The pin is back, so the key check keeps the blob.
    support::expect_sqlstate(join(reclaiming).await, "23503");
    let done = restored(join(restoring).await);
    assert_eq!(guard.checks.load(Ordering::SeqCst), 2);
    assert_eq!(
        pins_of(doc.pool(), done.previous_version_id.unwrap()).await,
        BTreeSet::from([reserved, shared])
    );
    doc.db.finish().await;
}

// --- the last attempt, which merges under the head lock ---

/// Extracts like the test extractor. While armed, a call reports that it began and then blocks its
/// thread until the test lets it go.
struct Stall {
    inner: MapBlobsExtractor,
    armed: AtomicBool,
    began: Notify,
    go: AtomicBool,
}

impl CompactionExtractor for Stall {
    fn kind(&self) -> AssetKind {
        self.inner.kind()
    }

    fn extract(&self, doc: &yrs::Doc) -> Result<ExtractedContent, ExtractError> {
        if self.armed.load(Ordering::SeqCst) {
            self.began.notify_one();
            for _ in 0..1_000 {
                if self.go.load(Ordering::SeqCst) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        self.inner.extract(doc)
    }
}

/// Starts a restore that someone types against before every attempt, stops its last merge under the
/// head lock, and lets one more edit wait for that lock.
async fn restore_stopped_under_the_lock(
    limit: Duration,
) -> (
    Doc,
    Uuid,
    Arc<Stall>,
    tokio::task::JoinHandle<RestoreOutcome>,
    tokio::task::JoinHandle<Result<UpdateAck, CrdtError>>,
) {
    let (doc, mut writer, version) = edited_after_a_version().await;
    let stall = Arc::new(Stall {
        inner: MapBlobsExtractor::new(AssetKind::Doc),
        armed: AtomicBool::new(false),
        began: Notify::new(),
        go: AtomicBool::new(false),
    });
    let store = CrdtStore::new(doc.pool().clone())
        .with_extractor(stall.clone())
        .with_config(CrdtConfig {
            restore_lock_limit: limit,
            ..CrdtConfig::default()
        });
    let updates = ["a", "b", "c", "d"]
        .map(|chunk| writer.text(chunk))
        .to_vec();
    let late = writer.text("e");
    let type_on = edits(&doc, updates, false);
    let write: Write = Box::new({
        let stall = stall.clone();
        move |attempt| {
            stall.armed.store(attempt == 3, Ordering::SeqCst);
            type_on(attempt)
        }
    });
    let scope = doc.scope();
    let restoring = tokio::spawn(async move {
        store
            .restore_version(&scope, version, 1, &Between::new(4, write))
            .await
    });
    wait(&stall.began).await;
    let appending = tokio::spawn({
        let (pool, org, asset) = (doc.pool().clone(), doc.org, doc.asset);
        async move {
            compaction_support::store(&pool)
                .append_updates(org, asset, 1, &[late.as_slice()])
                .await
        }
    });
    wait_for_lock_waits(doc.pool(), 1).await;
    (doc, version, stall, restoring, appending)
}

#[tokio::test]
async fn a_last_attempt_over_its_limit_lets_the_waiting_edit_through_and_changes_nothing() {
    // Long enough for the edit to start waiting on a busy machine, and below the 5 s it may wait.
    let limit = Duration::from_secs(2);
    let (doc, version, stall, restoring, appending) = restore_stopped_under_the_lock(limit).await;
    // The merge still hangs, so only the limit can have freed the head.
    let ack = join(appending).await.unwrap();
    assert_eq!((ack.generation, ack.last_seq), (1, 7));
    assert!(!restoring.is_finished(), "the call ends after its merge");
    stall.go.store(true, Ordering::SeqCst);
    let err = refused(join(restoring).await);
    assert!(matches!(err, VersionError::Contended), "{err:?}");
    assert_eq!(head(doc.pool(), doc.asset).await.unwrap().generation, 1);
    let kept: Vec<Uuid> = snapshots(doc.pool(), doc.asset)
        .await
        .iter()
        .map(|row| row.id)
        .collect();
    assert_eq!(kept, [version]);
    assert_eq!(doc.text().await, "one twoabcde");
    // Nobody types now, so the same call goes through.
    let done = restored(
        doc.store
            .restore_version(&doc.scope(), version, 1, &Allow::default())
            .await,
    );
    assert_eq!(done.generation, 2);
    doc.db.finish().await;
}

#[tokio::test]
async fn an_edit_that_waits_for_the_last_attempt_is_refused_as_stale_and_every_acknowledged_one_is_kept()
 {
    let limit = Duration::from_secs(4);
    let (doc, _, stall, restoring, appending) = restore_stopped_under_the_lock(limit).await;
    stall.go.store(true, Ordering::SeqCst);
    let done = restored(join(restoring).await);
    let err = join(appending).await.unwrap_err();
    assert!(
        matches!(err, CrdtError::StaleGeneration { current: 2 }),
        "{err:?}"
    );
    assert_eq!(doc.text().await, "one");
    let kept = text_of_version(&doc, done.previous_version_id.unwrap(), 2).await;
    assert_eq!(kept, "one twoabcd");
    doc.db.finish().await;
}

/// A guard whose audit write hangs in the database, under the head lock. It reports the transaction's
/// `(statement_timeout, lock_timeout, idle_in_transaction_session_timeout)` in milliseconds first.
#[derive(Default)]
struct Hang {
    inner: Allow,
    began: Notify,
    timeouts: Mutex<Option<(i64, i64, i64)>>,
}

impl VersionGuard for Hang {
    fn check<'a>(&'a self, conn: &'a mut PgConnection) -> BoxFuture<'a, Result<(), VersionDenied>> {
        self.inner.check(conn)
    }

    fn record<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        _change: &'a VersionChange,
    ) -> BoxFuture<'a, Result<(), VersionDenied>> {
        Box::pin(async move {
            let timeouts = sqlx::query_as(
                "SELECT max(setting::bigint) FILTER (WHERE name = 'statement_timeout'), \
                 max(setting::bigint) FILTER (WHERE name = 'lock_timeout'), \
                 max(setting::bigint) FILTER (WHERE name = 'idle_in_transaction_session_timeout') \
                 FROM pg_settings",
            )
            .fetch_one(&mut *conn)
            .await
            .unwrap();
            *self.timeouts.lock().unwrap() = Some(timeouts);
            self.began.notify_one();
            sqlx::query("SELECT pg_sleep(30)")
                .execute(conn)
                .await
                .map_err(|err| VersionDenied::Failed(Box::new(err)))?;
            Ok(())
        })
    }
}

#[tokio::test]
async fn a_statement_over_the_limit_ends_on_the_first_attempt_and_the_waiting_edit_is_stored() {
    let (doc, mut writer, version) = edited_after_a_version().await;
    let late = writer.text(" late");
    let store = compaction_support::store(doc.pool()).with_config(CrdtConfig {
        restore_lock_limit: Duration::from_secs(2),
        ..CrdtConfig::default()
    });
    let guard = Arc::new(Hang::default());
    let restoring = tokio::spawn({
        let (scope, guard) = (doc.scope(), guard.clone());
        async move {
            store
                .restore_version(&scope, version, 1, guard.as_ref())
                .await
        }
    });
    wait(&guard.began).await;
    // An append that waits for 5 s fails, so the acknowledgement proves that the head was freed.
    let ack = compaction_support::store(doc.pool())
        .append_updates(doc.org, doc.asset, 1, &[late.as_slice()])
        .await
        .unwrap();
    assert_eq!((ack.generation, ack.last_seq), (1, 3));
    let err = refused(join(restoring).await);
    assert!(matches!(err, VersionError::Contended), "{err:?}");
    assert_eq!(guard.inner.checks.load(Ordering::SeqCst), 1);
    // PostgreSQL ends the transaction by itself too, also while nothing runs in it.
    let (statement, lock, idle) = guard.timeouts.lock().unwrap().unwrap();
    assert!((1..=2_100).contains(&statement), "{statement}");
    assert!((1..=2_100).contains(&lock), "{lock}");
    assert!((1..=2_600).contains(&idle), "{idle}");
    assert_eq!(doc.text().await, "one two late");
    assert_eq!(snapshots(doc.pool(), doc.asset).await.len(), 1);
    doc.db.finish().await;
}

/// The call answers once the head is free, so a caller who tries again at once does not wait for it.
#[tokio::test]
async fn the_head_is_free_when_a_restore_over_its_limit_answers() {
    let (doc, _, version) = edited_after_a_version().await;
    let store = compaction_support::store(doc.pool()).with_config(CrdtConfig {
        restore_lock_limit: Duration::from_millis(500),
        ..CrdtConfig::default()
    });
    // Its connection is open already, so the probe reaches PostgreSQL right after the answer.
    let mut probe = doc.pool().begin().await.unwrap();
    let err = refused(
        store
            .restore_version(&doc.scope(), version, 1, &Hang::default())
            .await,
    );
    assert!(matches!(err, VersionError::Contended), "{err:?}");
    sqlx::query("SELECT 1 FROM crdt_heads WHERE asset_id = $1 FOR UPDATE NOWAIT")
        .bind(doc.asset)
        .execute(&mut *probe)
        .await
        .unwrap();
    probe.rollback().await.unwrap();
    doc.db.finish().await;
}

/// PostgreSQL grants the head lock and the answer never arrives, so no clock of the server's runs.
#[tokio::test]
async fn a_connection_cut_as_the_head_lock_is_granted_does_not_keep_the_head() {
    let (doc, mut writer, version) = edited_after_a_version().await;
    let late = writer.text(" late");
    let relay = Relay::start(doc.pool()).await;
    let store = compaction_support::store(&relay.pool).with_config(CrdtConfig {
        restore_lock_limit: Duration::from_secs(1),
        ..CrdtConfig::default()
    });
    let mut holder = doc.pool().begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crdt_heads WHERE asset_id = $1 FOR UPDATE")
        .bind(doc.asset)
        .execute(&mut *holder)
        .await
        .unwrap();
    let restoring = tokio::spawn({
        let scope = doc.scope();
        async move {
            store
                .restore_version(&scope, version, 1, &Allow::default())
                .await
        }
    });
    wait_for_lock_waits(doc.pool(), 1).await;
    relay.cut();
    let appending = tokio::spawn({
        let (pool, org, asset) = (doc.pool().clone(), doc.org, doc.asset);
        async move {
            compaction_support::store(&pool)
                .append_updates(org, asset, 1, &[late.as_slice()])
                .await
        }
    });
    wait_for_lock_waits(doc.pool(), 2).await;
    holder.rollback().await.unwrap();
    // An append waits for 5 s at most, so the acknowledgement proves that the head was freed.
    let ack = join(appending).await.unwrap();
    assert_eq!((ack.generation, ack.last_seq), (1, 3));
    refused(join(restoring).await);
    assert_eq!(doc.text().await, "one two late");
    doc.db.finish().await;
}

#[test]
fn twice_the_limit_is_below_the_time_an_append_waits_for_the_head() {
    let limit = CrdtConfig::default().restore_lock_limit;
    assert!(limit * 2 < Duration::from_secs(5), "{limit:?}");
}

// --- the lost reply ---

async fn wait(notify: &Notify) {
    tokio::time::timeout(Duration::from_secs(10), notify.notified())
        .await
        .unwrap();
}

/// Keeps PostgreSQL from ending a transaction that a seam holds open for longer than a restore may.
async fn hold_open(tx: &mut Transaction<'static, Postgres>) {
    sqlx::query("SET LOCAL idle_in_transaction_session_timeout = 0")
        .execute(&mut **tx)
        .await
        .unwrap();
}

/// Commits normally, but only once the test says so.
fn slow_commit(started: Arc<Notify>, release: Arc<Notify>) -> CommitSeam {
    Arc::new(move |mut tx| {
        let (started, release) = (started.clone(), release.clone());
        Box::pin(async move {
            hold_open(&mut tx).await;
            started.notify_one();
            release.notified().await;
            tx.commit().await
        })
    })
}

/// Reports the reply lost at once. The transaction stays open until `release`, then lands or rolls back.
fn lost_reply(started: Arc<Notify>, release: Arc<Notify>, lands: bool) -> CommitSeam {
    Arc::new(move |mut tx| {
        let (started, release) = (started.clone(), release.clone());
        Box::pin(async move {
            hold_open(&mut tx).await;
            started.notify_one();
            tokio::spawn(async move {
                release.notified().await;
                if lands {
                    tx.commit().await.unwrap();
                } else {
                    tx.rollback().await.unwrap();
                }
            });
            Err(sqlx::Error::Io(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "commit reply lost",
            )))
        })
    })
}

/// Starts a restore whose reply is lost and waits until its re-read hangs on the open transaction.
async fn restore_with_lost_reply(
    doc: &Doc,
    version: Uuid,
    lands: bool,
) -> (tokio::task::JoinHandle<RestoreOutcome>, Arc<Notify>) {
    let (started, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let store = patient(compaction_support::store(doc.pool()))
        .with_commit_seam_for_test(lost_reply(started.clone(), release.clone(), lands));
    let scope = doc.scope();
    let restoring = tokio::spawn(async move {
        store
            .restore_version(&scope, version, 1, &Allow::default())
            .await
    });
    wait(&started).await;
    wait_for_lock_waits(doc.pool(), 1).await;
    assert!(
        !restoring.is_finished(),
        "the answer waits for the transaction to end"
    );
    (restoring, release)
}

#[tokio::test]
async fn a_lost_reply_of_a_commit_that_landed_answers_as_a_success() {
    let (doc, _, version) = edited_after_a_version().await;
    let (restoring, release) = restore_with_lost_reply(&doc, version, true).await;
    release.notify_one();
    let done = restored(join(restoring).await);
    assert_eq!((done.generation, done.version.id), (2, version));
    assert!(done.previous_version_id.is_some());
    assert_eq!(doc.text().await, "one");
    doc.db.finish().await;
}

#[tokio::test]
async fn a_lost_reply_of_a_commit_that_rolled_back_is_an_error_and_nothing_changed() {
    let (doc, _, version) = edited_after_a_version().await;
    let events = content_updated_rows(doc.pool(), doc.org).await.len();
    let (restoring, release) = restore_with_lost_reply(&doc, version, false).await;
    release.notify_one();
    let outcome = join(restoring).await;
    assert!(
        matches!(
            outcome,
            RestoreOutcome::Settled(Err(VersionError::Storage(_)))
        ),
        "{outcome:?}"
    );
    assert_eq!(head(doc.pool(), doc.asset).await.unwrap().generation, 1);
    assert_eq!(snapshots(doc.pool(), doc.asset).await.len(), 1);
    assert_eq!(
        content_updated_rows(doc.pool(), doc.org).await.len(),
        events
    );
    let text = body_text(&replay(
        &doc.store.load_state(doc.org, doc.asset).await.unwrap(),
    ));
    assert_eq!(text, "one two");
    doc.db.finish().await;
}

#[tokio::test]
async fn a_re_read_that_fails_leaves_the_restore_unsettled_until_it_is_asked_again() {
    for lands in [true, false] {
        let (doc, _, version) = edited_after_a_version().await;
        let (restoring, release) = restore_with_lost_reply(&doc, version, lands).await;
        // The connection of the waiting re-read breaks, as when the database restarts.
        let killed: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM (SELECT pg_terminate_backend(pid) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock') k",
        )
        .fetch_one(doc.pool())
        .await
        .unwrap();
        assert_eq!(killed, 1);
        let RestoreOutcome::Unsettled(open) = join(restoring).await else {
            panic!("the restore has an answer it cannot know");
        };
        let wake = Arc::new(Notify::new());
        let settling = tokio::spawn({
            let store = compaction_support::store(doc.pool()).with_outbox_wake(wake.clone());
            let open = open.clone();
            async move { store.settle_restore(&open).await }
        });
        wait_for_lock_waits(doc.pool(), 1).await;
        release.notify_one();
        assert_eq!(join(settling).await.unwrap(), lands);
        let woken = tokio::time::timeout(Duration::from_millis(100), wake.notified()).await;
        assert_eq!(woken.is_ok(), lands);
        let UnsettledRestore {
            asset_id,
            generation,
            ..
        } = open;
        assert_eq!((asset_id, generation), (doc.asset, 2));
        doc.db.finish().await;
    }
}
