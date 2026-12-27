//! A thinning pass against everything else that touches a document in the same moment. The legal hold
//! double, or a trigger that waits for an advisory lock, stops the pass at a chosen step, so each
//! interleaving is the same on every run. Written before the build; do not edit to make a test pass.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{AssetPurgeHook, NoopLegalHoldGuard};
use achilles_crdt::test_support::MapBlobsExtractor;
use achilles_crdt::{
    BoxFuture, CompactionExtractor, CompactionPolicy, CrdtConfig, CrdtPurgeHook, CrdtStore,
    ExtractError, ExtractedContent, ThinningOutcome, ThinningReport, VersionError,
    run_compaction_worker,
};
use sqlx::{PgPool, Postgres, Transaction};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::compaction_support::{self, Writer, append, head, join, pins_of};
use crate::duplicate_race::wait_for_lock_waits;
use crate::support;
use crate::thinning_support::{
    DELETING, Hold, LOOKING, finished, left, live, one_day, reclaim_jobs, supersede_at, thin,
    thin_with,
};
use crate::version_support::{Allow, Doc, bookkeeping, patient, refused, restored};

/// A document with real content and three automatic versions of one day, of which the first two go.
/// The texts are "one", "one two" and "one two three"; the live state adds " four".
async fn with_history() -> (Arc<Doc>, Writer, Vec<Uuid>) {
    let doc = Doc::new().await;
    let mut writer = Writer::default();
    let mut versions = Vec::new();
    for chunk in ["one", " two", " three", " four"] {
        doc.write(&[writer.text(chunk)]).await;
        doc.store.checkpoint(doc.asset).await.unwrap();
        let row = head(doc.pool(), doc.asset).await.unwrap();
        versions.push(row.current_snapshot_id.unwrap());
    }
    versions.pop();
    for (version, hour) in versions.iter().zip(1..) {
        supersede_at(doc.pool(), *version, 5, hour).await;
    }
    (Arc::new(doc), writer, versions)
}

async fn finish(doc: Arc<Doc>) {
    Arc::try_unwrap(doc).ok().unwrap().db.finish().await;
}

/// What a task that starts inside a pass answers, taken once the pass is over.
type Later<T> = Arc<Mutex<Option<JoinHandle<T>>>>;

/// An act that starts `task` and comes back once it waits for a lock of the pass.
fn start_and_wait<T, F>(
    pool: &PgPool,
    task: F,
) -> (Later<T>, impl Fn() -> BoxFuture<'static, ()> + use<T, F>)
where
    T: Send + 'static,
    F: Fn() -> BoxFuture<'static, T> + Send + Sync + 'static,
{
    let later: Later<T> = Arc::default();
    let (pool, slot, task) = (pool.clone(), later.clone(), Arc::new(task));
    (later, move || {
        let (pool, slot, task) = (pool.clone(), slot.clone(), task.clone());
        Box::pin(async move {
            *slot.lock().unwrap() = Some(tokio::spawn(task()));
            wait_for_lock_waits(&pool, 1).await;
        })
    })
}

async fn answer<T>(later: &Later<T>) -> T {
    let started = later.lock().unwrap().take();
    join(started.expect("the act ran")).await
}

fn rename(doc: &Arc<Doc>, version: Uuid) -> impl Fn() -> BoxFuture<'static, bool> + use<> {
    let doc = doc.clone();
    move || {
        let doc = doc.clone();
        Box::pin(async move {
            let done = doc
                .store
                .name_version(&doc.scope(), version, "Keep me", &Allow::default())
                .await;
            match done {
                Ok(_) => true,
                Err(VersionError::NotFound) => false,
                Err(err) => panic!("naming failed: {err:?}"),
            }
        })
    }
}

/// Wraps an act whose answer the test does not need.
fn only<T: 'static>(
    act: impl Fn() -> BoxFuture<'static, T> + Send + Sync + 'static,
) -> impl Fn() -> BoxFuture<'static, ()> + Send + Sync + 'static {
    move || {
        let done = act();
        Box::pin(async move {
            done.await;
        })
    }
}

