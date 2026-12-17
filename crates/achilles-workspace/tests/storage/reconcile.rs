//! Behaviour 12 to 14 of the W4-2c plan (the daily storage reconciliation) and Decisions 10, 12 and
//! 13. `reconcile_org` rebuilds the org ledger and its refs rows from the file versions and repairs
//! any drift; the loop walks every org in id order on keyset pages until shutdown. Written by slice
//! B's implementing worker, test first, before `storage/reconcile.rs` exists.

use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use achilles_workspace::WorkspaceError;
use achilles_workspace::storage::{
    ReconcileOutcome, STORAGE_RECONCILE_FIRST_DELAY, STORAGE_RECONCILE_RETRY_DELAY, reconcile_org,
    run_storage_reconcile_loop, run_storage_reconcile_loop_with_page_size,
    run_storage_reconcile_once,
};
use sqlx::{AssertSqlSafe, PgPool};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::layer::{Context, SubscriberExt};
use uuid::Uuid;

use crate::support::{self, TestDb};

/// Long enough that the loop never runs a second pass during a test.
const HOUR: Duration = Duration::from_secs(3_600);

/// The sizes of the fixture's blobs, in bytes.
const LIVE: i64 = 100;
const LIVE_THUMB: i64 = 10;
const SHARED: i64 = 300;
const TRASHED: i64 = 200;
const TRASHED_THUMB: i64 = 20;
const RESERVED: i64 = 50;
/// What a correct ledger holds for the fixture: the live files, the shared blob counted once.
const ACTIVE: i64 = LIVE + LIVE_THUMB + SHARED;
/// What a correct ledger holds for the fixture's trashed file and its thumbnail.
const TRASHED_TOTAL: i64 = TRASHED + TRASHED_THUMB;

/// One org with two live file versions, one trashed file version and one reservation. The shared
/// blob is the version of one live file and of one trashed file, so it is live and trashed at once.
struct Files {
    org: Uuid,
    live: Uuid,
    live_thumb: Uuid,
    shared: Uuid,
    trashed: Uuid,
    trashed_thumb: Uuid,
}

/// Builds the fixture's assets, versions, blobs and reservation. Writes no refs row and no ledger
/// counter, so the ledger starts as the reservation alone leaves it.
async fn files(pool: &PgPool) -> Files {
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let live = support::ready_blob(pool, org, LIVE).await;
    let live_thumb = support::ready_blob(pool, org, LIVE_THUMB).await;
    let shared = support::ready_blob(pool, org, SHARED).await;
    let trashed = support::ready_blob(pool, org, TRASHED).await;
    let trashed_thumb = support::ready_blob(pool, org, TRASHED_THUMB).await;
    let reserved = support::pending_blob(pool, org, RESERVED).await;
    file_asset(pool, org, owner, live, Some(live_thumb), false).await;
    file_asset(pool, org, owner, shared, None, false).await;
    file_asset(pool, org, owner, trashed, Some(trashed_thumb), true).await;
    file_asset(pool, org, owner, shared, None, true).await;
    support::reservation(pool, org, reserved, RESERVED, 3_600.0).await;
    Files {
        org,
        live,
        live_thumb,
        shared,
        trashed,
        trashed_thumb,
    }
}

/// A file asset of a new owner whose one version holds `blob` and, when given, `thumbnail`. The
/// asset is in Trash when `trashed` is set. Returns the asset id.
async fn file_asset(
    pool: &PgPool,
    org: Uuid,
    owner: Uuid,
    blob: Uuid,
    thumbnail: Option<Uuid>,
    trashed: bool,
) -> Uuid {
    let asset = support::asset(pool, org, owner, "file").await;
    let version = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, thumbnail_blob_id) \
         VALUES ($1, $2, $3, 1, $4, $5)",
    )
    .bind(version)
    .bind(org)
    .bind(asset)
    .bind(blob)
    .bind(thumbnail)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("UPDATE workspace_assets SET current_file_version_id = $2 WHERE id = $1")
        .bind(asset)
        .bind(version)
        .execute(pool)
        .await
        .unwrap();
    if trashed {
        sqlx::query(
            "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' \
             WHERE id = $1",
        )
        .bind(asset)
        .execute(pool)
        .await
        .unwrap();
    }
    asset
}

