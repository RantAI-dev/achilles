//! Duplicating a CRDT asset through `WorkspaceService::duplicate_asset` with the real
//! `CrdtDuplicateHook`. The first two tests check the copied content, byte for byte. The races
//! check that a duplicate never deadlocks with an organization delete. Each race starts cold:
//! it has its own organization, or its own source. Content rows are written with SQL.

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtDuplicateHook;
use achilles_workspace::assets::{AssetView, CreateAssetInput};
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility};
use achilles_workspace::{WorkspaceCaller, WorkspaceError, WorkspaceHooks, WorkspaceService};
use sqlx::{AssertSqlSafe, PgPool};
use tokio::sync::{Barrier, Notify};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};
use uuid::Uuid;

use crate::support::{self, Env, insert_member, new_space, write_org_tuples};

/// Writes CRDT content rows for `asset` with SQL: a working snapshot holding `snapshot_bytes`
/// at generation 1 compacted through seq 1, and one pending update at seq 2 holding
/// `pending_bytes`. Returns the snapshot id.
pub(crate) async fn seed_content(
    pool: &PgPool,
    org: Uuid,
    asset: Uuid,
    snapshot_bytes: &[u8],
    pending_bytes: &[u8],
) -> Uuid {
    let snapshot = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO crdt_snapshots (id, org_id, asset_id, generation, compacted_seq, kind, name, \
         size_bytes, sha256, compression, storage_backend, storage_key) \
         VALUES ($1, $2, $3, 1, 1, 'working', NULL, $4, sha256($5), 'zstd', 'pg', NULL)",
    )
    .bind(snapshot)
    .bind(org)
    .bind(asset)
    .bind(snapshot_bytes.len() as i64)
    .bind(snapshot_bytes)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_snapshot_payloads (id, org_id, asset_id, snapshot_id, payload) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .bind(snapshot)
    .bind(snapshot_bytes)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_heads (id, org_id, asset_id, generation, last_seq, compacted_seq, \
         current_snapshot_id, pending_count, pending_bytes, pending_since, dirty_since, \
         last_update_at, last_checkpoint_at, pins_incomplete, compaction_failures, \
         next_compaction_at, last_compacted_at) \
         VALUES ($1, $2, $3, 1, 2, 1, $4, 1, $5, now(), now(), now(), NULL, false, 0, NULL, NULL)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .bind(snapshot)
    .bind(pending_bytes.len() as i64)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_updates (id, org_id, asset_id, generation, seq, payload) \
         VALUES ($1, $2, $3, 1, 2, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .bind(pending_bytes)
    .execute(pool)
    .await
    .unwrap();
    snapshot
}

