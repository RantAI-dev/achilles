#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The Empty Trash walk's bounds against PostgreSQL: a spent time budget stops the walk
//! with a partial, audited outcome and a resumable cursor, and a short final page ends the
//! walk without an extra empty-page read. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

#[path = "trash_purge_budget_pg/frozen_clock.rs"]
mod frozen_clock;
#[path = "trash_purge_budget_pg/late_start.rs"]
mod late_start;
#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{AssetPurgeHook, BoxFuture, LegalHoldGuard, StorageHookError};
use achilles_db::jobs::{JobRegistry, recover_failed_jobs, run_due_jobs_for_org};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermError, PermissionService, PgPermissionService, PgTupleWriter,
    Relation, Subject,
};
use achilles_workspace::WorkspaceHooks;
use achilles_workspace::WorkspaceService;
use achilles_workspace::assets::trash_summary::{
    EMPTY_TRASH_SUMMARY_JOB_KIND, TRASH_SUMMARY_EXISTS_SQL, TRASH_SUMMARY_PURGE_COUNT_SQL,
};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::storage::PgUploadReservationReleaser;
use frozen_clock::{PurgeTakes, on_clock_frozen_until, on_frozen_clock, real_sleep};
use pg::TestDb;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

async fn server_pool(db: &TestDb) -> PgPool {
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let options = PgConnectOptions::from_str(&url)
        .unwrap()
        .database(db.db_name());
    PgPoolOptions::new()
        .max_connections(10)
        .acquire_timeout(Duration::from_secs(3))
        .connect_with(options)
        .await
        .unwrap()
}

fn plain_hooks() -> WorkspaceHooks {
    WorkspaceHooks::builder()
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .build()
        .unwrap()
}

fn service(pool: PgPool, hooks: WorkspaceHooks) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    WorkspaceService::new(pool, perm, hooks)
}

fn service_with_perm(
    pool: PgPool,
    hooks: WorkspaceHooks,
    perm: Arc<dyn PermissionService>,
) -> WorkspaceService {
    WorkspaceService::new(pool, perm, hooks)
}

async fn write_org_tuples(pool: &PgPool, org: Uuid, user: Uuid, role: OrgRole) {
    let tuples = org_role_tuples(org, user, role).unwrap();
    if tuples.is_empty() {
        return;
    }
    let ctx = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    let mut tx = pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, OrgId::new(org).unwrap(), &ctx, &tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Budget Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn member(pool: &PgPool, org_id: Uuid, role: &str, tuples: OrgRole) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Budget Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let email = format!("{}@budget.test", user.simple());
    sqlx::query(
        "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
         VALUES ($1, $2, $3, $4, true)",
    )
    .bind(Uuid::now_v7())
    .bind(user)
    .bind(&email)
    .bind(achilles_auth::email::normalize(&email))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(user)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
    write_org_tuples(pool, org_id, user, tuples).await;
    user
}

fn owner_caller(user: Uuid, org_id: Uuid) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    }
}

async fn count1(pool: &PgPool, sql: &str, org_id: Uuid, asset_id: Uuid) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.to_owned()))
        .bind(org_id)
        .bind(asset_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Rows naming the asset in every asset-keyed table (audit history aside).
async fn asset_rows(pool: &PgPool, org_id: Uuid, asset_id: Uuid) -> i64 {
    count1(
        pool,
        "SELECT \
         (SELECT count(*) FROM workspace_assets WHERE org_id = $1 AND id = $2) \
         + (SELECT count(*) FROM workspace_file_versions WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM workspace_asset_grants WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM workspace_asset_stars WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM workspace_share_links WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM crdt_heads WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM crdt_snapshots WHERE org_id = $1 AND asset_id = $2) \
         + (SELECT count(*) FROM permission_tuples WHERE org_id = $1 \
             AND ((object_type = 'asset' AND object_id = $2) \
                  OR (subject_type = 'asset' AND subject_id = $2)))",
        org_id,
        asset_id,
    )
    .await
}

async fn audit_count(pool: &PgPool, org_id: Uuid, action: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = $2")
        .bind(org_id)
        .bind(action)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Trashed purgeable docs for one owner, inserted directly: `count` rows a minute
/// apart, newest first in walk order. Returns their ids.
async fn trashed_docs(pool: &PgPool, org_id: Uuid, owner: Uuid, count: i32) -> Vec<Uuid> {
    let ids: Vec<Uuid> = (0..count).map(|_| Uuid::now_v7()).collect();
    let ages: Vec<i32> = (0..count).collect();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
         SELECT u.id, $1, 'doc', 'Budgeted', $2, \
                now() - (u.age || ' minutes')::interval, \
                now() - (u.age || ' minutes')::interval + interval '30 days' \
         FROM unnest($3::uuid[], $4::int[]) AS u(id, age)",
    )
    .bind(org_id)
    .bind(owner)
    .bind(&ids)
    .bind(&ages)
    .execute(pool)
    .await
    .unwrap();
    ids
}

#[tokio::test]
async fn empty_trash_with_no_time_budget_purges_nothing_and_reports_more() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let ids = trashed_docs(&pool, org_id, owner, 3).await;
    let svc = service(pool.clone(), plain_hooks());

    let emptied = svc
        .empty_trash_within(&me, 500, None, Duration::ZERO)
        .await
        .unwrap();
    assert_eq!(
        emptied.purged_count, 0,
        "the budget stop precedes any purge"
    );
    assert!(emptied.has_more, "the unreached rows are reported");
    assert_eq!(
        emptied.next_cursor, None,
        "no row was examined and no cursor came in, so resuming starts again from the top"
    );
    assert_eq!(
        audit_count(&pool, org_id, "workspace.trash_emptied").await,
        1,
        "the partial outcome is still audited"
    );
    for id in &ids {
        assert_eq!(asset_rows(&pool, org_id, *id).await, 1);
    }

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn empty_trash_stops_at_its_time_budget_and_resumes_from_the_cursor() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    trashed_docs(&pool, org_id, owner, 10).await;

    let hooks = WorkspaceHooks::builder()
        .with_purge_hook(Arc::new(PurgeTakes(Duration::from_millis(50))))
        .build()
        .unwrap();
    let guarded = service(pool.clone(), hooks);
    let budget = Duration::from_millis(300);
    let first = on_frozen_clock(guarded.empty_trash_within(&me, 500, None, budget))
        .await
        .unwrap();
    assert_eq!(
        first.purged_count, 6,
        "six 50 ms purges spend the 300 ms budget and a seventh does not start"
    );
    assert!(first.has_more);
    let cursor = first.next_cursor.clone().expect("walk stopped mid-Trash");

    let rest = on_frozen_clock(guarded.empty_trash(&me, 500, Some(&cursor)))
        .await
        .unwrap();
    assert_eq!(
        first.purged_count + rest.purged_count,
        10,
        "resuming after the cursor loses no row and repeats none"
    );
    assert!(!rest.has_more);
    assert_eq!(rest.next_cursor, None);

    pool.close().await;
    db.finish().await;
}

/// Records how many ids each `held` call carried, holding nothing.
struct CountingGuard(Arc<Mutex<Vec<usize>>>);