#[tokio::test]
async fn a_version_named_after_the_pass_chose_it_stays() {
    let (doc, _, versions) = with_history().await;
    let hold = Hold::acting(doc.asset, LOOKING, only(rename(&doc, versions[0])));
    assert_eq!(finished(thin_with(doc.pool(), &hold).await).deleted, 1);
    assert_eq!(bookkeeping(doc.pool(), versions[0]).await.kind, "named");
    let still = left(doc.pool(), doc.asset).await;
    assert!(!still.contains(&versions[1]) && still.contains(&versions[2]));
    drop(hold);
    finish(doc).await;
}

#[tokio::test]
async fn a_name_that_comes_too_late_answers_not_found() {
    let (doc, _, versions) = with_history().await;
    let (naming, act) = start_and_wait(doc.pool(), rename(&doc, versions[0]));
    let hold = Hold::acting(doc.asset, DELETING, act);
    assert_eq!(finished(thin_with(doc.pool(), &hold).await).deleted, 2);
    assert!(!answer(&naming).await, "the version was gone");
    drop(hold);
    finish(doc).await;
}

fn restore(
    doc: &Arc<Doc>,
    version: Uuid,
) -> impl Fn() -> BoxFuture<'static, achilles_crdt::RestoreOutcome> + use<> {
    let doc = doc.clone();
    move || {
        let doc = doc.clone();
        Box::pin(async move {
            doc.store
                .restore_version(&doc.scope(), version, 1, &Allow::default())
                .await
        })
    }
}

#[tokio::test]
async fn a_version_restored_after_the_pass_chose_it_is_the_live_state_and_stays() {
    let (doc, _, versions) = with_history().await;
    let done = Arc::new(Mutex::new(None));
    let act = {
        let (restore, done) = (restore(&doc, versions[0]), done.clone());
        move || -> BoxFuture<'static, ()> {
            let (restoring, done) = (restore(), done.clone());
            Box::pin(async move {
                *done.lock().unwrap() = Some(restored(restoring.await));
            })
        }
    };
    let hold = Hold::acting(doc.asset, LOOKING, act);
    assert_eq!(finished(thin_with(doc.pool(), &hold).await).deleted, 1);

    let done = done.lock().unwrap().take().expect("the restore ran");
    let row = head(doc.pool(), doc.asset).await.unwrap();
    assert_eq!(
        (row.generation, row.current_snapshot_id),
        (2, Some(versions[0]))
    );
    assert_eq!(doc.text().await, "one");
    // The way back: the state that the restore replaced, superseded a moment ago.
    let still = left(doc.pool(), doc.asset).await;
    assert!(still.contains(&done.previous_version_id.unwrap()));
    assert_eq!(thin(doc.pool()).await, ThinningReport::default());
    drop(hold);
    finish(doc).await;
}

/// Restored and then replaced again: it is an automatic version like before, but its age starts anew.
#[tokio::test]
async fn a_version_superseded_anew_after_the_pass_chose_it_stays() {
    let (doc, _, versions) = with_history().await;
    let act = {
        let (doc, restore) = (doc.clone(), restore(&doc, versions[0]));
        move || -> BoxFuture<'static, ()> {
            let (doc, restoring) = (doc.clone(), restore());
            Box::pin(async move {
                let generation = restored(restoring.await).generation;
                let edit = Writer::default().text("anew");
                append(&doc.store, doc.org, doc.asset, generation, &[edit]).await;
                doc.store.checkpoint(doc.asset).await.unwrap();
            })
        }
    };
    let hold = Hold::acting(doc.asset, LOOKING, act);
    assert_eq!(finished(thin_with(doc.pool(), &hold).await).deleted, 1);
    let again = bookkeeping(doc.pool(), versions[0]).await;
    assert_eq!(
        (again.kind.as_str(), again.superseded),
        ("checkpoint", true)
    );
    drop(hold);
    finish(doc).await;
}