/// An org with one live file whose blob has no refs row and no ledger row: drift for the pass.
async fn drifted_org(pool: &PgPool) -> Uuid {
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let blob = support::ready_blob(pool, org, 40).await;
    file_asset(pool, org, owner, blob, None, false).await;
    org
}

/// Writes the refs rows and the ledger counters a correct ledger holds for `f`.
async fn write_correct_refs_and_ledger(pool: &PgPool, f: &Files) {
    support::refs_row(pool, f.org, f.live, LIVE, 1, 0).await;
    support::refs_row(pool, f.org, f.live_thumb, LIVE_THUMB, 1, 0).await;
    support::refs_row(pool, f.org, f.shared, SHARED, 1, 1).await;
    support::refs_row(pool, f.org, f.trashed, TRASHED, 0, 1).await;
    support::refs_row(pool, f.org, f.trashed_thumb, TRASHED_THUMB, 0, 1).await;
    support::seed_ledger(pool, f.org, ACTIVE, TRASHED_TOTAL, RESERVED).await;
}

/// Asserts the refs rows and the counters a correct ledger holds for `f`.
async fn assert_correct_state(pool: &PgPool, f: &Files) {
    assert_eq!(support::refs(pool, f.org, f.live).await, Some((LIVE, 1, 0)));
    assert_eq!(
        support::refs(pool, f.org, f.live_thumb).await,
        Some((LIVE_THUMB, 1, 0))
    );
    assert_eq!(
        support::refs(pool, f.org, f.shared).await,
        Some((SHARED, 1, 1)),
        "a blob with a live and a trashed version keeps both counts"
    );
    assert_eq!(
        support::refs(pool, f.org, f.trashed).await,
        Some((TRASHED, 0, 1))
    );
    assert_eq!(
        support::refs(pool, f.org, f.trashed_thumb).await,
        Some((TRASHED_THUMB, 0, 1)),
        "a trashed version's thumbnail counts as trashed"
    );
    assert_eq!(
        support::ledger(pool, f.org).await,
        (ACTIVE, TRASHED_TOTAL, RESERVED),
        "the shared blob counts once, in active only"
    );
}

/// One `warn!` or `info!` event as the test saw it: its level and its fields as text.
struct Recorded {
    level: Level,
    fields: Vec<(String, String)>,
}

impl Recorded {
    fn field(&self, name: &str) -> Option<String> {
        self.fields
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    }
}

/// The events recorded while a guard from [`Events::install`] is alive.
#[derive(Clone, Default)]
struct Events(Arc<Mutex<Vec<Recorded>>>);

impl Events {
    /// Records this thread's events until the returned guard drops. The tests run on the
    /// current-thread runtime, so the spawned loop's events land here too.
    fn install(&self) -> tracing::subscriber::DefaultGuard {
        let recorder = Recorder(Arc::clone(&self.0));
        tracing::subscriber::set_default(tracing_subscriber::registry().with(recorder))
    }

    /// The drift events, in the order they were recorded.
    fn drift_events(&self) -> Vec<Recorded> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|event| event.field("metric").as_deref() == Some("workspace_storage_drift"))
            .map(|event| Recorded {
                level: event.level,
                fields: event.fields.clone(),
            })
            .collect()
    }

    /// The org of each drift event, in the order recorded.
    fn drift_orgs(&self) -> Vec<String> {
        self.drift_events()
            .iter()
            .filter_map(|event| event.field("org_id"))
            .collect()
    }

    /// Whether a whole pass failed, which the loop logs as a `warn!` carrying the `error`.
    fn pass_failed(&self) -> bool {
        self.0
            .lock()
            .unwrap()
            .iter()
            .any(|event| event.level == Level::WARN && event.field("error").is_some())
    }
}

/// Copies each event into an [`Events`] log.
struct Recorder(Arc<Mutex<Vec<Recorded>>>);

impl<S: Subscriber> Layer<S> for Recorder {
    fn on_event(&self, event: &Event<'_>, _context: Context<'_, S>) {
        let mut collected = Collected(Vec::new());
        event.record(&mut collected);
        self.0.lock().unwrap().push(Recorded {
            level: *event.metadata().level(),
            fields: collected.0,
        });
    }
}

struct Collected(Vec<(String, String)>);

impl Visit for Collected {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.0.push((field.name().to_owned(), value.to_owned()));
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.0.push((field.name().to_owned(), format!("{value:?}")));
    }
}