impl LegalHoldGuard<PgConnection> for CountingGuard {
    fn held<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _object_type: &'a str,
        ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        Box::pin(async move {
            self.0.lock().unwrap().push(ids.len());
            Ok(Vec::new())
        })
    }
}

/// A Trash smaller than one page ends the walk on that short page: the holds read for an
/// extra empty page (a `held` call carrying no ids) never happens.
#[tokio::test]
async fn empty_trash_ends_its_walk_on_a_short_page() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let ids = trashed_docs(&pool, org_id, owner, 3).await;

    let calls = Arc::new(Mutex::new(Vec::new()));
    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(CountingGuard(Arc::clone(&calls))))
        .build()
        .unwrap();
    let svc = service(pool.clone(), hooks);
    let emptied = svc
        .empty_trash(&owner_caller(owner, org_id), 500, None)
        .await
        .unwrap();
    assert_eq!(emptied.purged_count, ids.len());
    assert!(!emptied.has_more);
    {
        let calls = calls.lock().unwrap();
        assert!(
            !calls.contains(&0),
            "no holds read for an empty page: {calls:?}"
        );
    }

    pool.close().await;
    db.finish().await;
}

/// Sleeps in every shallow Space listing, so loading the caller's managed Spaces takes
/// about 900 ms (three listings). Everything else delegates at once.
struct SlowShallowPerm {
    inner: PgPermissionService,
    delay: Duration,
}

impl PermissionService for SlowShallowPerm {
    fn check<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object: &'a ObjectRef,
    ) -> BoxFuture<'a, Result<bool, PermError>> {
        self.inner.check(org, subject, relation, object)
    }

    fn list_objects<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        self.inner.list_objects(org, subject, relation, object_type)
    }

    fn list_objects_shallow<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        self.inner
            .list_objects_shallow(org, subject, relation, object_type)
    }

    fn list_objects_shallow_on<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        Box::pin(async move {
            tokio::time::sleep(self.delay).await;
            self.inner
                .list_objects_shallow_on(conn, org, subject, relation, object_type)
                .await
        })
    }
}

/// The managed-Space read is part of the call, so its time counts against the budget: a
/// read that alone overruns a 400 ms budget leaves nothing for the walk.
#[tokio::test]
async fn empty_trash_counts_the_managed_space_read_against_its_budget() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let ids = trashed_docs(&pool, org_id, owner, 3).await;

    let perm: Arc<dyn PermissionService> = Arc::new(SlowShallowPerm {
        inner: PgPermissionService::new(pool.clone()),
        delay: Duration::from_millis(300),
    });
    let svc = service_with_perm(pool.clone(), plain_hooks(), perm);
    let emptied = svc
        .empty_trash_within(&me, 500, None, Duration::from_millis(400))
        .await
        .unwrap();
    assert_eq!(
        emptied.purged_count, 0,
        "the managed-Space read alone spends the budget, so the walk purges nothing"
    );
    assert!(emptied.has_more);
    for id in &ids {
        assert_eq!(asset_rows(&pool, org_id, *id).await, 1);
    }

    pool.close().await;
    db.finish().await;
}

/// Holds every asset but one: the walk's three `held` calls are fast, every later
/// (probe) call spends 600 ms of the frozen clock, so the probe's first page alone
/// crosses the budget the walk finished inside.
struct SlowHeldGuard {
    purgeable: Uuid,
    calls: Arc<Mutex<usize>>,
}

impl LegalHoldGuard<PgConnection> for SlowHeldGuard {
    fn held<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _object_type: &'a str,
        ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        Box::pin(async move {
            let call = {
                let mut calls = self.calls.lock().unwrap();
                *calls += 1;
                *calls
            };
            if call > 3 {
                tokio::time::advance(Duration::from_millis(600)).await;
            }
            Ok(ids
                .iter()
                .copied()
                .filter(|id| *id != self.purgeable)
                .collect())
        })
    }
}

/// The `hasMore` probe is part of the call too: after a fast walk ends at its attempt
/// limit well inside a 600 ms budget, the probe's first page (600 ms of holds) crosses
/// the deadline, so the probe stops there instead of paging through every remaining
/// held row, and reports more left.
#[tokio::test]
async fn empty_trash_probe_stops_at_the_deadline() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    // 250 held, one purgeable, 250 held, newest first: the walk spends three held calls
    // reaching the purgeable row, then its attempt limit ends the walk.
    let ids = trashed_docs(&pool, org_id, owner, 501).await;
    let purgeable = ids[250];

    let calls = Arc::new(Mutex::new(0_usize));
    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(SlowHeldGuard {
            purgeable,
            calls: Arc::clone(&calls),
        }))
        .build()
        .unwrap();
    let svc = service(pool.clone(), hooks);
    let (emptied, elapsed) = on_frozen_clock(async {
        let started = tokio::time::Instant::now();
        let budget = Duration::from_millis(600);
        let emptied = svc.empty_trash_within(&me, 1, None, budget).await;
        (emptied.unwrap(), started.elapsed())
    })
    .await;
    assert_eq!(emptied.purged_count, 1, "the one purgeable row went");
    assert!(
        emptied.has_more,
        "a probe stopped by the deadline reports the rows it did not reach"
    );
    assert_eq!(asset_rows(&pool, org_id, purgeable).await, 0);
    let held_calls = *calls.lock().unwrap();
    assert_eq!(held_calls, 4, "three walk calls and one probe page");
    assert_eq!(
        elapsed,
        Duration::from_millis(600),
        "the probe spends one slow page and starts no other"
    );

    pool.close().await;
    db.finish().await;
}

/// Twenty walks against a slow purge hook: every call stops within its budget plus one
/// in-flight unit of work (and the page and audit units after it), reports more left, and
/// leaves each asset whole or gone, never half-purged.
#[tokio::test]
async fn empty_trash_total_time_stays_bounded_over_twenty_walks() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    for walk in 0..20 {
        let org_id = org(&pool).await;
        let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
        let me = owner_caller(owner, org_id);
        let ids = trashed_docs(&pool, org_id, owner, 10).await;
        let hooks = WorkspaceHooks::builder()
            .with_purge_hook(Arc::new(PurgeTakes(Duration::from_millis(50))))
            .build()
            .unwrap();
        let svc = service(pool.clone(), hooks);
        let (emptied, elapsed) = on_frozen_clock(async {
            let started = tokio::time::Instant::now();
            let budget = Duration::from_millis(220);
            let emptied = svc.empty_trash_within(&me, 500, None, budget).await;
            (emptied.unwrap(), started.elapsed())
        })
        .await;
        assert_eq!(
            emptied.purged_count, 5,
            "walk {walk}: the 220 ms budget stops a 50 ms-per-asset walk after five"
        );
        assert!(emptied.has_more, "walk {walk}");
        assert_eq!(
            elapsed,
            Duration::from_millis(250),
            "walk {walk}: the budget plus what is left of the purge in flight"
        );
        let mut gone = 0_usize;
        for id in &ids {
            let rows = asset_rows(&pool, org_id, *id).await;
            assert!(
                rows == 0 || rows == 1,
                "walk {walk}: asset {id} is whole or gone, never half-purged: {rows} rows"
            );
            if rows == 0 {
                gone += 1;
            }
        }
        assert_eq!(gone, emptied.purged_count, "walk {walk}");
    }

    pool.close().await;
    db.finish().await;
}