#[tokio::test]
async fn a_restore_that_comes_too_late_answers_not_found_and_changes_nothing() {
    let (doc, _, versions) = with_history().await;
    let (restoring, act) = start_and_wait(doc.pool(), restore(&doc, versions[0]));
    let hold = Hold::acting(doc.asset, DELETING, act);
    assert_eq!(finished(thin_with(doc.pool(), &hold).await).deleted, 2);
    let err = refused(answer(&restoring).await);
    assert!(matches!(err, VersionError::NotFound), "{err:?}");
    assert_eq!(head(doc.pool(), doc.asset).await.unwrap().generation, 1);
    assert_eq!(doc.text().await, "one two three four");
    drop(hold);
    finish(doc).await;
}

/// Before the pass takes its locks, and while it holds them: the state a compaction leaves stays.
#[tokio::test]
async fn a_version_that_a_compaction_leaves_in_between_stays() {
    for at in [LOOKING, DELETING] {
        let (doc, mut writer, versions) = with_history().await;
        let left_now = head(doc.pool(), doc.asset)
            .await
            .unwrap()
            .current_snapshot_id
            .unwrap();
        let update = writer.text(" five");
        let compact = {
            let doc = doc.clone();
            move || -> BoxFuture<'static, ()> {
                let (doc, update) = (doc.clone(), update.clone());
                Box::pin(async move {
                    doc.write(&[update]).await;
                    doc.store.checkpoint(doc.asset).await.unwrap();
                })
            }
        };
        if at == LOOKING {
            let hold = Hold::acting(doc.asset, at, compact);
            assert_eq!(finished(thin_with(doc.pool(), &hold).await).deleted, 2);
        } else {
            let (compacting, act) = start_and_wait(doc.pool(), compact);
            let hold = Hold::acting(doc.asset, at, act);
            assert_eq!(finished(thin_with(doc.pool(), &hold).await).deleted, 2);
            answer(&compacting).await;
        }
        assert!(bookkeeping(doc.pool(), left_now).await.superseded);
        let still = left(doc.pool(), doc.asset).await;
        assert_eq!(
            still.len(),
            3,
            "the day's last, the one left now, the live one"
        );
        assert!(still.contains(&versions[2]) && still.contains(&left_now));
        assert_eq!(doc.text().await, "one two three four five");
        finish(doc).await;
    }
}

#[tokio::test]
async fn a_setting_changed_after_the_pass_chose_leaves_the_document_for_the_next_one() {
    let (doc, _, versions) = with_history().await;
    let keep_more = {
        let (pool, org) = (doc.pool().clone(), doc.org);
        move || -> BoxFuture<'static, ()> {
            let pool = pool.clone();
            Box::pin(async move {
                sqlx::query(
                    "INSERT INTO crdt_version_retention \
                     (id, org_id, keep_all_hours, keep_daily_days, keep_weekly_days) \
                     VALUES ($1, $2, 720, 30, 90)",
                )
                .bind(Uuid::now_v7())
                .bind(org)
                .execute(&pool)
                .await
                .unwrap();
            })
        }
    };
    let hold = Hold::acting(doc.asset, LOOKING, keep_more);
    assert_eq!(
        finished(thin_with(doc.pool(), &hold).await),
        ThinningReport::default()
    );
    assert!(
        left(doc.pool(), doc.asset)
            .await
            .is_superset(&versions.iter().copied().collect())
    );
    finish(doc).await;
}