/// Writes one pending update and its head for `asset`, with no snapshot.
pub(crate) async fn seed_pending(pool: &PgPool, org: Uuid, asset: Uuid, payload: &[u8]) {
    sqlx::query(
        "INSERT INTO crdt_heads (id, org_id, asset_id, generation, last_seq, compacted_seq, \
         current_snapshot_id, pending_count, pending_bytes, pending_since, dirty_since, \
         last_update_at, last_checkpoint_at, pins_incomplete, compaction_failures, \
         next_compaction_at, last_compacted_at) \
         VALUES ($1, $2, $3, 1, 1, 0, NULL, 1, $4, now(), now(), now(), NULL, false, 0, NULL, NULL)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .bind(payload.len() as i64)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_updates (id, org_id, asset_id, generation, seq, payload) \
         VALUES ($1, $2, $3, 1, 1, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .bind(payload)
    .execute(pool)
    .await
    .unwrap();
}

/// The payload bytes of the current snapshot of `asset`.
async fn snapshot_payload(pool: &PgPool, asset: Uuid) -> Vec<u8> {
    sqlx::query_scalar(
        "SELECT p.payload FROM crdt_snapshot_payloads p \
         JOIN crdt_heads h ON h.org_id = p.org_id AND h.asset_id = p.asset_id \
         AND h.current_snapshot_id = p.snapshot_id WHERE p.asset_id = $1",
    )
    .bind(asset)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The pending payload bytes of `asset` in seq order.
async fn pending_payloads(pool: &PgPool, asset: Uuid) -> Vec<Vec<u8>> {
    sqlx::query_scalar(
        "SELECT payload FROM crdt_updates WHERE asset_id = $1 ORDER BY generation, seq",
    )
    .bind(asset)
    .fetch_all(pool)
    .await
    .unwrap()
}

fn duplicate_hooks() -> WorkspaceHooks {
    WorkspaceHooks::builder()
        .with_duplicate_hook(Arc::new(CrdtDuplicateHook::default()))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .build()
        .unwrap()
}

/// An asset of `kind` that `caller` owns, in `space` or in My Drive.
pub(crate) async fn create_asset(
    ws: &WorkspaceService,
    caller: &WorkspaceCaller,
    kind: AssetKind,
    space: Option<Uuid>,
) -> AssetView {
    ws.create_asset(
        caller,
        CreateAssetInput {
            kind,
            title: "Source".to_owned(),
            space_id: space,
        },
    )
    .await
    .unwrap()
}

/// A company Space that its members edit by default.
fn edit_space() -> CreateSpace {
    let mut input = new_space("Team", SpaceVisibility::Company);
    input.default_access = Some(DefaultAccess::Edit);
    input
}

/// A caller of `org` with a new user, an active membership and the org tuples of `role`.
async fn member_caller(pool: &PgPool, org: Uuid, role: OrgRole) -> WorkspaceCaller {
    let user = Uuid::now_v7();
    insert_member(pool, org, user, role).await;
    write_org_tuples(pool, org, user, role).await;
    WorkspaceCaller {
        user_id: user,
        org_id: org,
        role,
        request_id: None,
    }
}

/// Makes a doc, sheet or slide with a snapshot and one pending update, duplicates it through
/// the service and checks the copy holds the same bytes.
async fn duplicate_copies_content(env: &Env, owner: &support::Person, kind: AssetKind) {
    let caller = env.caller(owner);
    let source = create_asset(&env.ws, &caller, kind, None).await;
    seed_content(
        env.pool(),
        env.org,
        source.id,
        b"snapshot-one",
        b"pending-two",
    )
    .await;

    let copy = env
        .ws
        .duplicate_asset(&caller, source.id, None)
        .await
        .unwrap();
    assert_eq!(copy.kind, kind);
    assert_eq!(copy.owner_id, owner.id);
    assert_ne!(copy.id, source.id);
    assert_eq!(
        snapshot_payload(env.pool(), copy.id).await,
        snapshot_payload(env.pool(), source.id).await,
        "the copy holds the source snapshot bytes"
    );
    assert_eq!(
        pending_payloads(env.pool(), copy.id).await,
        pending_payloads(env.pool(), source.id).await,
        "the copy holds the source pending updates"
    );
}

#[tokio::test]
async fn duplicating_a_doc_copies_its_content() {
    let env = Env::with_hooks(duplicate_hooks()).await;
    let owner = env.person(OrgRole::Member).await;
    duplicate_copies_content(&env, &owner, AssetKind::Doc).await;
    env.finish().await;
}

#[tokio::test]
async fn duplicating_a_sheet_and_a_slide_copies_their_content() {
    let env = Env::with_hooks(duplicate_hooks()).await;
    let owner = env.person(OrgRole::Member).await;
    duplicate_copies_content(&env, &owner, AssetKind::Sheet).await;
    duplicate_copies_content(&env, &owner, AssetKind::Slide).await;
    env.finish().await;
}

/// Holds the Space row `FOR UPDATE` on a side connection, starts a duplicate by `editor` so it
/// waits inside its transaction, starts the delete of `org` so it waits too, then releases the
/// Space row. Returns the duplicate's and the delete's results.
pub(crate) async fn duplicate_and_delete_when_the_duplicate_waits_on_its_space(
    pool: &PgPool,
    ws: &WorkspaceService,
    editor: &WorkspaceCaller,
    source: Uuid,
    space: Uuid,
    org: Uuid,
) -> (Result<AssetView, WorkspaceError>, Result<u64, sqlx::Error>) {
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_spaces WHERE id = $1 FOR UPDATE")
        .bind(space)
        .execute(&mut *holder)
        .await
        .unwrap();
    let duplicating = tokio::spawn({
        let (ws, caller) = (ws.clone(), editor.clone());
        async move { ws.duplicate_asset(&caller, source, None).await }
    });
    wait_for_lock_waits(pool, 1).await;
    let deleting = tokio::spawn({
        let pool = pool.clone();
        async move {
            sqlx::query("DELETE FROM organizations WHERE id = $1")
                .bind(org)
                .execute(&pool)
                .await
                .map(|done| done.rows_affected())
        }
    });
    wait_for_lock_waits(pool, 2).await;
    holder.commit().await.unwrap();

    (join(duplicating).await, join(deleting).await)
}

/// Why this order deadlocks without the organization lock taken first (B11). The duplicate locks the
/// source asset `FOR SHARE`, then waits on the Space row that connection T holds. The delete locks
/// the organization row, then waits on the source asset the duplicate holds. Once T commits, the
/// duplicate's new row waits for the organization row the delete holds, and each waits for the
/// other: 40P01. With the organization lock taken first, the duplicate holds the organization
/// `FOR KEY SHARE` while it waits, so the delete waits on the duplicate and nothing waits on the
/// delete's lock.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_and_duplicate_never_deadlock_when_the_duplicate_waits_on_its_space() {
    let env = Env::with_hooks(duplicate_hooks()).await;
    let pool = env.pool().clone();
    let owner = env.person(OrgRole::Owner).await;
    let editor = env.person(OrgRole::Member).await;
    let space = env
        .ws
        .create_space(&env.caller(&owner), edit_space())
        .await
        .unwrap();
    let source = create_asset(&env.ws, &env.caller(&owner), AssetKind::Doc, Some(space.id)).await;
    seed_pending(&pool, env.org, source.id, b"race body").await;
    let (duplicate, delete) = duplicate_and_delete_when_the_duplicate_waits_on_its_space(
        &pool,
        &env.ws,
        &env.caller(&editor),
        source.id,
        space.id,
        env.org,
    )
    .await;
    expect_delete(0, delete);
    assert!(
        expect_duplicate(0, duplicate),
        "the duplicate holds the organization, so it must copy"
    );
    assert_eq!(rows(&pool, "workspace_assets", env.org).await, 0);
    assert_eq!(rows(&pool, "crdt_heads", env.org).await, 0);
    env.finish().await;
}

/// One race's organization: an owner who makes an editable Space, a member who edits there, and a
/// doc in the Space with CRDT content.
pub(crate) struct Fixture {
    pub(crate) org: Uuid,
    pub(crate) editor: WorkspaceCaller,
    pub(crate) source: Uuid,
    pub(crate) space: Uuid,
}

pub(crate) async fn fresh_org(env: &Env, race: usize) -> Fixture {
    let pool = env.pool();
    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org)
        .bind(format!("Race {race}"))
        .execute(pool)
        .await
        .unwrap();
    let owner = member_caller(pool, org, OrgRole::Owner).await;
    let editor = member_caller(pool, org, OrgRole::Member).await;
    let space = env.ws.create_space(&owner, edit_space()).await.unwrap();
    let source = create_asset(&env.ws, &owner, AssetKind::Doc, Some(space.id)).await;
    seed_pending(pool, org, source.id, b"race body").await;
    Fixture {
        org,
        editor,
        source: source.id,
        space: space.id,
    }
}