/// `(purgedCount, actor_id, recovered)` of every `workspace.trash_emptied` summary
/// carrying `call_id`, oldest first.
async fn summaries_for_call(pool: &PgPool, org_id: Uuid, call_id: Uuid) -> Vec<(i64, Uuid, bool)> {
    sqlx::query_as(
        "SELECT (metadata->>'purgedCount')::bigint, actor_id, \
                COALESCE((metadata->>'recovered')::boolean, false) \
         FROM audit_logs \
         WHERE org_id = $1 AND action = 'workspace.trash_emptied' \
           AND metadata->>'emptyTrashCallId' = $2 \
         ORDER BY created_at, id",
    )
    .bind(org_id)
    .bind(call_id.to_string())
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Inserts `count` per-asset purge audit rows for one finished Empty Trash call whose
/// summary never landed, as a connection drop after its purges committed leaves behind.
async fn insert_orphan_purges(
    pool: &PgPool,
    org_id: Uuid,
    actor: Uuid,
    request_id: &str,
    call_id: Uuid,
    count: i32,
) {
    for _ in 0..count {
        let asset_id = Uuid::now_v7();
        let metadata = format!(
            "{{\"assetId\":\"{asset_id}\",\"kind\":\"doc\",\"reason\":\"empty_trash\",\
             \"freedBytes\":0,\"emptyTrashCallId\":\"{call_id}\"}}"
        );
        sqlx::query(
            "INSERT INTO audit_logs \
             (id, org_id, actor_type, actor_id, request_id, action, object_type, object_id, \
              outcome, metadata, created_at, updated_at) \
             VALUES (gen_random_uuid(), $1, 'user', $2, $3, 'workspace.asset_purged', \
                     'asset', $4, 'succeeded', $5::jsonb, now(), now())",
        )
        .bind(org_id)
        .bind(actor)
        .bind(request_id)
        .bind(asset_id)
        .bind(metadata)
        .execute(pool)
        .await
        .unwrap();
    }
}

fn summary_registry() -> JobRegistry {
    achilles_workspace::assets::register_job_handlers(JobRegistry::new()).unwrap()
}

fn epoch_ms_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

/// Schedules one summary job row for `call_id` as a walk would have left it.
async fn insert_summary_job(
    pool: &PgPool,
    org_id: Uuid,
    call_id: Uuid,
    actor: Uuid,
    request_id: &str,
    started_at_ms: i64,
) {
    let payload = format!(
        "{{\"callId\":\"{call_id}\",\"actorType\":\"user\",\"actorId\":\"{actor}\",\
         \"requestId\":\"{request_id}\",\"startedAtMs\":{started_at_ms}}}"
    );
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, payload, run_at)          VALUES (gen_random_uuid(), $1, $2, $3::jsonb, now() - interval '1 minute')",
    )
    .bind(org_id)
    .bind(EMPTY_TRASH_SUMMARY_JOB_KIND)
    .bind(payload)
    .execute(pool)
    .await
    .unwrap();
}

/// Runs every due summary job for the org, advancing the due window past the
/// few-minute delay a walk schedules.
async fn run_summary_jobs(pool: &PgPool, org_id: Uuid) {
    run_due_jobs_for_org(
        pool,
        &summary_registry(),
        org_id,
        Some(EMPTY_TRASH_SUMMARY_JOB_KIND),
        3600,
        10,
    )
    .await
    .unwrap();
}

/// A call whose purges committed but whose summary connection dropped: its
/// scheduled job records the count from the per-asset rows, exactly once, under
/// the original actor, whoever runs the sweeper; a second run of the job (or a
/// duplicate job for the same call) records nothing more, and a job for a call
/// with no purge rows writes nothing.
#[tokio::test]
async fn empty_trash_summary_job_recovers_an_orphaned_summary_once_with_the_original_actor() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let other = member(&pool, org_id, "member", OrgRole::Member).await;

    let started_ms = epoch_ms_now() - 120_000;
    let orphan_call = Uuid::now_v7();
    insert_orphan_purges(&pool, org_id, other, "req-orphan-1", orphan_call, 3).await;
    insert_summary_job(
        &pool,
        org_id,
        orphan_call,
        other,
        "req-orphan-1",
        started_ms,
    )
    .await;
    let own_orphan = Uuid::now_v7();
    insert_orphan_purges(&pool, org_id, owner, "req-orphan-2", own_orphan, 2).await;
    insert_summary_job(&pool, org_id, own_orphan, owner, "req-orphan-2", started_ms).await;
    let empty_call = Uuid::now_v7();
    insert_summary_job(&pool, org_id, empty_call, owner, "req-orphan-3", started_ms).await;

    run_summary_jobs(&pool, org_id).await;
    assert_eq!(
        summaries_for_call(&pool, org_id, orphan_call).await,
        vec![(3, other, true)],
        "the other person's orphaned count is recorded under them, once"
    );
    assert_eq!(
        summaries_for_call(&pool, org_id, own_orphan).await,
        vec![(2, owner, true)]
    );
    assert!(
        summaries_for_call(&pool, org_id, empty_call)
            .await
            .is_empty(),
        "a call with no purge rows writes no summary"
    );

    insert_summary_job(
        &pool,
        org_id,
        orphan_call,
        other,
        "req-orphan-1",
        started_ms,
    )
    .await;
    run_summary_jobs(&pool, org_id).await;
    assert_eq!(
        summaries_for_call(&pool, org_id, orphan_call).await.len(),
        1,
        "the job running twice records the orphan once"
    );

    pool.close().await;
    db.finish().await;
}

