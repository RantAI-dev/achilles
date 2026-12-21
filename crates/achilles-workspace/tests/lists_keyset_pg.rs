#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The asset list keyset predicates under a forced generic plan (as W4-47 checked the
//! purge pages), and paging equivalence on mixed data: paging by cursor through every
//! sort returns exactly the one-page order, ties included. Needs `--features pg-tests`
//! and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::WorkspaceHooks;
use achilles_workspace::WorkspaceService;
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::lists::query::{AssetListQuery, AssetSort, AssetSortKey, View, list_sql};
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility};
use achilles_workspace::storage::PgUploadReservationReleaser;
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
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Lists Org')")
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
         VALUES ($1, 'Lists Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let email = format!("{}@lists.test", user.simple());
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

/// Explains `sql` as a prepared statement under a forced generic plan, executed with a
/// second-page cursor, the plan the planner settles on after repeated executions.
async fn generic_plan(pool: &PgPool, name: &str, sql: &str, execute_args: &str) -> String {
    let mut conn = pool.acquire().await.unwrap();
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "PREPARE {name}(uuid, uuid, uuid, text, text[], uuid, uuid[], text[], uuid[], \
         text, text, uuid, bigint, uuid[]) AS {sql}"
    )))
    .execute(&mut *conn)
    .await
    .unwrap();
    sqlx::query("SET plan_cache_mode = force_generic_plan")
        .execute(&mut *conn)
        .await
        .unwrap();
    let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "EXPLAIN EXECUTE {name}({execute_args})"
    )))
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let _ = sqlx::query(sqlx::AssertSqlSafe(format!("DEALLOCATE {name}")))
        .execute(&mut *conn)
        .await;
    rows.join("\n")
}

fn execute_args(org_id: Uuid, caller: Uuid, cursor_k1: &str, cursor_k2: &str) -> String {
    format!(
        "'{org_id}', '{caller}', NULL, NULL, ARRAY[]::text[], NULL, \
         ARRAY[]::uuid[], ARRAY['user']::text[], ARRAY['{caller}']::uuid[], \
         '{cursor_k1}', {cursor_k2}, '{caller}', 101, ARRAY[]::uuid[]"
    )
}

/// Seeds one org with `others` people holding `other_rows` live My Drive assets each
/// round-robin, plus `caller_rows` of the caller's.
async fn seed_drive(pool: &PgPool, org_id: Uuid, caller: Uuid, others: &[Uuid]) {
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, updated_at) \
         SELECT gen_random_uuid(), $1, 'doc', 'Other '||g, $2[(g % 100) + 1], \
                now() - (g || ' minutes')::interval \
         FROM generate_series(1, 48000) AS g",
    )
    .bind(org_id)
    .bind(others)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, updated_at) \
         SELECT gen_random_uuid(), $1, 'doc', 'Mine '||g, $2, \
                now() - (g || ' minutes')::interval \
         FROM generate_series(1, 2000) AS g",
    )
    .bind(org_id)
    .bind(caller)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("ANALYZE workspace_assets")
        .execute(pool)
        .await
        .unwrap();
}

async fn hundred_others(pool: &PgPool, org_id: Uuid) -> Vec<Uuid> {
    let mut others = Vec::new();
    for _ in 0..100 {
        others.push(member(pool, org_id, "member", OrgRole::Member).await);
    }
    others
}