/// The hold writer of W8-3 locks the asset at least `FOR KEY SHARE`. It must wait for a pass that has
/// already asked whether the document is held.
#[tokio::test]
async fn a_hold_placed_while_a_pass_deletes_waits_for_it() {
    let (doc, _, _) = with_history().await;
    let refused_lock = {
        let (pool, asset) = (doc.pool().clone(), doc.asset);
        move || -> BoxFuture<'static, ()> {
            let pool = pool.clone();
            Box::pin(async move {
                let locked = sqlx::query(
                    "SELECT 1 FROM workspace_assets WHERE id = $1 FOR KEY SHARE NOWAIT",
                )
                .bind(asset)
                .fetch_one(&pool)
                .await;
                support::expect_sqlstate(locked, "55P03");
            })
        }
    };
    let hold = Hold::acting(doc.asset, DELETING, refused_lock);
    assert_eq!(finished(thin_with(doc.pool(), &hold).await).deleted, 2);
    assert_eq!(hold.times(doc.asset), DELETING);
    finish(doc).await;
}

#[tokio::test]
async fn a_hold_placed_or_unreadable_after_the_pass_chose_keeps_everything() {
    let (doc, _, _) = with_history().await;
    let before = left(doc.pool(), doc.asset).await;
    let hold = Hold::failing(&[(doc.asset, DELETING)]);
    let report = finished(thin_with(doc.pool(), &hold).await);
    assert_eq!((report.failed, report.deleted), (1, 0));
    let held_late = Hold::late(doc.asset, DELETING);
    let report = finished(thin_with(doc.pool(), &held_late).await);
    assert_eq!((report.held, report.failed, report.deleted), (1, 0, 0));
    assert_eq!(left(doc.pool(), doc.asset).await, before);
    finish(doc).await;
}

#[tokio::test]
async fn a_second_pass_is_skipped_while_one_runs() {
    for at in [LOOKING, DELETING] {
        let (doc, _, _) = with_history().await;
        let outcome = Arc::new(Mutex::new(None));
        let second = {
            let (pool, outcome) = (doc.pool().clone(), outcome.clone());
            move || -> BoxFuture<'static, ()> {
                let (pool, outcome) = (pool.clone(), outcome.clone());
                Box::pin(async move {
                    let second = thin_with(&pool, &NoopLegalHoldGuard).await;
                    *outcome.lock().unwrap() = Some(second);
                })
            }
        };
        let hold = Hold::acting(doc.asset, at, second);
        assert_eq!(finished(thin_with(doc.pool(), &hold).await).deleted, 2);
        assert_eq!(
            outcome.lock().unwrap().take(),
            Some(ThinningOutcome::Skipped)
        );
        assert_eq!(
            thin(doc.pool()).await,
            ThinningReport::default(),
            "the lock is free again"
        );
        finish(doc).await;
    }
}