/// 100 races between a duplicate and the delete of its organization, each with a fresh organization,
/// started behind one barrier. The delete is delayed by 1 ms per race number, from none to 99 ms,
/// so early races let the delete win and late ones let the duplicate win; at least 10 duplicates
/// must copy. Neither side may fail with 40P01, and the delete leaves no row behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_and_duplicate_never_deadlock() {
    let env = Env::with_hooks(duplicate_hooks()).await;
    let pool = env.pool().clone();
    let mut copied = 0;
    let mut not_found = 0;
    for race in 0..100 {
        let fixture = fresh_org(&env, race).await;
        let barrier = Arc::new(Barrier::new(2));
        let duplicating = tokio::spawn({
            let (ws, caller, source) = (env.ws.clone(), fixture.editor.clone(), fixture.source);
            let barrier = barrier.clone();
            async move {
                barrier.wait().await;
                ws.duplicate_asset(&caller, source, None).await
            }
        });
        let deleting = tokio::spawn({
            let (pool, org) = (pool.clone(), fixture.org);
            let barrier = barrier.clone();
            let delay = Duration::from_millis(race as u64);
            async move {
                barrier.wait().await;
                sleep(delay).await;
                sqlx::query("DELETE FROM organizations WHERE id = $1")
                    .bind(org)
                    .execute(&pool)
                    .await
                    .map(|done| done.rows_affected())
            }
        });
        if expect_duplicate(race, join(duplicating).await) {
            copied += 1;
        } else {
            not_found += 1;
        }
        expect_delete(race, join(deleting).await);
        assert_eq!(
            rows(&pool, "workspace_assets", fixture.org).await,
            0,
            "race {race}"
        );
        assert_eq!(
            rows(&pool, "crdt_heads", fixture.org).await,
            0,
            "race {race}"
        );
    }
    println!("organization delete races: {copied} duplicates copied, {not_found} not found");
    assert!(copied >= 10, "only {copied} of 100 duplicates copied");
    env.finish().await;
}