/// Polls until a purge attempt holds a granted advisory lock in this database
/// (the stalled attempt's shared lock on the call), so the summary job spawned
/// next queues behind a lock that is certainly held.
async fn wait_for_granted_advisory(pool: &PgPool) -> bool {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let granted: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_locks \
             WHERE locktype = 'advisory' AND granted \
               AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
        )
        .fetch_one(pool)
        .await
        .unwrap_or(0);
        if granted > 0 {
            return true;
        }
        if std::time::Instant::now() > deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Polls until some backend waits on an advisory lock in this database (the
/// summary job queued behind a purge attempt's shared lock), a summary for the
/// call exists (the old snapshot behaviour), or ten seconds pass. Returns
/// whether a waiter was seen.
async fn wait_for_advisory_waiter(pool: &PgPool, org_id: Uuid, call_id: Uuid) -> bool {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_locks \
             WHERE locktype = 'advisory' AND NOT granted \
               AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
        )
        .fetch_one(pool)
        .await
        .unwrap_or(0);
        if waiting > 0 {
            return true;
        }
        if !summaries_for_call(pool, org_id, call_id).await.is_empty() {
            return false;
        }
        if std::time::Instant::now() > deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// The job runs while its walk is stalled in a purge attempt: the attempt holds
/// the call's shared advisory lock to its commit, so the job waits instead of
/// counting a snapshot. Once the held attempt commits, the job's summary lands
/// first (counting that purge too), and the walk's next attempt sees the
/// summary and stops with more left — exactly one summary for the call, and no
/// purge of this call lands after it.
#[tokio::test]
async fn the_summary_job_running_mid_walk_writes_exactly_once() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let ids = trashed_docs(&pool, org_id, owner, 5).await;

    let release = Arc::new(AtomicBool::new(false));
    let hooks = WorkspaceHooks::builder()
        .with_purge_hook(Arc::new(StallHook {
            calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            release: Arc::clone(&release),
        }))
        .build()
        .unwrap();
    let svc = service(pool.clone(), hooks);
    let task = tokio::spawn(async move { svc.empty_trash(&me, 500, None).await });
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let purged: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'workspace.asset_purged'",
        )
        .bind(org_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        if purged >= 1 || std::time::Instant::now() > deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let (call_id, committed) = committed_call(&pool, org_id).await;
    assert_eq!(
        committed, 1,
        "the first purge committed, the second is stalled"
    );
    assert!(
        wait_for_granted_advisory(&pool).await,
        "the stalled attempt holds the call's shared lock"
    );

    let job_pool = pool.clone();
    let job_task = tokio::spawn(async move { run_summary_jobs(&job_pool, org_id).await });
    let waited = wait_for_advisory_waiter(&pool, org_id, call_id).await;
    assert!(
        waited,
        "the job queues on the held attempt's shared lock instead of counting a snapshot"
    );
    assert!(
        summaries_for_call(&pool, org_id, call_id).await.is_empty(),
        "no summary lands while the purge attempt is held open"
    );

    release.store(true, Ordering::Relaxed);
    let walked = tokio::time::timeout(Duration::from_secs(15), task)
        .await
        .expect("the walk finishes once released")
        .unwrap()
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(15), job_task).await;

    // The job may have spent its first lock wait retrying; run it again so the
    // one summary is on the log before asserting.
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        run_summary_jobs(&pool, org_id).await;
        if summaries_for_call(&pool, org_id, call_id).await.len() == 1
            || std::time::Instant::now() > deadline
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let (_, committed) = committed_call(&pool, org_id).await;
    assert_eq!(
        committed, 2,
        "only the held attempt commits after the job queued"
    );
    assert_eq!(
        summaries_for_call(&pool, org_id, call_id).await,
        vec![(2, owner, true)],
        "the job's summary counts every purge committed under the shared lock, once"
    );
    assert_eq!(
        walked.purged_count, 2,
        "the response counts the same purges as the summary"
    );
    assert_eq!(walked.failed_count, 0);
    assert!(
        walked.has_more,
        "the walk stops at the next attempt once the summary is recorded"
    );
    for id in &ids[..2] {
        assert_eq!(asset_rows(&pool, org_id, *id).await, 0, "purged {id}");
    }
    for id in &ids[2..] {
        assert_eq!(
            asset_rows(&pool, org_id, *id).await,
            1,
            "nothing more is purged for this call after the summary: {id}"
        );
    }

    pool.close().await;
    db.finish().await;
}

/// Deploy window: a server too old to know `workspace.trash_summary` marks its
/// job failed as an unknown kind; once a server with the handler registers, the
/// recovery pass re-runs that row and the summary lands.
#[tokio::test]
async fn a_summary_job_failed_as_unknown_kind_is_recovered_once_the_handler_registers() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let _ids = trashed_docs(&pool, org_id, owner, 3).await;

    let hooks = WorkspaceHooks::builder()
        .with_purge_hook(Arc::new(StallHook {
            calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            release: Arc::new(AtomicBool::new(false)),
        }))
        .build()
        .unwrap();
    let svc = service(pool.clone(), hooks);
    let task = tokio::spawn(async move { svc.empty_trash(&me, 500, None).await });
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let purged: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'workspace.asset_purged'",
        )
        .bind(org_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        if purged >= 1 || std::time::Instant::now() > deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    task.abort();
    let _ = task.await;

    let empty_registry = JobRegistry::new();
    run_due_jobs_for_org(
        &pool,
        &empty_registry,
        org_id,
        Some(EMPTY_TRASH_SUMMARY_JOB_KIND),
        3600,
        10,
    )
    .await
    .unwrap();
    let status: String =
        sqlx::query_scalar("SELECT status FROM scheduled_jobs WHERE org_id = $1 AND kind = $2")
            .bind(org_id)
            .bind(EMPTY_TRASH_SUMMARY_JOB_KIND)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(status, "failed", "the old server fails the unknown kind");

    sqlx::query(
        "UPDATE scheduled_jobs          SET created_at = now() - interval '2 hours',              updated_at = now() - interval '1000 seconds'          WHERE org_id = $1 AND kind = $2",
    )
    .bind(org_id)
    .bind(EMPTY_TRASH_SUMMARY_JOB_KIND)
    .execute(&pool)
    .await
    .unwrap();
    let (_shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    recover_failed_jobs(&pool, &summary_registry(), &shutdown_rx)
        .await
        .unwrap();

    let (call_id, committed) = committed_call(&pool, org_id).await;
    assert_eq!(committed, 1);
    assert_eq!(
        summaries_for_call(&pool, org_id, call_id).await,
        vec![(1, owner, true)],
        "the recovery pass records the summary once the handler exists"
    );

    pool.close().await;
    db.finish().await;
}

/// Terminates every backend of this database except its own, in a tight loop, until
/// `stop` is set. With `only_commit`, only backends executing COMMIT are terminated.
/// With `first_purge`, it waits for a committed purge and reports it before the first cut.
fn spawn_terminator(
    pool: PgPool,
    stop: Arc<AtomicBool>,
    only_commit: bool,
    first_purge: Option<tokio::sync::oneshot::Sender<()>>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        if let Some(first_purge) = first_purge {
            loop {
                let purged: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM audit_logs \
                     WHERE action = 'workspace.asset_purged' \
                       AND metadata->>'reason' = 'empty_trash' \
                       AND metadata->>'emptyTrashCallId' IS NOT NULL",
                )
                .fetch_one(&pool)
                .await
                .unwrap_or(0);
                if purged > 0 || stop.load(Ordering::Relaxed) {
                    break;
                }
                real_sleep(Duration::from_millis(2)).await;
            }
            let _ = first_purge.send(());
        }
        let sql = if only_commit {
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity \
             WHERE datname = current_database() AND pid <> pg_backend_pid() \
               AND query ILIKE 'COMMIT%'"
        } else {
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity \
             WHERE datname = current_database() AND pid <> pg_backend_pid()"
        };
        while !stop.load(Ordering::Relaxed) {
            let _ = sqlx::query(sql).execute(&pool).await;
        }
    })
}