/// Polls `done` every 10 ms for up to 20 s. Yields between polls, so the spawned loop runs.
async fn wait_until(mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < deadline, "the loop did not finish in time");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Waits for a spawned loop to return after its shutdown signal, and fails if it panicked.
async fn join_within(task: JoinHandle<()>) {
    tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the loop returns after shutdown")
        .expect("the loop does not panic");
}

#[tokio::test]
async fn reconcile_changes_nothing_and_logs_nothing_when_the_ledger_is_correct() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let f = files(pool).await;
    write_correct_refs_and_ledger(pool, &f).await;
    let events = Events::default();
    let _guard = events.install();
    // The preset UPDATE leaves `updated_at` alone, so its `xmin` is what shows the row was rewritten.
    let row_before: (String, String) = sqlx::query_as(
        "SELECT updated_at::text, xmin::text FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(f.org)
    .fetch_one(pool)
    .await
    .unwrap();

    let outcome = reconcile_org(pool, f.org).await.unwrap();

    assert_eq!(outcome, ReconcileOutcome::default(), "no drift to repair");
    assert_correct_state(pool, &f).await;
    let row_after: (String, String) = sqlx::query_as(
        "SELECT updated_at::text, xmin::text FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(f.org)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(
        row_after, row_before,
        "a clean pass leaves the org row's updated_at (and the row itself) untouched"
    );
    assert!(
        events.drift_events().is_empty(),
        "no drift event without drift"
    );
    assert!(support::reclaim_jobs(pool, f.org).await.is_empty());
    db.finish().await;
}

#[tokio::test]
async fn reconcile_restores_hand_edited_counters_and_refs_and_logs_one_drift_event() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let f = files(pool).await;
    write_correct_refs_and_ledger(pool, &f).await;
    support::seed_ledger(pool, f.org, 1, 2, 3).await;
    sqlx::query(
        "UPDATE workspace_blob_refs SET live_ref_count = 4, trashed_ref_count = 0 \
         WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(f.org)
    .bind(f.shared)
    .execute(pool)
    .await
    .unwrap();
    let events = Events::default();
    let _guard = events.install();

    let outcome = reconcile_org(pool, f.org).await.unwrap();

    assert!(outcome.has_drift());
    assert_correct_state(pool, &f).await;
    let drift = events.drift_events();
    assert_eq!(drift.len(), 1, "one drift event for the whole org");
    assert_eq!(drift[0].level, Level::WARN);
    assert_eq!(drift[0].field("org_id"), Some(f.org.to_string()));
    db.finish().await;
}

#[tokio::test]
async fn reconcile_counts_a_trashed_version_and_a_shared_blob_by_their_state() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let f = files(pool).await;

    let outcome = reconcile_org(pool, f.org).await.unwrap();

    assert_eq!(
        outcome.refs_added.len(),
        5,
        "one refs row per blob a version names"
    );
    assert_correct_state(pool, &f).await;
    db.finish().await;
}

#[tokio::test]
async fn reconcile_deletes_a_refs_row_with_no_version_and_schedules_one_reclaim() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let blob = support::ready_blob(pool, org, 40).await;
    support::refs_row(pool, org, blob, 40, 1, 0).await;
    support::seed_ledger(pool, org, 40, 0, 0).await;

    reconcile_org(pool, org).await.unwrap();

    assert_eq!(support::refs(pool, org, blob).await, None);
    assert_eq!(support::ledger(pool, org).await, (0, 0, 0));
    assert_eq!(
        support::reclaim_jobs(pool, org).await,
        vec![blob.to_string()],
        "exactly one blob.reclaim for the blob"
    );

    reconcile_org(pool, org).await.unwrap();
    assert_eq!(
        support::reclaim_jobs(pool, org).await,
        vec![blob.to_string()],
        "a second pass schedules no second reclaim"
    );
    db.finish().await;
}

#[tokio::test]
async fn reconcile_adds_a_refs_row_for_a_version_that_has_none() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let blob = support::ready_blob(pool, org, 40).await;
    file_asset(pool, org, owner, blob, None, false).await;

    let outcome = reconcile_org(pool, org).await.unwrap();

    assert_eq!(outcome.refs_added, vec![blob]);
    assert_eq!(support::refs(pool, org, blob).await, Some((40, 1, 0)));
    assert_eq!(support::ledger(pool, org).await, (40, 0, 0));
    assert!(support::reclaim_jobs(pool, org).await.is_empty());
    db.finish().await;
}

