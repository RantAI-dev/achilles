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

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{AssetPurgeHook, BoxFuture, LegalHoldGuard, StorageHookError};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermError, PermissionService, PgPermissionService, PgTupleWriter,
    Relation, Subject,
};
use achilles_workspace::WorkspaceHooks;
use achilles_workspace::WorkspaceService;
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::storage::PgUploadReservationReleaser;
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

/// Sleeps mid-purge, so a small walk budget lapses between assets.
struct SlowHook;

impl AssetPurgeHook<PgConnection> for SlowHook {
    fn name(&self) -> &'static str {
        "slow"
    }

    fn purge_asset<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _asset_id: Uuid,
        _kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok(())
        })
    }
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
        .with_purge_hook(Arc::new(SlowHook))
        .build()
        .unwrap();
    let guarded = service(pool.clone(), hooks);
    let first = guarded
        .empty_trash_within(&me, 500, None, Duration::from_millis(300))
        .await
        .unwrap();
    assert!(
        (1..10).contains(&first.purged_count),
        "the budget stops the walk partway: purged {}",
        first.purged_count
    );
    assert!(first.has_more);
    let cursor = first.next_cursor.clone().expect("walk stopped mid-Trash");

    let rest = guarded.empty_trash(&me, 500, Some(&cursor)).await.unwrap();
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

/// Holds every asset but one, slowly: each `held` call sleeps 200 ms and counts itself.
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
            tokio::time::sleep(Duration::from_millis(200)).await;
            *self.calls.lock().unwrap() += 1;
            Ok(ids
                .iter()
                .copied()
                .filter(|id| *id != self.purgeable)
                .collect())
        })
    }
}

/// The `hasMore` probe is part of the call too: after a walk that ends at its attempt
/// limit just inside a 700 ms budget, the probe stops at the deadline instead of paging
/// through every remaining held row, and reports more left.
#[tokio::test]
async fn empty_trash_probe_stops_at_the_deadline() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let me = owner_caller(owner, org_id);
    // 250 held, one purgeable, 250 held, newest first: the walk spends three held calls
    // (about 600 ms) reaching the purgeable row, then its attempt limit ends the walk.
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
    let started = std::time::Instant::now();
    let emptied = svc
        .empty_trash_within(&me, 1, None, Duration::from_millis(700))
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(emptied.purged_count, 1, "the one purgeable row went");
    assert!(
        emptied.has_more,
        "a probe stopped by the deadline reports the rows it did not reach"
    );
    assert_eq!(asset_rows(&pool, org_id, purgeable).await, 0);
    let held_calls = *calls.lock().unwrap();
    assert!(
        held_calls <= 4,
        "three walk calls and at most one probe page: {held_calls}"
    );
    assert!(
        elapsed < Duration::from_millis(700 + 200 + 250),
        "the probe overruns the budget by at most one page unit: {elapsed:?}"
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
            .with_purge_hook(Arc::new(SlowHook))
            .build()
            .unwrap();
        let svc = service(pool.clone(), hooks);
        let started = std::time::Instant::now();
        let emptied = svc
            .empty_trash_within(&me, 500, None, Duration::from_millis(220))
            .await
            .unwrap();
        let elapsed = started.elapsed();
        assert!(
            (1..10).contains(&emptied.purged_count),
            "walk {walk}: the 220 ms budget stops a 50 ms-per-asset walk partway: {}",
            emptied.purged_count
        );
        assert!(emptied.has_more, "walk {walk}");
        assert!(
            elapsed < Duration::from_millis(220 + 50 + 1_000),
            "walk {walk}: budget plus one in-flight unit, plus page and audit room: {elapsed:?}"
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