/// A pass that is dropped, as at shutdown, leaves no lock and no half-deleted batch behind.
#[tokio::test]
async fn a_pass_dropped_halfway_deletes_nothing_and_frees_its_lock() {
    let (doc, _, _) = with_history().await;
    let before = left(doc.pool(), doc.asset).await;
    let hold = Hold::acting(doc.asset, DELETING, || Box::pin(std::future::pending()));
    let dropped = tokio::time::timeout(Duration::from_secs(1), thin_with(doc.pool(), &hold)).await;
    assert!(dropped.is_err());
    assert_eq!(left(doc.pool(), doc.asset).await, before);
    let mut report = ThinningReport::default();
    for _ in 0..100 {
        // PostgreSQL frees the advisory lock once it sees that the connection is closed.
        if let ThinningOutcome::Finished(done) = thin_with(doc.pool(), &NoopLegalHoldGuard).await {
            report = done;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(report.deleted, 2);
    finish(doc).await;
}

/// Extracts like the test extractor, but first a pass deletes the version it reads.
struct ThinsFirst {
    inner: MapBlobsExtractor,
    pool: PgPool,
    deleted: Arc<Mutex<Option<u64>>>,
}

impl CompactionExtractor for ThinsFirst {
    fn kind(&self) -> AssetKind {
        self.inner.kind()
    }

    fn extract(&self, doc: &yrs::Doc) -> Result<ExtractedContent, ExtractError> {
        let report = tokio::runtime::Handle::current().block_on(thin(&self.pool));
        self.deleted.lock().unwrap().get_or_insert(report.deleted);
        self.inner.extract(doc)
    }
}

#[tokio::test]
async fn a_version_that_goes_while_its_images_are_read_gets_no_pin() {
    let doc = Doc::new().await;
    let blob = support::blob(doc.pool(), doc.org, 10).await;
    let mut writer = Writer::default();
    doc.write(&[writer.blob_entry("pic", blob)]).await;
    doc.store.checkpoint(doc.asset).await.unwrap();
    let version = head(doc.pool(), doc.asset)
        .await
        .unwrap()
        .current_snapshot_id
        .unwrap();
    doc.write(&[writer.blob_remove("pic")]).await;
    doc.store.checkpoint(doc.asset).await.unwrap();
    supersede_at(doc.pool(), version, 400, 0).await;
    sqlx::query("DELETE FROM crdt_snapshot_blob_pins WHERE snapshot_id = $1")
        .bind(version)
        .execute(doc.pool())
        .await
        .unwrap();
    sqlx::query("UPDATE crdt_snapshots SET repin_at = now() WHERE id = $1")
        .bind(version)
        .execute(doc.pool())
        .await
        .unwrap();

    let deleted = Arc::new(Mutex::new(None));
    let store = CrdtStore::new(doc.pool().clone())
        .with_config(CrdtConfig {
            policy: CompactionPolicy {
                poll_interval: Duration::from_secs(60),
                ..CompactionPolicy::default()
            },
            ..CrdtConfig::default()
        })
        .with_extractor(Arc::new(ThinsFirst {
            inner: MapBlobsExtractor::new(AssetKind::Doc),
            pool: doc.pool().clone(),
            deleted: deleted.clone(),
        }));
    let (stop, stopped) = watch::channel(false);
    let worker = tokio::spawn(run_compaction_worker(Arc::new(store), stopped));
    for _ in 0..250 {
        if deleted.lock().unwrap().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    stop.send(true).unwrap();
    join(worker).await;
    assert_eq!(*deleted.lock().unwrap(), Some(1), "the pass ran in between");
    assert!(!left(doc.pool(), doc.asset).await.contains(&version));
    assert!(pins_of(doc.pool(), version).await.is_empty());
    doc.db.finish().await;
}

// --- images: a pass deletes pins, and others hold what a pin points at ---

/// A document of plain rows with a day of three versions, of which two go, all with `blobs` pinned.
async fn with_images(doc: &Doc, asset: Uuid, blobs: &[Uuid]) -> Vec<Uuid> {
    live(doc.pool(), doc.org, asset).await;
    let day = one_day(doc.pool(), doc.org, asset, 3).await;
    for version in &day[..2] {
        for blob in blobs {
            support::insert_pin(doc.pool(), doc.org, asset, *version, *blob).await;
        }
    }
    day
}

async fn images(doc: &Doc, count: usize) -> Vec<Uuid> {
    let mut blobs = Vec::new();
    for _ in 0..count {
        blobs.push(support::blob(doc.pool(), doc.org, 10).await);
    }
    blobs
}

/// An upload holds the organization's storage row. A pass that waited for it would hold the head of
/// the document meanwhile, and everyone who types in it would wait too.
#[tokio::test]
async fn a_pass_does_not_wait_for_a_running_upload_and_nobody_who_types_does() {
    let doc = Doc::new().await;
    let blobs = images(&doc, 2).await;
    with_images(&doc, doc.asset, &blobs).await;
    let mut upload = doc.pool().begin().await.unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id) VALUES ($1) \
         ON CONFLICT (org_id) DO UPDATE SET updated_at = now()",
    )
    .bind(doc.org)
    .execute(&mut *upload)
    .await
    .unwrap();
    sqlx::query("SELECT 1 FROM blobs WHERE org_id = $1 FOR UPDATE")
        .bind(doc.org)
        .execute(&mut *upload)
        .await
        .unwrap();

    let both = async {
        let report = thin(doc.pool()).await;
        doc.write(&[support::key_update("typed", "x")]).await;
        report
    };
    // Less than the 5 s after which a wait for a lock fails.
    let report = tokio::time::timeout(Duration::from_secs(4), both)
        .await
        .expect("neither waits for the upload");
    assert_eq!(report.deleted, 2);
    upload.commit().await.unwrap();
    assert_eq!(reclaim_jobs(doc.pool(), doc.org).await, blobs);
    doc.db.finish().await;
}

/// Makes every delete of a snapshot wait for `key`, which the returned transaction holds: a pass then
/// stops after it deleted its pins.
async fn stop_after_the_pins(pool: &PgPool) -> Transaction<'static, Postgres> {
    sqlx::raw_sql(
        "CREATE FUNCTION wait_here() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN PERFORM pg_advisory_xact_lock_shared(4711); RETURN OLD; END $$; \
         CREATE TRIGGER trg_wait_here BEFORE DELETE ON crdt_snapshots \
         FOR EACH ROW EXECUTE FUNCTION wait_here();",
    )
    .execute(pool)
    .await
    .unwrap();
    let mut barrier = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(4711)")
        .execute(&mut *barrier)
        .await
        .unwrap();
    barrier
}