#[tokio::test]
async fn reconcile_prunes_expired_reservations_and_keeps_the_unexpired_ones() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let expired = support::ready_blob(pool, org, 70).await;
    let unexpired = support::pending_blob(pool, org, 30).await;
    support::reservation(pool, org, expired, 70, -60.0).await;
    support::reservation(pool, org, unexpired, 30, 3_600.0).await;

    reconcile_org(pool, org).await.unwrap();

    assert_eq!(
        support::reservations(pool, org).await,
        vec![(unexpired, 30)],
        "only the unexpired reservation remains"
    );
    assert_eq!(support::ledger(pool, org).await, (0, 0, 30));
    assert_eq!(
        support::reclaim_jobs(pool, org).await,
        vec![expired.to_string()],
        "the expired ready blob is reclaimed once"
    );
    db.finish().await;
}

#[tokio::test]
async fn reconcile_repairs_a_reserved_counter_below_the_expired_reservations() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let expired = support::ready_blob(pool, org, 70).await;
    let unexpired = support::pending_blob(pool, org, 30).await;
    support::reservation(pool, org, expired, 70, -60.0).await;
    support::reservation(pool, org, unexpired, 30, 3_600.0).await;
    support::seed_ledger(pool, org, 0, 0, 0).await;

    reconcile_org(pool, org)
        .await
        .expect("a counter below the expired sum must not fail the pass");

    assert_eq!(support::ledger(pool, org).await, (0, 0, 30));
    assert_eq!(
        support::reservations(pool, org).await,
        vec![(unexpired, 30)]
    );
    db.finish().await;
}

#[tokio::test]
async fn reconcile_waits_for_a_writer_that_holds_the_org_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = drifted_org(pool).await;
    let holder = support::hold_org_row(pool, org).await;
    let task = {
        let pool = pool.clone();
        tokio::spawn(async move { reconcile_org(&pool, org).await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;

    assert!(!task.is_finished(), "the pass waits for the held org row");
    holder.rollback().await.unwrap();
    let outcome = support::join(task).await.unwrap();

    assert!(outcome.has_drift());
    assert_eq!(support::ledger(pool, org).await.0, 40);
    db.finish().await;
}

#[tokio::test]
async fn reconcile_sees_an_attach_committed_by_the_writer_holding_the_org_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let blob = support::ready_blob(pool, org, 40).await;
    let mut holder = support::hold_org_row(pool, org).await;
    let task = {
        let pool = pool.clone();
        tokio::spawn(async move { reconcile_org(&pool, org).await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!task.is_finished(), "the pass waits for the held org row");

    // What an attach writes, inside the transaction holding the org row, while the pass waits.
    let asset = Uuid::now_v7();
    let version = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, 'file', 'Storage asset', $3)",
    )
    .bind(asset)
    .bind(org)
    .bind(owner)
    .execute(&mut *holder)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, thumbnail_blob_id) \
         VALUES ($1, $2, $3, 1, $4, NULL)",
    )
    .bind(version)
    .bind(org)
    .bind(asset)
    .bind(blob)
    .execute(&mut *holder)
    .await
    .unwrap();
    sqlx::query("UPDATE workspace_assets SET current_file_version_id = $2 WHERE id = $1")
        .bind(asset)
        .bind(version)
        .execute(&mut *holder)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO workspace_blob_refs \
         (org_id, blob_id, size_bytes, live_ref_count, trashed_ref_count) \
         VALUES ($1, $2, 40, 1, 0)",
    )
    .bind(org)
    .bind(blob)
    .execute(&mut *holder)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE workspace_org_storage \
         SET active_blob_bytes = active_blob_bytes + 40 WHERE org_id = $1",
    )
    .bind(org)
    .execute(&mut *holder)
    .await
    .unwrap();
    holder.commit().await.unwrap();

    let outcome = support::join(task).await.unwrap();

    assert_eq!(
        outcome,
        ReconcileOutcome::default(),
        "the pass sees the committed attach and finds no drift"
    );
    assert_eq!(support::refs(pool, org, blob).await, Some((40, 1, 0)));
    assert_eq!(support::ledger(pool, org).await, (40, 0, 0));
    assert!(
        support::reclaim_jobs(pool, org).await.is_empty(),
        "no blob.reclaim for the attached blob"
    );
    db.finish().await;
}