#[tokio::test]
async fn updated_at_keyset_stays_an_index_condition_under_a_generic_plan() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let caller = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let others = hundred_others(&pool, org_id).await;
    seed_drive(&pool, org_id, caller, &others).await;

    for (label, sort, cmp) in [
        (
            "descending",
            AssetSort {
                key: AssetSortKey::UpdatedAt,
                descending: true,
            },
            "<",
        ),
        (
            "ascending",
            AssetSort {
                key: AssetSortKey::UpdatedAt,
                descending: false,
            },
            ">",
        ),
    ] {
        let sql = list_sql(View::MyDrive, sort, true);
        let plan = generic_plan(
            &pool,
            "drive_updated_probe",
            &sql,
            &execute_args(org_id, caller, "2026-01-01T00:00:00.000000Z", "NULL"),
        )
        .await;
        let cond_lines: Vec<&str> = plan
            .lines()
            .filter(|line| line.contains("Index Cond:"))
            .collect();
        assert!(
            cond_lines
                .iter()
                .any(|line| line.contains(&format!("ROW(updated_at, id) {cmp}"))),
            "updatedAt {label}: the keyset bound is not an index condition under a \
             generic plan:\n{plan}"
        );
        // Scope to workspace_assets: once autoanalyze runs on the 101-row users table,
        // PostgreSQL legitimately seq-scans users while keeping the asset index scan.
        assert!(
            !plan.contains("Seq Scan on workspace_assets"),
            "updatedAt {label}: generic plan seq-scans workspace_assets:\n{plan}"
        );
    }

    pool.close().await;
    db.finish().await;
}

/// A first page compares no row with a cursor: a bound that admits every row still costs a
/// comparison per row where the view scans the table (Shared with me).
#[test]
fn a_first_page_carries_no_keyset() {
    for view in [View::MyDrive, View::SharedWithMe, View::Trash] {
        for key in [
            AssetSortKey::UpdatedAt,
            AssetSortKey::Title,
            AssetSortKey::Owner,
            AssetSortKey::Kind,
            AssetSortKey::Space,
            AssetSortKey::TrashedAt,
        ] {
            let sort = AssetSort {
                key,
                descending: true,
            };
            assert!(
                !list_sql(view, sort, false).contains("$12"),
                "{view:?} {key:?}"
            );
            assert!(
                list_sql(view, sort, true).contains("$12"),
                "{view:?} {key:?}"
            );
        }
    }
}

#[tokio::test]
async fn non_indexed_sorts_sort_under_a_generic_plan() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let caller = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let others = hundred_others(&pool, org_id).await;
    seed_drive(&pool, org_id, caller, &others).await;

    // Title, Owner, Kind and Space have no index carrying their order, so there is no
    // index for the keyset bound to leave: the generic plan filters and sorts, as a
    // custom plan does. Recorded here so a future index for any of them is checked.
    for (label, key, k1, k2) in [
        ("title", AssetSortKey::Title, "Mine 1000", "NULL"),
        ("owner", AssetSortKey::Owner, "Lists Member", "NULL"),
        ("kind", AssetSortKey::Kind, "doc", "'Mine 1000'"),
        ("space", AssetSortKey::Space, "", "NULL"),
    ] {
        let sql = list_sql(
            View::MyDrive,
            AssetSort {
                key,
                descending: true,
            },
            true,
        );
        let plan = generic_plan(
            &pool,
            "drive_sort_probe",
            &sql,
            &execute_args(org_id, caller, k1, k2),
        )
        .await;
        assert!(
            plan.contains("Sort"),
            "{label}: expected a sort (no index carries this order):\n{plan}"
        );
    }

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn trashed_at_keyset_stays_an_index_condition_under_a_generic_plan() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let caller = member(&pool, org_id, "owner", OrgRole::Owner).await;
    let others = hundred_others(&pool, org_id).await;
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
         SELECT gen_random_uuid(), $1, 'doc', 'OtherTrash', $2[(g % 100) + 1], \
                now() - (g || ' minutes')::interval, \
                now() - (g || ' minutes')::interval + interval '30 days' \
         FROM generate_series(1, 48000) AS g",
    )
    .bind(org_id)
    .bind(&others)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, trashed_at, purge_at) \
         SELECT gen_random_uuid(), $1, 'doc', 'MineTrash', $2, \
                now() - (g || ' minutes')::interval, \
                now() - (g || ' minutes')::interval + interval '30 days' \
         FROM generate_series(1, 2000) AS g",
    )
    .bind(org_id)
    .bind(caller)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("ANALYZE workspace_assets")
        .execute(&pool)
        .await
        .unwrap();

    let sql = list_sql(
        View::Trash,
        AssetSort {
            key: AssetSortKey::TrashedAt,
            descending: true,
        },
        true,
    );
    let plan = generic_plan(
        &pool,
        "trash_probe",
        &sql,
        &execute_args(org_id, caller, "2026-01-01T00:00:00.000000Z", "NULL"),
    )
    .await;
    let cond_lines: Vec<&str> = plan
        .lines()
        .filter(|line| line.contains("Index Cond:"))
        .collect();
    assert!(
        cond_lines
            .iter()
            .any(|line| line.contains("ROW(trashed_at, id) <")),
        "trashedAt: the keyset bound is not an index condition under a generic plan:\n{plan}"
    );
    // Scope to workspace_assets: once autoanalyze runs on the 101-row users table,
    // PostgreSQL legitimately seq-scans users while keeping the asset index scan.
    assert!(
        !plan.contains("Seq Scan on workspace_assets"),
        "trashedAt: generic plan seq-scans workspace_assets:\n{plan}"
    );

    pool.close().await;
    db.finish().await;
}