/// A `blob.reclaim` deletes the image's row and waits for the pin that the pass is deleting. The pass
/// asks for no blob and no storage row after that, so nothing goes round in a circle.
#[tokio::test]
async fn a_reclaim_that_waits_for_a_pin_of_the_pass_does_not_deadlock() {
    let doc = Doc::new().await;
    let blobs = images(&doc, 1).await;
    let day = with_images(&doc, doc.asset, &blobs).await;
    let barrier = stop_after_the_pins(doc.pool()).await;
    let passing = tokio::spawn({
        let pool = doc.pool().clone();
        async move { thin(&pool).await }
    });
    wait_for_lock_waits(doc.pool(), 1).await;
    let reclaiming = tokio::spawn({
        let (pool, blob) = (doc.pool().clone(), blobs[0]);
        async move {
            sqlx::query("DELETE FROM blobs WHERE id = $1")
                .bind(blob)
                .execute(&pool)
                .await
                .map(|done| done.rows_affected())
        }
    });
    wait_for_lock_waits(doc.pool(), 2).await;
    // PostgreSQL looks for a deadlock 1 s into a wait.
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    barrier.rollback().await.unwrap();
    assert_eq!(
        join(passing).await,
        ThinningReport {
            documents: 1,
            deleted: 2,
            held: 0,
            failed: 0
        }
    );
    assert_eq!(join(reclaiming).await.unwrap(), 1, "no pin was left");
    assert!(left(doc.pool(), doc.asset).await.contains(&day[2]));
    doc.db.finish().await;
}

fn purge(pool: &PgPool, org: Uuid, asset: Uuid) -> impl Fn() -> BoxFuture<'static, ()> + use<> {
    let pool = pool.clone();
    move || {
        let pool = pool.clone();
        Box::pin(async move {
            let tx = open_purge(&pool, org, asset).await;
            tx.commit().await.unwrap();
        })
    }
}

/// The locks and the document hook of a permanent delete, not yet committed.
async fn open_purge(pool: &PgPool, org: Uuid, asset: Uuid) -> Transaction<'static, Postgres> {
    let mut tx = pool.begin().await.unwrap();
    for (lock, id) in [
        (
            "SELECT 1 FROM organizations WHERE id = $1 FOR KEY SHARE",
            org,
        ),
        (
            "SELECT 1 FROM workspace_assets WHERE id = $1 FOR UPDATE",
            asset,
        ),
    ] {
        sqlx::query(lock).bind(id).execute(&mut *tx).await.unwrap();
    }
    CrdtPurgeHook
        .purge_asset(&mut *tx, org, asset, AssetKind::Doc)
        .await
        .unwrap();
    sqlx::query("DELETE FROM workspace_assets WHERE id = $1")
        .bind(asset)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