#[tokio::test]
async fn reconcile_gives_up_after_the_request_lock_timeout() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = drifted_org(pool).await;
    let holder = support::hold_org_row(pool, org).await;
    let task = {
        let pool = pool.clone();
        tokio::spawn(async move { reconcile_org(&pool, org).await })
    };

    // The request transaction carries the 5 s lock_timeout, so the wait ends with 55P03.
    let err = support::join(task)
        .await
        .expect_err("the wait must time out");
    holder.rollback().await.unwrap();

    match err {
        WorkspaceError::Database(db_err) => assert_eq!(
            db_err
                .as_database_error()
                .and_then(|db_err| db_err.code())
                .as_deref(),
            Some("55P03"),
        ),
        other => panic!("expected a lock timeout, got {other}"),
    }
    assert_eq!(
        support::ledger(pool, org).await,
        (0, 0, 0),
        "nothing was written"
    );
    db.finish().await;
}

#[tokio::test]
async fn the_loop_reconciles_every_org_in_id_order_across_keyset_pages() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let mut orgs = Vec::new();
    for _ in 0..5 {
        orgs.push(drifted_org(&pool).await);
    }
    orgs.sort();
    let expected: Vec<String> = orgs.iter().map(Uuid::to_string).collect();
    let events = Events::default();
    let _guard = events.install();
    let (stop, shutdown) = watch::channel(false);
    // Page size 2 makes five orgs take three pages.
    let task = tokio::spawn(run_storage_reconcile_loop_with_page_size(
        pool.clone(),
        Duration::ZERO,
        HOUR,
        2,
        STORAGE_RECONCILE_RETRY_DELAY,
        shutdown,
    ));

    wait_until(|| events.drift_orgs().len() == expected.len()).await;
    stop.send(true).unwrap();
    join_within(task).await;

    assert_eq!(events.drift_orgs(), expected, "every org once, in id order");
    db.finish().await;
}

#[tokio::test]
async fn the_loop_keeps_going_after_one_org_fails() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let mut orgs = Vec::new();
    for _ in 0..5 {
        orgs.push(drifted_org(&pool).await);
    }
    orgs.sort();
    let failing = orgs[2];
    // Every insert of the failing org's ledger row raises, so only its pass fails. Created after the
    // orgs are drifted, because the fixtures write no ledger rows.
    sqlx::raw_sql(
        "CREATE FUNCTION fail_org_ledger() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE TRIGGER fail_org_ledger BEFORE INSERT ON workspace_org_storage \
         FOR EACH ROW WHEN (NEW.org_id = '{failing}'::uuid) EXECUTE FUNCTION fail_org_ledger()"
    )))
    .execute(&pool)
    .await
    .unwrap();
    let expected: Vec<String> = orgs
        .iter()
        .filter(|org| **org != failing)
        .map(Uuid::to_string)
        .collect();
    let events = Events::default();
    let _guard = events.install();
    let (stop, shutdown) = watch::channel(false);
    let task = tokio::spawn(run_storage_reconcile_loop_with_page_size(
        pool.clone(),
        Duration::ZERO,
        HOUR,
        2,
        STORAGE_RECONCILE_RETRY_DELAY,
        shutdown,
    ));

    wait_until(|| events.drift_orgs().len() == expected.len()).await;
    stop.send(true).unwrap();
    join_within(task).await;

    assert_eq!(
        events.drift_orgs(),
        expected,
        "the other four orgs are repaired, in order"
    );
    db.finish().await;
}

#[tokio::test]
async fn the_loop_retries_soon_after_a_pass_fails_to_list_organizations() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = drifted_org(&pool).await;
    let events = Events::default();
    let _guard = events.install();
    // The pass lists the organizations first, so without that table it fails before the org.
    sqlx::query("ALTER TABLE organizations RENAME TO organizations_hidden_by_reconcile_test")
        .execute(&pool)
        .await
        .unwrap();
    let (stop, shutdown) = watch::channel(false);
    let task = tokio::spawn(run_storage_reconcile_loop_with_page_size(
        pool.clone(),
        Duration::ZERO,
        HOUR,
        100,
        Duration::from_millis(250),
        shutdown,
    ));

    wait_until(|| events.pass_failed()).await;
    sqlx::query("ALTER TABLE organizations_hidden_by_reconcile_test RENAME TO organizations")
        .execute(&pool)
        .await
        .unwrap();
    wait_until(|| events.drift_orgs() == vec![org.to_string()]).await;
    stop.send(true).unwrap();
    join_within(task).await;

    assert_eq!(support::ledger(&pool, org).await, (40, 0, 0));
    db.finish().await;
}