/// The `emptyTrashCallId` and committed purge count of the one call in `org_id` whose
/// per-asset rows are already in the audit log.
async fn committed_call(pool: &PgPool, org_id: Uuid) -> (Uuid, i64) {
    let row: (String, i64) = sqlx::query_as(
        "SELECT metadata->>'emptyTrashCallId', count(*) \
         FROM audit_logs \
         WHERE org_id = $1 AND action = 'workspace.asset_purged' \
           AND metadata->>'reason' = 'empty_trash' \
           AND metadata->>'emptyTrashCallId' IS NOT NULL \
         GROUP BY 1 ORDER BY 2 DESC LIMIT 1",
    )
    .bind(org_id)
    .fetch_one(pool)
    .await
    .unwrap();
    (Uuid::parse_str(&row.0).unwrap(), row.1)
}

/// A really cut connection between the purges and the audit: every backend is
/// terminated once the first purge has committed, until the walk ends. Whatever lands,
/// the committed purges end with exactly one summary carrying their count, and the
/// summaries together account for every trashed asset.
#[tokio::test]
async fn a_cut_between_the_purges_and_the_audit_still_records_the_count() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let ids = trashed_docs(&pool, org_id, owner, 5).await;
    let svc = service(pool.clone(), plain_hooks());

    let stop = Arc::new(AtomicBool::new(false));
    let (armed, first_purge) = tokio::sync::oneshot::channel();
    let terminator = spawn_terminator(pool.clone(), Arc::clone(&stop), false, Some(armed));
    // The clock starts when the cutting does, so a busy machine cannot spend the budget before
    // there is a committed purge to cut after.
    let thaw = async {
        let _ = first_purge.await;
    };
    let walk = svc.empty_trash_within(&me, 500, None, Duration::from_millis(1_200));
    let cut = on_clock_frozen_until(thaw, walk).await;
    stop.store(true, Ordering::Relaxed);
    let _ = terminator.await;
    let _ = cut;

    let (call_id, committed) = committed_call(&pool, org_id).await;
    assert!(
        committed >= 1,
        "at least the first purge committed before the cut"
    );

    run_summary_jobs(&pool, org_id).await;
    let summaries = summaries_for_call(&pool, org_id, call_id).await;
    assert_eq!(
        summaries.len(),
        1,
        "exactly one summary for the cut call, landed or recovered by its job"
    );
    assert_eq!(
        summaries[0].0, committed,
        "its purgedCount is the committed purges"
    );
    assert_eq!(summaries[0].1, owner, "under the person who called");

    svc.empty_trash(&me, 500, None).await.unwrap();
    assert_eq!(
        summaries_for_call(&pool, org_id, call_id).await.len(),
        1,
        "no duplicate on a further call"
    );
    for id in &ids {
        assert_eq!(asset_rows(&pool, org_id, *id).await, 0, "purged {id}");
    }
    let total: i64 =
        sqlx::query_scalar("SELECT COALESCE(SUM((metadata->>'purgedCount')::bigint), 0)::bigint \
                            FROM audit_logs WHERE org_id = $1 AND action = 'workspace.trash_emptied'")
            .bind(org_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        total, 5,
        "the summaries together account for every asset, cut or not"
    );

    pool.close().await;
    db.finish().await;
}

/// A really cut connection during COMMIT itself, twenty times: backends executing
/// COMMIT are terminated, so a commit either lands with its reply lost or rolls back.
/// Either way the call ends with exactly one summary for its committed purges.
#[tokio::test]
async fn a_cut_during_the_commit_still_records_the_count_twenty_times() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let svc = service(pool.clone(), plain_hooks());
    for round in 0..20 {
        let org_id = org(&pool).await;
        let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
        let me = owner_caller(owner, org_id);
        let ids = trashed_docs(&pool, org_id, owner, 4).await;

        let stop = Arc::new(AtomicBool::new(false));
        let terminator = spawn_terminator(pool.clone(), Arc::clone(&stop), true, None);
        let _ = svc.empty_trash(&me, 500, None).await;
        stop.store(true, Ordering::Relaxed);
        let _ = terminator.await;

        // A commit cut on a purge is retried by the walk, so run the cut call's
        // summary job, then finish the job; every call that committed a purge —
        // the cut one included — then has exactly one summary with its count.
        run_summary_jobs(&pool, org_id).await;
        svc.empty_trash(&me, 500, None).await.unwrap();
        let groups: Vec<(String, i64)> = sqlx::query_as(
            "SELECT metadata->>'emptyTrashCallId', count(*) \
             FROM audit_logs \
             WHERE org_id = $1 AND action = 'workspace.asset_purged' \
               AND metadata->>'reason' = 'empty_trash' \
               AND metadata->>'emptyTrashCallId' IS NOT NULL \
             GROUP BY 1",
        )
        .bind(org_id)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert!(!groups.is_empty(), "round {round}: purges committed");
        for (call_text, committed) in &groups {
            let call_id = Uuid::parse_str(call_text).unwrap();
            let summaries = summaries_for_call(&pool, org_id, call_id).await;
            assert_eq!(
                summaries.len(),
                1,
                "round {round}: exactly one summary for call {call_id}"
            );
            assert_eq!(
                summaries[0].0, *committed,
                "round {round}: the summary carries the committed purges of {call_id}"
            );
            assert_eq!(summaries[0].1, owner, "round {round}");
        }
        for id in &ids {
            assert_eq!(
                asset_rows(&pool, org_id, *id).await,
                0,
                "round {round}: {id}"
            );
        }
    }

    pool.close().await;
    db.finish().await;
}

/// Sleeps a fixed span inside every purge transaction.
struct SlowAssetHook(Duration);

impl AssetPurgeHook<PgConnection> for SlowAssetHook {
    fn name(&self) -> &'static str {
        "slow-asset"
    }

    fn purge_asset<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _asset_id: Uuid,
        _kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            tokio::time::sleep(self.0).await;
            Ok(())
        })
    }
}

/// Stalls from its second purge on, so a walk can be dropped mid-flight.
struct StallHook {
    calls: Arc<std::sync::atomic::AtomicUsize>,
    release: Arc<AtomicBool>,
}

impl AssetPurgeHook<PgConnection> for StallHook {
    fn name(&self) -> &'static str {
        "stall"
    }

    fn purge_asset<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _asset_id: Uuid,
        _kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            let call = self.calls.fetch_add(1, Ordering::Relaxed);
            if call >= 1 {
                // Stall until released, at most 30 s, so an aborted walk ends.
                for _ in 0..3000 {
                    if self.release.load(Ordering::Relaxed) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
            Ok(())
        })
    }
}