#[tokio::test]
async fn a_purge_of_the_same_document_goes_before_or_after_the_pass() {
    for at in [LOOKING, DELETING] {
        let doc = Doc::new().await;
        let blobs = images(&doc, 3).await;
        with_images(&doc, doc.asset, &blobs).await;
        let purging = purge(doc.pool(), doc.org, doc.asset);
        let report = if at == LOOKING {
            let hold = Hold::acting(doc.asset, at, purging);
            finished(thin_with(doc.pool(), &hold).await)
        } else {
            let (later, act) = start_and_wait(doc.pool(), purging);
            let hold = Hold::acting(doc.asset, at, act);
            let report = finished(thin_with(doc.pool(), &hold).await);
            answer(&later).await;
            report
        };
        let deleted = if at == LOOKING { 0 } else { 2 };
        assert_eq!((report.deleted, report.failed), (deleted, 0), "at {at}");
        assert!(left(doc.pool(), doc.asset).await.is_empty());
        let jobs: BTreeSet<Uuid> = reclaim_jobs(doc.pool(), doc.org)
            .await
            .into_iter()
            .collect();
        assert_eq!(jobs, blobs.iter().copied().collect(), "at {at}");
        doc.db.finish().await;
    }
}

/// The purge of another document has deleted its pins on the same images and written its jobs, and has
/// not committed. The pass writes the same jobs and must not wait for it.
#[tokio::test]
async fn an_open_purge_of_a_document_with_the_same_images_is_not_waited_for() {
    let doc = Doc::new().await;
    let other = support::asset(doc.pool(), doc.org, doc.actor, "doc").await;
    let blobs = images(&doc, 3).await;
    with_images(&doc, doc.asset, &blobs).await;
    with_images(&doc, other, &blobs).await;
    let purging = open_purge(doc.pool(), doc.org, other).await;
    // The pass also comes to the document that is being purged, and gives up on it after 5 s.
    let hold = Hold::on(&[other]);
    let report = tokio::time::timeout(Duration::from_secs(4), thin_with(doc.pool(), &hold))
        .await
        .expect("the pass does not wait");
    assert_eq!(finished(report).deleted, 2);
    purging.commit().await.unwrap();
    let mut jobs = reclaim_jobs(doc.pool(), doc.org).await;
    jobs.sort();
    let mut expected = [blobs.clone(), blobs].concat();
    expected.sort();
    assert_eq!(jobs, expected, "a job from each, whichever commits last");
    doc.db.finish().await;
}

/// How long the rounds below may go on until a pass has deleted something.
const AT_MOST: Duration = Duration::from_secs(60);

/// What the passes of the race below came to, for the message when none of them deletes anything.
/// The times count from its start.
#[derive(Debug, Default)]
struct Passes {
    rounds: u32,
    first: Duration,
    last: Duration,
    skipped: u32,
    empty: u32,
    deleted: u64,
    failed: u64,
    /// The first five that were not skipped, with their start and end.
    reports: Vec<(Duration, Duration, ThinningReport)>,
}

impl Passes {
    fn begin(&mut self, now: Duration) {
        if self.rounds == 0 {
            self.first = now;
        }
        self.rounds += 1;
        self.last = now;
    }

    fn end(&mut self, began: Duration, now: Duration, outcome: ThinningOutcome) {
        let (ThinningOutcome::Finished(report) | ThinningOutcome::LimitReached { report, .. }) =
            outcome
        else {
            self.skipped += 1;
            return;
        };
        self.empty += u32::from(report.deleted == 0);
        self.deleted += report.deleted;
        self.failed += report.failed;
        if self.reports.len() < 5 {
            self.reports.push((began, now, report));
        }
    }
}

