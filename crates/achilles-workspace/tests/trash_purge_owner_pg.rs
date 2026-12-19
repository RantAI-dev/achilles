#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Empty Trash page reads through the owner index under a generic plan, and a
//! manager's merged owner/Space page walk. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::assets::purge::{EMPTY_TRASH_PAGE_SPACES_SQL, EMPTY_TRASH_PAGE_SQL};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility};
use achilles_workspace::storage::PgUploadReservationReleaser;
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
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
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Owner Index Org')")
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
         VALUES ($1, 'Owner Index Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let email = format!("{}@owner-index.test", user.simple());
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

#[tokio::test]
async fn empty_trash_page_reads_only_the_callers_rows_under_a_generic_plan() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;

    // One hundred other people hold 200,000 newer trashed rows between them; the
    // caller's ten trashed rows are older than all of them. A page query that walks
    // the org's Trash newest-first filters every one of those rows out per page.
    let mut others = Vec::new();
    for _ in 0..100 {
        others.push(member(&pool, org_id, "member", OrgRole::Member).await);
    }
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
         SELECT gen_random_uuid(), $1, 'doc', 'OtherTrash', $2[(g % 100) + 1], \
                now() - ((g / 10) || ' minutes')::interval, \
                now() - ((g / 10) || ' minutes')::interval + interval '30 days' \
         FROM generate_series(1, 200000) AS g",
    )
    .bind(org_id)
    .bind(&others)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
         SELECT gen_random_uuid(), $1, 'doc', 'Mine', $2, \
                now() - interval '40000 minutes' - (g || ' minutes')::interval, \
                now() - interval '40000 minutes' - (g || ' minutes')::interval + interval '30 days' \
         FROM generate_series(1, 10) AS g",
    )
    .bind(org_id)
    .bind(owner)
    .execute(&pool)
    .await
    .unwrap();
    // Five trashed rows in a Space the caller manages, owned by someone else, newest.
    let space_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_spaces (id, org_id, name, visibility, default_access, icon, created_by) \
         VALUES ($1, $2, 'Managed', 'company', 'view', 'book', $3)",
    )
    .bind(space_id)
    .bind(org_id)
    .bind(owner)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, space_id, trashed_at, purge_at) \
         SELECT gen_random_uuid(), $1, 'doc', 'SpaceTrash', $2, $3, now(), now() + interval '30 days' \
         FROM generate_series(1, 5)",
    )
    .bind(org_id)
    .bind(others[0])
    .bind(space_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("ANALYZE workspace_assets")
        .execute(&pool)
        .await
        .unwrap();

    let mut conn = pool.acquire().await.unwrap();
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "PREPARE trash_page_probe(uuid, uuid, text, uuid, bigint) \
         AS {EMPTY_TRASH_PAGE_SQL}"
    )))
    .execute(&mut *conn)
    .await
    .unwrap();
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "PREPARE trash_page_spaces_probe(uuid, uuid, uuid[], text, uuid, bigint) \
         AS {EMPTY_TRASH_PAGE_SPACES_SQL}"
    )))
    .execute(&mut *conn)
    .await
    .unwrap();
    sqlx::query("SET plan_cache_mode = force_generic_plan")
        .execute(&mut *conn)
        .await
        .unwrap();
    let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "EXPLAIN (ANALYZE, BUFFERS) EXECUTE trash_page_probe('{org_id}', '{owner}', \
         '+infinity', '00000000-0000-0000-0000-000000000000', 100)"
    )))
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let plan = rows.join("\n");
    assert!(
        plan.contains("idx_workspace_assets_org_owner_trashed_at"),
        "the generic plan does not read through the owner index:\n{plan}"
    );
    assert!(
        !plan.contains("Rows Removed by Filter"),
        "the generic plan walks other people's rows:\n{plan}"
    );
    let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "EXPLAIN (ANALYZE, BUFFERS) EXECUTE trash_page_spaces_probe('{org_id}', '{owner}', \
         ARRAY['{space_id}']::uuid[], '+infinity', \
         '00000000-0000-0000-0000-000000000000', 100)"
    )))
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let plan = rows.join("\n");
    assert!(
        plan.contains("idx_workspace_assets_org_owner_trashed_at"),
        "the generic union plan does not read its owner branch through the owner index:\n{plan}"
    );
    assert!(
        plan.contains("rows=15") || plan.contains("rows=15 loops"),
        "the generic union plan returns the caller's ten and the Space's five:\n{plan}"
    );
    drop(conn);

    pool.close().await;
    db.finish().await;
}

/// A manager's Empty Trash merges the owner branch and the managed-Space branch in
/// keyset order across pages: 150 of the caller's own (some in the Space), 150 of
/// another person's in the Space, interleaved by `trashed_at`, all purged exactly once
/// over several 100-row pages, while another person's own Trash stays.
#[tokio::test]
async fn empty_trash_merges_owned_and_managed_space_rows_across_pages() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let owner = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let other = member(&pool, org_id, "member", OrgRole::Member).await;
    let svc = service(pool.clone(), plain_hooks());
    let me = owner_caller(owner, org_id);
    let space = svc
        .create_space(
            &me,
            CreateSpace {
                name: "Managed".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::Edit),
                team_id: None,
                icon: None,
                manager_ids: vec![owner],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();

    // Group by age mod 3 keeps the three sets interleaved in walk order: age 0 mod 3 is
    // the caller's in the Space, 1 mod 3 the other's in the Space, 2 mod 3 the caller's
    // own with no Space. Five of the other's own trashed rows must survive.
    let total = 450;
    let ids: Vec<Uuid> = (0..total).map(|_| Uuid::now_v7()).collect();
    let owners: Vec<Uuid> = (0..total)
        .map(|g| if g % 3 == 1 { other } else { owner })
        .collect();
    let spaces: Vec<Option<Uuid>> = (0..total)
        .map(|g| if g % 3 == 2 { None } else { Some(space.id) })
        .collect();
    let ages: Vec<i32> = (0..total as i32).collect();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, space_id, trashed_at, purge_at) \
         SELECT u.id, $1, 'doc', 'Merged', u.owner, u.space, \
                now() - (u.age || ' minutes')::interval, \
                now() - (u.age || ' minutes')::interval + interval '30 days' \
         FROM unnest($2::uuid[], $3::uuid[], $4::uuid[], $5::int[]) AS u(id, owner, space, age)",
    )
    .bind(org_id)
    .bind(&ids)
    .bind(&owners)
    .bind(&spaces)
    .bind(&ages)
    .execute(&pool)
    .await
    .unwrap();
    let survivor = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
         VALUES ($1, $2, 'doc', 'Survivor', $3, now(), now() + interval '30 days')",
    )
    .bind(survivor)
    .bind(org_id)
    .bind(other)
    .execute(&pool)
    .await
    .unwrap();

    let emptied = svc.empty_trash(&me, 500, None).await.unwrap();
    assert_eq!(
        emptied.purged_count, total,
        "both branches purged across pages, each row once"
    );
    assert!(!emptied.has_more);
    for id in &ids {
        assert_eq!(asset_rows(&pool, org_id, *id).await, 0, "purged {id}");
    }
    assert_eq!(
        asset_rows(&pool, org_id, survivor).await,
        1,
        "another person's own Trash is not the manager's to empty"
    );

    pool.close().await;
    db.finish().await;
}