/// A duplicate wakes the outbox dispatcher after its commit. The wake is bound only for the
/// duplicate, so the notified permit can only come from its `wake_outbox` call.
#[tokio::test]
async fn a_duplicate_wakes_the_outbox_after_it_commits() {
    let env = Env::with_hooks(duplicate_hooks()).await;
    let owner = env.person(OrgRole::Member).await;
    let caller = env.caller(&owner);
    let source = create_asset(&env.ws, &caller, AssetKind::Doc, None).await;
    seed_pending(env.pool(), env.org, source.id, b"body").await;
    let wake = Arc::new(Notify::new());
    let ws = env.ws.clone().with_outbox_wake(wake.clone());
    let copy = ws.duplicate_asset(&caller, source.id, None).await.unwrap();
    assert_ne!(copy.id, source.id);
    timeout(Duration::from_secs(5), wake.notified())
        .await
        .expect("the duplicate wakes the outbox after its commit");
    env.finish().await;
}

/// Polls `pg_stat_activity` until `count` backends of this database wait on a lock. Fails after 5 s.
async fn wait_for_lock_waits(pool: &PgPool, count: i64) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting >= count {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "{count} backend(s) never waited on a lock; saw {waiting}"
        );
        sleep(Duration::from_millis(10)).await;
    }
}

/// Awaits a spawned task and resumes its panic, so the test fails with the task's own message.
pub(crate) async fn join<T>(handle: JoinHandle<T>) -> T {
    match handle.await {
        Ok(value) => value,
        Err(err) if err.is_panic() => std::panic::resume_unwind(err.into_panic()),
        Err(err) => panic!("task did not finish: {err}"),
    }
}

/// The SQLSTATE of a database error, or `None` for any other error.
fn sqlstate(err: &sqlx::Error) -> Option<String> {
    err.as_database_error()
        .and_then(|db| db.code())
        .map(|code| code.into_owned())
}

/// The delete always succeeds: it waits for the duplicate, or the duplicate waits for it.
pub(crate) fn expect_delete(race: usize, delete: Result<u64, sqlx::Error>) {
    match delete {
        Ok(rows) => assert_eq!(rows, 1, "race {race}: the organization row"),
        Err(err) => panic!(
            "race {race}: the delete failed with SQLSTATE {:?}: {err}",
            sqlstate(&err)
        ),
    }
}

/// The duplicate copies the asset, or finds the source gone. Any other error fails the race, and a
/// 40P01 deadlock is named. Returns whether the duplicate copied the asset.
pub(crate) fn expect_duplicate(race: usize, duplicate: Result<AssetView, WorkspaceError>) -> bool {
    match duplicate {
        Ok(_) => true,
        Err(WorkspaceError::NotFound) => false,
        Err(WorkspaceError::Database(err)) => panic!(
            "race {race}: the duplicate failed with SQLSTATE {:?}: {err}",
            sqlstate(&err)
        ),
        Err(other) => panic!("race {race}: the duplicate failed: {other}"),
    }
}

/// The rows of `table` that belong to `org`. The table name is a constant of the caller.
pub(crate) async fn rows(pool: &PgPool, table: &str, org: Uuid) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT count(*) FROM {table} WHERE org_id = $1"
    )))
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap()
}