/// Everything at once on two documents that share images: nothing fails, no edit is lost, and what a
/// person named or restored is there.
#[tokio::test]
async fn passes_edits_names_restores_and_a_purge_at_once() {
    let doc = Arc::new(Doc::new().await);
    let (pool, org) = (doc.pool().clone(), doc.org);
    let blobs = images(&doc, 4).await;
    let other = support::asset(&pool, org, doc.actor, "doc").await;
    with_images(&doc, other, &blobs).await;
    let mut writer = Writer::default();
    let mut updates = Vec::new();
    for (key, blob) in ["a", "b", "c", "d"].into_iter().zip(&blobs) {
        updates.push(writer.blob_entry(key, *blob));
    }
    doc.write(&updates).await;

    // Old enough to go at any moment: every version the document leaves turns five days old at once.
    let aging = tokio::spawn({
        let (pool, asset) = (pool.clone(), doc.asset);
        async move {
            loop {
                sqlx::query(
                    "UPDATE crdt_snapshots SET superseded_at = superseded_at - interval '5 days' \
                     WHERE asset_id = $1 AND superseded_at > now() - interval '1 day' \
                     AND id IN (SELECT id FROM crdt_snapshots WHERE asset_id = $1 FOR UPDATE SKIP LOCKED)",
                )
                .bind(asset)
                .execute(&pool)
                .await
                .unwrap();
                tokio::time::sleep(Duration::from_millis(3)).await;
            }
        }
    });
    let (stop, stopped) = watch::channel(false);
    let started = Instant::now();
    let seen = Arc::new(Mutex::new(Passes::default()));
    let mut passes = Vec::new();
    for _ in 0..2 {
        let (pool, stopped, seen) = (pool.clone(), stopped.clone(), seen.clone());
        passes.push(tokio::spawn(async move {
            while !*stopped.borrow() {
                tokio::time::sleep(Duration::from_millis(1)).await;
                let began = started.elapsed();
                seen.lock().unwrap().begin(began);
                let outcome = thin_with(&pool, &NoopLegalHoldGuard).await;
                seen.lock().unwrap().end(began, started.elapsed(), outcome);
            }
        }));
    }
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            purge(&pool, org, other)().await;
        }
    });

    let mut named = Vec::new();
    let mut generation = 1;
    let mut round = 0_u32;
    // A pass on a slow machine can look before there is anything to delete and end after the twelfth
    // round, so the rounds go on until one has deleted something beside them.
    while round < 12 || seen.lock().unwrap().deleted == 0 {
        // Judged after the passes are joined, so that a pass that panicked is what the test reports.
        if round >= 12 && started.elapsed() >= AT_MOST {
            break;
        }
        let store = patient(compaction_support::store(&pool));
        append(&store, org, doc.asset, generation, &[writer.text("x")]).await;
        store.checkpoint(doc.asset).await.unwrap();
        if round.is_multiple_of(3) {
            let version = store
                .name_live_state(&doc.scope(), &format!("Round {round}"), &Allow::default())
                .await
                .unwrap();
            named.push(version.id);
        }
        if round % 4 == 3 {
            let target = named[0];
            let done = restored(
                store
                    .restore_version(&doc.scope(), target, generation, &Allow::default())
                    .await,
            );
            generation = done.generation;
            // As a client does after a 4409: what comes next does not build on edits that are gone.
            writer = Writer::default();
        }
        round += 1;
    }
    stop.send(true).unwrap();
    for pass in passes {
        join(pass).await;
    }
    join(purging).await;
    aging.abort();
    {
        let seen = seen.lock().unwrap();
        assert_eq!(seen.failed, 0, "{seen:?}");
        assert!(
            seen.deleted > 0,
            "no pass deleted anything in {round} rounds: {seen:?}"
        );
    }
    let still = left(&pool, doc.asset).await;
    assert!(named.iter().all(|id| still.contains(id)));
    assert!(left(&pool, other).await.is_empty());
    let row = head(&pool, doc.asset).await.unwrap();
    assert_eq!(row.generation, generation);
    assert!(!doc.text().await.is_empty());
    let current = row.current_snapshot_id.unwrap();
    assert_eq!(
        pins_of(&pool, current).await,
        blobs.iter().copied().collect()
    );
    finish(doc).await;
}