fn fixed_id(n: u128) -> Uuid {
    Uuid::from_u128(0x1000_0000_0000_0000_0000_0000_0000_0000 + n)
}

/// Pages through one list at `limit` and asserts the concatenation equals the one-page
/// (limit 100) order, with no row repeated or skipped.
async fn assert_paging_matches_one_page(
    svc: &WorkspaceService,
    caller: &WorkspaceCaller,
    view: View,
    space_id: Option<Uuid>,
    sort: AssetSort,
    limit: i64,
) -> Vec<Uuid> {
    let make = |limit: i64| AssetListQuery {
        view,
        space_id,
        q: None,
        kinds: Vec::new(),
        owner_id: None,
        sort,
        limit,
    };
    let one = svc.list_assets(caller, &make(100), None).await.unwrap();
    assert_eq!(
        one.next_cursor, None,
        "the mixed seed fits one page for {view:?} {sort:?}"
    );
    let expected: Vec<Uuid> = one.data.iter().map(|asset| asset.id).collect();

    let mut paged = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..50 {
        let page = svc
            .list_assets(caller, &make(limit), cursor.as_deref())
            .await
            .unwrap();
        paged.extend(page.data.iter().map(|asset| asset.id));
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    assert_eq!(
        paged, expected,
        "paging {view:?} {sort:?} at limit {limit} walks exactly the one-page order"
    );
    paged
}

/// Paging every sort over mixed data (tied timestamps and titles, equal owner names,
/// unseen Space) returns the one-page order exactly: the cursorless first page and the
/// tied-row cursors neither skip nor repeat a row.
#[tokio::test]
async fn paging_every_sort_on_mixed_data_matches_the_one_page_order() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let org_id = org(&pool).await;
    let caller_id = fixed_id(1);
    let other1 = fixed_id(2);
    let other2 = fixed_id(3);
    for (id, name, role_text, tuples) in [
        (caller_id, "Caller", "owner", OrgRole::Owner),
        (other1, "Same Name", "member", OrgRole::Member),
        (other2, "Same Name", "member", OrgRole::Member),
    ] {
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) VALUES ($1, $2, 'x', 'active')",
        )
        .bind(id)
        .bind(name)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(org_id)
            .bind(id)
            .bind(role_text)
            .execute(&pool)
            .await
            .unwrap();
        write_org_tuples(&pool, org_id, id, tuples).await;
    }
    let svc = service(pool.clone(), plain_hooks());
    let caller = owner_caller(caller_id, org_id);
    let alpha = svc
        .create_space(
            &caller,
            CreateSpace {
                name: "Alpha Space".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::Edit),
                team_id: None,
                icon: None,
                manager_ids: vec![caller_id],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();
    // The creator of a private Space manages it too, so this one is only unseen to
    // the extent the Space view and My Drive both filter it out below.
    let private = svc
        .create_space(
            &caller,
            CreateSpace {
                name: "Private Space".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: Some(DefaultAccess::View),
                team_id: None,
                icon: None,
                manager_ids: vec![other1],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();

    // Fixed ids make the id tiebreak order the creation order below.
    type SeedRow<'a> = (u128, Uuid, Option<Uuid>, &'a str, &'a str, &'a str, &'a str);
    // (id offset, owner, space, kind, title, updated_at, trashed_at)
    let drive: [SeedRow; 7] = [
        (
            101,
            caller_id,
            None,
            "doc",
            "banana",
            "2026-06-01T12:00:00Z",
            "",
        ),
        (
            102,
            caller_id,
            None,
            "file",
            "apple",
            "2026-06-01T12:00:00Z",
            "",
        ),
        (
            103,
            caller_id,
            None,
            "doc",
            "apple",
            "2026-06-01T12:00:00Z",
            "",
        ),
        (
            104,
            caller_id,
            None,
            "sheet",
            "cherry",
            "2026-06-01T11:00:00Z",
            "",
        ),
        (
            105,
            caller_id,
            None,
            "doc",
            "apple",
            "2026-06-01T13:00:00Z",
            "",
        ),
        (
            106,
            caller_id,
            None,
            "file",
            "banana",
            "2026-06-01T14:00:00Z",
            "",
        ),
        (
            107,
            caller_id,
            None,
            "slide",
            "date",
            "2026-06-01T10:00:00Z",
            "",
        ),
    ];
    let space_rows: [SeedRow; 6] = [
        (
            201,
            caller_id,
            Some(alpha.id),
            "doc",
            "shared",
            "2026-06-01T12:00:00Z",
            "",
        ),
        (
            202,
            other1,
            Some(alpha.id),
            "file",
            "shared",
            "2026-06-01T12:00:00Z",
            "",
        ),
        (
            203,
            other2,
            Some(alpha.id),
            "doc",
            "alpha",
            "2026-06-01T13:00:00Z",
            "",
        ),
        (
            204,
            other1,
            Some(alpha.id),
            "sheet",
            "zebra",
            "2026-06-01T11:00:00Z",
            "",
        ),
        (
            205,
            other2,
            Some(private.id),
            "doc",
            "hidden",
            "2026-06-01T15:00:00Z",
            "",
        ),
        (
            206,
            caller_id,
            Some(alpha.id),
            "file",
            "shared",
            "2026-06-01T12:00:00Z",
            "",
        ),
    ];
    let trash_rows: [SeedRow; 8] = [
        (
            301,
            caller_id,
            None,
            "doc",
            "t1",
            "2026-06-01T12:00:00Z",
            "2026-06-02T12:00:00Z",
        ),
        (
            302,
            caller_id,
            None,
            "doc",
            "t2",
            "2026-06-01T12:00:00Z",
            "2026-06-02T12:00:00Z",
        ),
        (
            303,
            caller_id,
            None,
            "doc",
            "t3",
            "2026-06-01T13:00:00Z",
            "2026-06-03T12:00:00Z",
        ),
        (
            304,
            caller_id,
            None,
            "doc",
            "t4",
            "2026-06-01T11:00:00Z",
            "2026-06-01T12:00:00Z",
        ),
        (
            305,
            caller_id,
            None,
            "doc",
            "t5",
            "2026-06-01T14:00:00Z",
            "2026-06-04T12:00:00Z",
        ),
        (
            306,
            other1,
            Some(alpha.id),
            "doc",
            "t6",
            "2026-06-01T15:00:00Z",
            "2026-06-05T12:00:00Z",
        ),
        (
            307,
            other2,
            Some(alpha.id),
            "doc",
            "t7",
            "2026-06-01T10:00:00Z",
            "2026-05-31T12:00:00Z",
        ),
        (
            308,
            other1,
            None,
            "doc",
            "t8",
            "2026-06-01T16:00:00Z",
            "2026-06-06T12:00:00Z",
        ),
    ];
    for rows in [&drive[..], &space_rows[..]] {
        for (offset, owner, space, kind, title, updated, _) in rows {
            sqlx::query(
                "INSERT INTO workspace_assets \
                 (id, org_id, kind, title, owner_id, space_id, updated_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)",
            )
            .bind(fixed_id(*offset))
            .bind(org_id)
            .bind(kind)
            .bind(title)
            .bind(owner)
            .bind(space)
            .bind(updated)
            .execute(&pool)
            .await
            .unwrap();
        }
    }
    for (offset, owner, space, kind, title, updated, trashed) in trash_rows {
        sqlx::query(
            "INSERT INTO workspace_assets \
             (id, org_id, kind, title, owner_id, space_id, updated_at, trashed_at, purge_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $8::timestamptz + interval '30 days')",
        )
        .bind(fixed_id(offset))
        .bind(org_id)
        .bind(kind)
        .bind(title)
        .bind(owner)
        .bind(space)
        .bind(updated)
        .bind(trashed)
        .execute(&pool)
        .await
        .unwrap();
    }

    let desc = |key| AssetSort {
        key,
        descending: true,
    };
    let asc = |key| AssetSort {
        key,
        descending: false,
    };
    let drive_desc = assert_paging_matches_one_page(
        &svc,
        &caller,
        View::MyDrive,
        None,
        desc(AssetSortKey::UpdatedAt),
        3,
    )
    .await;
    assert_eq!(
        drive_desc,
        vec![
            fixed_id(106),
            fixed_id(105),
            fixed_id(103),
            fixed_id(102),
            fixed_id(101),
            fixed_id(104),
            fixed_id(107),
        ],
        "updatedAt descending: tied timestamps fall back to id descending"
    );
    let drive_asc = assert_paging_matches_one_page(
        &svc,
        &caller,
        View::MyDrive,
        None,
        asc(AssetSortKey::UpdatedAt),
        3,
    )
    .await;
    assert_eq!(
        drive_asc,
        vec![
            fixed_id(107),
            fixed_id(104),
            fixed_id(101),
            fixed_id(102),
            fixed_id(103),
            fixed_id(105),
            fixed_id(106),
        ],
        "updatedAt ascending: tied timestamps fall back to id ascending"
    );
    assert_paging_matches_one_page(
        &svc,
        &caller,
        View::MyDrive,
        None,
        asc(AssetSortKey::Title),
        3,
    )
    .await;
    assert_paging_matches_one_page(
        &svc,
        &caller,
        View::MyDrive,
        None,
        asc(AssetSortKey::Space),
        3,
    )
    .await;
    assert_paging_matches_one_page(
        &svc,
        &caller,
        View::Space,
        Some(alpha.id),
        asc(AssetSortKey::Kind),
        2,
    )
    .await;
    assert_paging_matches_one_page(
        &svc,
        &caller,
        View::Space,
        Some(alpha.id),
        desc(AssetSortKey::Owner),
        2,
    )
    .await;
    assert_paging_matches_one_page(
        &svc,
        &caller,
        View::Space,
        Some(alpha.id),
        asc(AssetSortKey::Space),
        2,
    )
    .await;
    let trash = assert_paging_matches_one_page(
        &svc,
        &caller,
        View::Trash,
        None,
        desc(AssetSortKey::UpdatedAt),
        2,
    )
    .await;
    assert_eq!(
        trash,
        vec![
            fixed_id(306),
            fixed_id(305),
            fixed_id(303),
            fixed_id(302),
            fixed_id(301),
            fixed_id(304),
            fixed_id(307),
        ],
        "Trash is newest trashedAt first (308 is another person's own row, excluded)"
    );

    pool.close().await;
    db.finish().await;
}