#[tokio::test]
async fn the_loop_returns_when_shutdown_is_signalled() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let (stop, shutdown) = watch::channel(false);
    let task = tokio::spawn(run_storage_reconcile_loop(
        pool.clone(),
        Duration::ZERO,
        HOUR,
        shutdown,
    ));

    stop.send(true).unwrap();
    join_within(task).await;

    db.finish().await;
}

#[tokio::test]
async fn the_loop_changes_nothing_while_it_waits_out_its_first_delay() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = drifted_org(&pool).await;
    let (stop, shutdown) = watch::channel(false);
    let task = tokio::spawn(run_storage_reconcile_loop(
        pool.clone(),
        STORAGE_RECONCILE_FIRST_DELAY,
        HOUR,
        shutdown,
    ));

    tokio::time::sleep(Duration::from_millis(300)).await;

    assert!(
        !support::ledger_row_exists(&pool, org).await,
        "no pass ran during the first delay"
    );
    assert_eq!(support::ledger(&pool, org).await, (0, 0, 0));
    stop.send(true).unwrap();
    join_within(task).await;

    db.finish().await;
}

#[tokio::test]
async fn a_pass_skips_while_another_connection_holds_the_advisory_lock() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = drifted_org(pool).await;
    // The pass's own lock name, held on a separate session as another server would hold it.
    let mut holder = pool.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock(hashtextextended($1, 0))")
        .bind("achilles_storage_reconcile")
        .execute(&mut *holder)
        .await
        .unwrap();

    let ran = run_storage_reconcile_once(pool).await.unwrap();

    assert!(!ran, "the pass is skipped while the lock is held");
    assert!(
        !support::ledger_row_exists(pool, org).await,
        "nothing changed while the lock was held"
    );
    assert_eq!(support::ledger(pool, org).await, (0, 0, 0));

    sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
        .bind("achilles_storage_reconcile")
        .execute(&mut *holder)
        .await
        .unwrap();
    drop(holder);

    let ran = run_storage_reconcile_once(pool).await.unwrap();

    assert!(ran, "the pass runs once the lock is released");
    assert_eq!(support::ledger(pool, org).await, (40, 0, 0));
    db.finish().await;
}

#[tokio::test]
async fn the_loop_returns_well_before_the_lock_timeout_when_shutdown_arrives_mid_pass() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = drifted_org(&pool).await;
    let holder = support::hold_org_row(&pool, org).await;
    let (stop, shutdown) = watch::channel(false);
    let task = tokio::spawn(run_storage_reconcile_loop(
        pool.clone(),
        Duration::ZERO,
        HOUR,
        shutdown,
    ));
    tokio::time::sleep(Duration::from_millis(300)).await;

    // Another session, so its try-lock answers whether the pass holds the advisory lock.
    let mut probe = pool.acquire().await.unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let taken_by_probe: bool =
            sqlx::query_scalar("SELECT pg_try_advisory_lock(hashtextextended($1, 0))")
                .bind("achilles_storage_reconcile")
                .fetch_one(&mut *probe)
                .await
                .unwrap();
        if !taken_by_probe {
            break;
        }
        sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
            .bind("achilles_storage_reconcile")
            .execute(&mut *probe)
            .await
            .unwrap();
        assert!(
            Instant::now() < deadline,
            "the pass never took the advisory lock"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let signalled = Instant::now();
    stop.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .expect("the loop returns well before the 5 s lock timeout")
        .expect("the loop does not panic");
    assert!(signalled.elapsed() < Duration::from_secs(2));

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let taken: bool =
            sqlx::query_scalar("SELECT pg_try_advisory_lock(hashtextextended($1, 0))")
                .bind("achilles_storage_reconcile")
                .fetch_one(&mut *probe)
                .await
                .unwrap();
        if taken {
            sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
                .bind("achilles_storage_reconcile")
                .execute(&mut *probe)
                .await
                .unwrap();
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the advisory lock was not released"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    holder.rollback().await.unwrap();
    drop(probe);
    db.finish().await;
}