/// Fault 1: dropping the request future mid-walk must leak no session advisory lock
/// onto a pooled connection, and the call must have left a scheduled summary job.
#[tokio::test]
async fn a_dropped_walk_leaks_no_session_lock_and_schedules_its_summary() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let _ids = trashed_docs(&pool, org_id, owner, 5).await;

    let hooks = WorkspaceHooks::builder()
        .with_purge_hook(Arc::new(StallHook {
            calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            release: Arc::new(AtomicBool::new(false)),
        }))
        .build()
        .unwrap();
    let svc = service(pool.clone(), hooks);
    let task = tokio::spawn(async move { svc.empty_trash(&me, 500, None).await });
    // Wait until the first purge has committed, then drop the future like a closed tab.
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let purged: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'workspace.asset_purged'",
        )
        .bind(org_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        if purged >= 1 || std::time::Instant::now() > deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    task.abort();
    let _ = task.await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    let leaked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_locks \
         WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid() \
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        leaked, 0,
        "no session advisory lock survives on a pooled connection after the drop"
    );
    let jobs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = 'workspace.trash_summary'",
    )
    .bind(org_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(jobs, 1, "the dropped call left its summary job scheduled");

    run_summary_jobs(&pool, org_id).await;
    let (call_id, committed) = committed_call(&pool, org_id).await;
    assert_eq!(
        committed, 1,
        "only the first purge committed before the drop"
    );
    assert_eq!(
        summaries_for_call(&pool, org_id, call_id).await,
        vec![(1, owner, true)],
        "the job records the dropped call's committed purge, once"
    );
    run_summary_jobs(&pool, org_id).await;
    assert_eq!(
        summaries_for_call(&pool, org_id, call_id).await.len(),
        1,
        "running the job again writes no second summary"
    );

    pool.close().await;
    db.finish().await;
}

/// Fault 2: ten Empty Trash calls at once on a pool of ten must not hold pooled
/// connections idle for their whole walk: while they run, no idle pooled connection
/// may hold a session lock, and another request still answers promptly.
#[tokio::test]
async fn ten_empty_trash_calls_do_not_starve_other_requests() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let mut callers = Vec::new();
    for _ in 0..10 {
        let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
        trashed_docs(&pool, org_id, owner, 10).await;
        callers.push(owner_caller(owner, org_id));
    }
    let me = callers[0].clone();

    let mut tasks = Vec::new();
    for caller in &callers {
        let hooks = WorkspaceHooks::builder()
            .with_purge_hook(Arc::new(SlowAssetHook(Duration::from_millis(200))))
            .build()
            .unwrap();
        let svc = service(pool.clone(), hooks);
        let caller = owner_caller(caller.user_id, org_id);
        tasks.push(tokio::spawn(async move {
            svc.empty_trash(&caller, 500, None).await
        }));
    }
    tokio::time::sleep(Duration::from_millis(700)).await;

    let idle_locked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_locks l          JOIN pg_stat_activity a ON a.pid = l.pid          WHERE l.locktype = 'advisory' AND l.granted AND a.state = 'idle'            AND a.datname = current_database()",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        idle_locked, 0,
        "no idle pooled connection holds a session lock while walks run"
    );

    let list_svc = service(pool.clone(), plain_hooks());
    let started = std::time::Instant::now();
    let listed = list_svc
        .list_assets(
            &me,
            &achilles_workspace::lists::query::AssetListQuery {
                view: achilles_workspace::lists::query::View::MyDrive,
                space_id: None,
                q: None,
                kinds: Vec::new(),
                owner_id: None,
                sort: achilles_workspace::lists::query::AssetSort {
                    key: achilles_workspace::lists::query::AssetSortKey::UpdatedAt,
                    descending: true,
                },
                limit: 10,
            },
            None,
        )
        .await;
    let elapsed = started.elapsed();
    assert!(
        listed.is_ok(),
        "another request answers while ten walks run: {listed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(2),
        "another request is not starved by the walks: {elapsed:?}"
    );
    for task in tasks {
        let joined = tokio::time::timeout(Duration::from_secs(30), task).await;
        assert!(joined.is_ok(), "every walk finishes");
    }

    pool.close().await;
    db.finish().await;
}

/// Fault 3: recovering at the head of every call scans the org's audit log through no
/// index, and that scan runs before the budget can stop anything.
#[tokio::test]
async fn empty_trash_head_is_not_an_audit_log_scan() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    sqlx::query(
        "INSERT INTO audit_logs \
         (id, org_id, actor_type, actor_id, request_id, action, object_type, object_id, \
          outcome, metadata, created_at, updated_at) \
         SELECT gen_random_uuid(), $1, 'user', \
                CASE WHEN g % 100 = 0 THEN $2::uuid \
                     ELSE md5('actor' || (g % 100))::uuid END, \
                'req-seed', \
                (ARRAY['workspace.asset_created', 'chat.message_sent', \
                       'workspace.asset_purged'])[1 + (g % 3)], \
                'asset', gen_random_uuid(), 'succeeded', \
                '{\"reason\":\"manual\"}'::jsonb, \
                now() - (g || ' minutes')::interval, now() - (g || ' minutes')::interval \
         FROM generate_series(1, 500000) AS g",
    )
    .bind(org_id)
    .bind(owner)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("ANALYZE audit_logs")
        .execute(&pool)
        .await
        .unwrap();

    // The job's purge-count query over the same 500k-row log, generic plan.
    let mut conn = pool.acquire().await.unwrap();
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "PREPARE summary_count_probe(uuid, text, uuid, float8, text)          AS {TRASH_SUMMARY_PURGE_COUNT_SQL}"
    )))
    .execute(&mut *conn)
    .await
    .unwrap();
    sqlx::query("SET plan_cache_mode = force_generic_plan")
        .execute(&mut *conn)
        .await
        .unwrap();
    let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "EXPLAIN (ANALYZE, BUFFERS) EXECUTE summary_count_probe('{org_id}', 'user',          '{owner}', 0, '00000000-0000-0000-0000-000000000000')"
    )))
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let plan = rows.join("\n");
    assert!(
        plan.contains("idx_audit_logs_org_id_actor_type_actor_id_created_at"),
        "the job count query is not served by the actor index over 500k rows:\n{plan}"
    );
    // The summary-exists recheck reads through the same actor index under a
    // generic plan, not a scan of the org's log.
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "PREPARE summary_exists_probe(uuid, text, uuid, text, text, float8) \
         AS {TRASH_SUMMARY_EXISTS_SQL}"
    )))
    .execute(&mut *conn)
    .await
    .unwrap();
    let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "EXPLAIN (ANALYZE, BUFFERS) EXECUTE summary_exists_probe('{org_id}', 'user', \
         '{owner}', 'workspace.trash_emptied', \
         '00000000-0000-0000-0000-000000000000', 0)"
    )))
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let plan = rows.join("\n");
    assert!(
        plan.contains("idx_audit_logs_org_id_actor_type_actor_id_created_at"),
        "the summary-exists recheck is not served by the actor index over 500k rows:\n{plan}"
    );
    assert!(
        !plan.contains("Seq Scan on audit_logs"),
        "the summary-exists recheck scans the audit log:\n{plan}"
    );
    drop(conn);

    let svc = service(pool.clone(), plain_hooks());
    let started = std::time::Instant::now();
    let _ = svc
        .empty_trash_within(&me, 500, None, Duration::from_millis(1))
        .await;
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(250),
        "the head of a zero-budget call does no audit scan: {elapsed:?}"
    );

    pool.close().await;
    db.finish().await;
}

/// A purge whose COMMIT lands but whose reply is lost: the seam commits for real,
/// then returns an IO error, so the walk's retry re-reads the asset as `Gone` and
/// the walk's own counter misses that purge. The summary must still carry the
/// committed count, and the response must report the same number.
#[tokio::test]
async fn a_lost_purge_commit_reply_still_counts_in_the_summary_and_the_response() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let ids = trashed_docs(&pool, org_id, owner, 4).await;

    let lost = Arc::new(AtomicBool::new(false));
    let seam: achilles_workspace::CommitSeam = Arc::new({
        let lost = Arc::clone(&lost);
        move |tx| {
            let lost = Arc::clone(&lost);
            Box::pin(async move {
                let landed = tx.commit().await;
                if lost.swap(true, Ordering::Relaxed) {
                    landed
                } else {
                    // The commit landed; only its reply is lost.
                    Err(sqlx::Error::Io(std::io::Error::new(
                        std::io::ErrorKind::BrokenPipe,
                        "commit reply lost",
                    )))
                }
            })
        }
    });
    let svc = service(pool.clone(), plain_hooks()).with_commit_seam_for_test(seam);
    let emptied = svc.empty_trash(&me, 500, None).await.unwrap();
    assert_eq!(
        emptied.purged_count,
        ids.len(),
        "the response counts the purge whose commit reply was lost"
    );
    for id in &ids {
        assert_eq!(asset_rows(&pool, org_id, *id).await, 0, "purged {id}");
    }
    let (call_id, committed) = committed_call(&pool, org_id).await;
    assert_eq!(committed, ids.len() as i64);
    assert_eq!(
        summaries_for_call(&pool, org_id, call_id).await,
        vec![(ids.len() as i64, owner, false)],
        "the walk's summary carries the committed purges, the lost reply included"
    );
    run_summary_jobs(&pool, org_id).await;
    assert_eq!(
        summaries_for_call(&pool, org_id, call_id).await.len(),
        1,
        "the summary job adds no second summary"
    );

    pool.close().await;
    db.finish().await;
}

/// A summary job whose payload carries a start time ten minutes ahead of (or
/// behind) the database clock, as a skewed server clock writes: the job must
/// still find the call's purge rows, because the call id filter is exact and the
/// time range only bounds the index scan.
#[tokio::test]
async fn a_summary_job_with_a_skewed_start_time_still_records_the_count() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;

    let now_ms = epoch_ms_now();
    // Jobs first, purges after, as a walk schedules before it purges.
    let ahead_call = Uuid::now_v7();
    insert_summary_job(
        &pool,
        org_id,
        ahead_call,
        owner,
        "req-skew-ahead",
        now_ms + 600_000,
    )
    .await;
    insert_orphan_purges(&pool, org_id, owner, "req-skew-ahead", ahead_call, 2).await;
    let behind_call = Uuid::now_v7();
    insert_summary_job(
        &pool,
        org_id,
        behind_call,
        owner,
        "req-skew-behind",
        now_ms - 600_000,
    )
    .await;
    insert_orphan_purges(&pool, org_id, owner, "req-skew-behind", behind_call, 3).await;

    run_summary_jobs(&pool, org_id).await;
    assert_eq!(
        summaries_for_call(&pool, org_id, ahead_call).await,
        vec![(2, owner, true)],
        "a start time ten minutes ahead still finds the call's purges"
    );
    assert_eq!(
        summaries_for_call(&pool, org_id, behind_call).await,
        vec![(3, owner, true)],
        "a start time ten minutes behind still finds the call's purges"
    );

    pool.close().await;
    db.finish().await;
}

/// The walk schedules its summary job with database-clock times: the payload's
/// `startedAtMs` and the job's `run_at` (three minutes out) both bracket the
/// database time around the call.
#[tokio::test]
async fn a_walk_schedules_its_summary_job_on_the_database_clock() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    trashed_docs(&pool, org_id, owner, 2).await;
    let svc = service(pool.clone(), plain_hooks());

    let before_ms: i64 =
        sqlx::query_scalar("SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint")
            .fetch_one(&pool)
            .await
            .unwrap();
    let emptied = svc.empty_trash(&me, 500, None).await.unwrap();
    assert_eq!(emptied.purged_count, 2);
    let after_ms: i64 =
        sqlx::query_scalar("SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint")
            .fetch_one(&pool)
            .await
            .unwrap();

    let row: (i64, i64) = sqlx::query_as(
        "SELECT (payload->>'startedAtMs')::bigint, \
                (EXTRACT(EPOCH FROM run_at) * 1000)::bigint \
         FROM scheduled_jobs WHERE org_id = $1 AND kind = $2",
    )
    .bind(org_id)
    .bind(EMPTY_TRASH_SUMMARY_JOB_KIND)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        row.0 >= before_ms - 1_000 && row.0 <= after_ms + 1_000,
        "startedAtMs {0} brackets the call on the database clock [{before_ms}, {after_ms}]",
        row.0
    );
    assert!(
        row.1 >= before_ms + 180_000 - 1_000 && row.1 <= after_ms + 180_000 + 1_000,
        "run_at {0} is the database start plus the three-minute delay",
        row.1
    );

    pool.close().await;
    db.finish().await;
}

/// A page read that returns after the deadline (the assets table is locked
/// under the walk for longer than its budget): the walk must stop before
/// scheduling the summary job and before the first purge, reporting more left
/// with nothing purged and no job scheduled.
#[tokio::test]
async fn a_page_read_returning_after_the_deadline_schedules_nothing_and_purges_nothing() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let ids = trashed_docs(&pool, org_id, owner, 3).await;
    let svc = service(pool.clone(), plain_hooks());

    let mut locker = pool.acquire().await.unwrap();
    sqlx::query("BEGIN").execute(&mut *locker).await.unwrap();
    sqlx::query("LOCK TABLE workspace_assets IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *locker)
        .await
        .unwrap();
    let task = tokio::spawn(async move {
        svc.empty_trash_within(&me, 500, None, Duration::from_millis(300))
            .await
    });
    tokio::time::sleep(Duration::from_millis(700)).await;
    sqlx::query("COMMIT").execute(&mut *locker).await.unwrap();
    drop(locker);
    let emptied = tokio::time::timeout(Duration::from_secs(15), task)
        .await
        .expect("the walk finishes once the table unlocks")
        .unwrap()
        .unwrap();
    assert_eq!(
        emptied.purged_count, 0,
        "no purge starts after a page read that crossed the deadline"
    );
    assert!(emptied.has_more, "the unreached rows are reported");
    let jobs: i64 =
        sqlx::query_scalar("SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = $2")
            .bind(org_id)
            .bind(EMPTY_TRASH_SUMMARY_JOB_KIND)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        jobs, 0,
        "no summary job is scheduled once the deadline has passed"
    );
    for id in &ids {
        assert_eq!(asset_rows(&pool, org_id, *id).await, 1);
    }

    pool.close().await;
    db.finish().await;
}

/// A holds read that returns after the deadline: no purge starts, the outcome
/// reports more left, and resuming from the top (no cursor was minted past an
/// unexamined row) still purges everything exactly once.
#[tokio::test]
async fn a_holds_read_returning_after_the_deadline_purges_nothing_and_resumes() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let ids = trashed_docs(&pool, org_id, owner, 3).await;

    struct SlowFirstGuard;
    impl LegalHoldGuard<PgConnection> for SlowFirstGuard {
        fn held<'a>(
            &'a self,
            _conn: &'a mut PgConnection,
            _org_id: Uuid,
            _object_type: &'a str,
            _ids: &'a [Uuid],
        ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
            Box::pin(async move {
                tokio::time::sleep(Duration::from_millis(600)).await;
                Ok(Vec::new())
            })
        }
    }
    let hooks = WorkspaceHooks::builder()
        .with_legal_hold_guard(Arc::new(SlowFirstGuard))
        .build()
        .unwrap();
    let svc = service(pool.clone(), hooks);
    let emptied = svc
        .empty_trash_within(&me, 500, None, Duration::from_millis(300))
        .await
        .unwrap();
    assert_eq!(
        emptied.purged_count, 0,
        "no purge starts after a holds read that crossed the deadline"
    );
    assert!(emptied.has_more);
    assert_eq!(
        emptied.next_cursor, None,
        "no row was examined, so resuming starts again from the top"
    );

    let plain = service(pool.clone(), plain_hooks());
    let rest = plain.empty_trash(&me, 500, None).await.unwrap();
    assert_eq!(rest.purged_count, ids.len(), "resuming loses no row");
    assert!(!rest.has_more);
    for id in &ids {
        assert_eq!(asset_rows(&pool, org_id, *id).await, 0, "purged {id}");
    }

    pool.close().await;
    db.finish().await;
}

/// Stalls the second purge until `release_first`, and every later purge until
/// `release_rest`: a purge attempt held open on its own connection while the
/// summary job runs on another.
struct GateHook {
    calls: Arc<std::sync::atomic::AtomicUsize>,
    release_first: Arc<AtomicBool>,
    release_rest: Arc<AtomicBool>,
}

impl AssetPurgeHook<PgConnection> for GateHook {
    fn name(&self) -> &'static str {
        "gate"
    }

    fn purge_asset<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _asset_id: Uuid,
        _kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            let call = self.calls.fetch_add(1, Ordering::Relaxed);
            let flag = match call {
                1 => Some(&self.release_first),
                _ if call >= 2 => Some(&self.release_rest),
                _ => None,
            };
            if let Some(flag) = flag {
                for _ in 0..3000 {
                    if flag.load(Ordering::Relaxed) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
            Ok(())
        })
    }
}

/// A purge attempt held open (its transaction live on one connection) while
/// the job runs on another: the job must not count a snapshot taken before
/// that attempt commits. When the attempt commits, the summary — exactly one
/// — carries its purge too.
#[tokio::test]
async fn a_purge_attempt_held_open_while_the_job_runs_is_counted_when_it_commits() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let _ids = trashed_docs(&pool, org_id, owner, 5).await;

    let release_first = Arc::new(AtomicBool::new(false));
    let hooks = WorkspaceHooks::builder()
        .with_purge_hook(Arc::new(GateHook {
            calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            release_first: Arc::clone(&release_first),
            release_rest: Arc::new(AtomicBool::new(false)),
        }))
        .build()
        .unwrap();
    let svc = service(pool.clone(), hooks);
    let task = tokio::spawn(async move { svc.empty_trash(&me, 500, None).await });
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let purged: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'workspace.asset_purged'",
        )
        .bind(org_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        if purged >= 1 || std::time::Instant::now() > deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let (call_id, committed) = committed_call(&pool, org_id).await;
    assert_eq!(
        committed, 1,
        "one purge committed, the next attempt is held open"
    );
    assert!(
        wait_for_granted_advisory(&pool).await,
        "the held attempt holds the call's shared lock"
    );

    let job_pool = pool.clone();
    let job_task = tokio::spawn(async move { run_summary_jobs(&job_pool, org_id).await });
    let waited = wait_for_advisory_waiter(&pool, org_id, call_id).await;
    assert!(
        waited,
        "the job queues behind the held attempt instead of counting before its lock"
    );
    assert!(
        summaries_for_call(&pool, org_id, call_id).await.is_empty(),
        "no summary is counted while the attempt is held open"
    );

    release_first.store(true, Ordering::Relaxed);
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let (_, committed) = committed_call(&pool, org_id).await;
        if committed >= 2 || std::time::Instant::now() > deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    task.abort();
    let _ = task.await;
    let _ = tokio::time::timeout(Duration::from_secs(20), job_task).await;
    run_summary_jobs(&pool, org_id).await;

    let (_, committed) = committed_call(&pool, org_id).await;
    assert_eq!(
        committed, 2,
        "the held attempt committed before the walk was dropped"
    );
    assert_eq!(
        summaries_for_call(&pool, org_id, call_id).await,
        vec![(2, owner, true)],
        "exactly one summary, counting the purge that committed after the job started"
    );

    pool.close().await;
    db.finish().await;
}

/// A purge whose COMMIT landed but whose reply was lost after the walk's
/// deadline passed: no retry starts, so the walk first counts the asset as
/// failed — but its purge row stands in the log under this call, so the
/// summary transaction takes it out of the failed count. One asset, counted
/// once: purged 1, failed 0, in the response and in the audit row alike.
#[tokio::test]
async fn a_purge_commit_reply_lost_at_the_deadline_counts_once_in_the_response_and_the_summary() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    let ids = trashed_docs(&pool, org_id, owner, 1).await;

    let lost = Arc::new(AtomicBool::new(false));
    let seam: achilles_workspace::CommitSeam = Arc::new({
        let lost = Arc::clone(&lost);
        move |tx| {
            let lost = Arc::clone(&lost);
            Box::pin(async move {
                let landed = tx.commit().await;
                if lost.swap(true, Ordering::Relaxed) {
                    landed
                } else {
                    Err(sqlx::Error::Io(std::io::Error::new(
                        std::io::ErrorKind::BrokenPipe,
                        "commit reply lost",
                    )))
                }
            })
        }
    });
    let hooks = WorkspaceHooks::builder()
        .with_purge_hook(Arc::new(PurgeTakes(Duration::from_millis(700))))
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .build()
        .unwrap();
    let svc = service(pool.clone(), hooks).with_commit_seam_for_test(seam);
    let budget = Duration::from_millis(300);
    let emptied = on_frozen_clock(svc.empty_trash_within(&me, 500, None, budget))
        .await
        .unwrap();
    assert_eq!(
        emptied.purged_count, 1,
        "the landed commit counts as purged"
    );
    assert_eq!(
        emptied.failed_count, 0,
        "the same asset is not also counted as failed"
    );
    assert_eq!(
        asset_rows(&pool, org_id, ids[0]).await,
        0,
        "the asset is gone"
    );

    let (call_id, committed) = committed_call(&pool, org_id).await;
    assert_eq!(committed, 1);
    assert_eq!(
        summaries_for_call(&pool, org_id, call_id).await,
        vec![(1, owner, false)],
        "the walk's summary carries the committed purge"
    );
    let failed_count: i64 = sqlx::query_scalar(
        "SELECT (metadata->>'failedCount')::bigint FROM audit_logs \
         WHERE org_id = $1 AND action = 'workspace.trash_emptied' \
           AND metadata->>'emptyTrashCallId' = $2",
    )
    .bind(org_id)
    .bind(call_id.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(failed_count, 0, "the audit row counts the asset once");

    pool.close().await;
    db.finish().await;
}
