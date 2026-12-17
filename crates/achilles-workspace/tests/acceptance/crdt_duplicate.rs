//! Duplicating a CRDT asset through `WorkspaceService::duplicate_asset` with the real
//! `CrdtDuplicateHook` (W4-21 B1, B11). The first two tests check the copied content. The three
//! races check that a duplicate never deadlocks with an organization delete or with a compaction.
//! Each race starts cold: it has its own organization, or its own source.

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::test_support::MapBlobsExtractor;
use achilles_crdt::{
    CompactKind, CompactOutcome, CrdtDuplicateHook, CrdtStore, DocState, INITIAL_GENERATION,
};
use achilles_workspace::assets::{AssetView, CreateAssetInput};
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility};
use achilles_workspace::{WorkspaceCaller, WorkspaceError, WorkspaceHooks, WorkspaceService};
use sqlx::{AssertSqlSafe, PgPool};
use tokio::sync::{Barrier, Notify};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, Map, Text, Transact, Update};

use crate::support::{self, Env, insert_member, new_space, write_org_tuples};

/// Yjs v1 updates of one document. Each call appends `chunk` to the text `body` and returns the
/// update of that change only.
#[derive(Default)]
pub(crate) struct Writer {
    doc: Doc,
}

impl Writer {
    pub(crate) fn text(&mut self, chunk: &str) -> Vec<u8> {
        let text = self.doc.get_or_insert_text("body");
        let mut txn = self.doc.transact_mut();
        let len = text.len(&txn);
        text.insert(&mut txn, len, chunk);
        txn.encode_update_v1()
    }

    /// Sets `key` in the map `blobs` to `blob:<blob>`, the reference form the test extractor reads.
    pub(crate) fn blob_entry(&mut self, key: &str, blob: Uuid) -> Vec<u8> {
        let blobs = self.doc.get_or_insert_map("blobs");
        let mut txn = self.doc.transact_mut();
        blobs.insert(&mut txn, key, format!("blob:{blob}"));
        txn.encode_update_v1()
    }
}

/// The document a loaded state holds: the snapshot, then every update after it.
pub(crate) fn replay(state: &DocState) -> Doc {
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
pub(crate) fn body(doc: &Doc) -> String {
    let text = doc.get_or_insert_text("body");
    let txn = doc.transact();
    text.get_string(&txn)
}

/// A store that compacts doc, sheet and slide assets, each with the test extractor.
pub(crate) fn crdt_store(pool: &PgPool) -> CrdtStore {
    CrdtStore::new(pool.clone())
        .with_extractor(Arc::new(MapBlobsExtractor::new(AssetKind::Doc)))
        .with_extractor(Arc::new(MapBlobsExtractor::new(AssetKind::Sheet)))
        .with_extractor(Arc::new(MapBlobsExtractor::new(AssetKind::Slide)))
}

/// Appends `updates` to `asset` at the initial generation.
pub(crate) async fn append(store: &CrdtStore, org: Uuid, asset: Uuid, updates: &[Vec<u8>]) {
    let refs: Vec<&[u8]> = updates.iter().map(Vec::as_slice).collect();
    store
        .append_updates(org, asset, INITIAL_GENERATION, &refs)
        .await
        .unwrap();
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

/// Makes a doc, sheet or slide with one compacted update and one pending update, duplicates it
/// through the service and checks the copy replays to the source's text.
async fn duplicate_copies_content(env: &Env, owner: &support::Person, kind: AssetKind) {
    let caller = env.caller(owner);
    let source = create_asset(&env.ws, &caller, kind, None).await;
    let store = crdt_store(env.pool());
    let mut writer = Writer::default();
    append(&store, env.org, source.id, &[writer.text("Hello")]).await;
    assert!(matches!(
        store
            .compact(source.id, CompactKind::Working)
            .await
            .unwrap(),
        CompactOutcome::Compacted { .. }
    ));
    append(&store, env.org, source.id, &[writer.text(", world")]).await;

    let copy = env
        .ws
        .duplicate_asset(&caller, source.id, None)
        .await
        .unwrap();
    assert_eq!(copy.kind, kind);
    assert_eq!(copy.owner_id, owner.id);
    assert_ne!(copy.id, source.id);
    let original = replay(&store.load_state(env.org, source.id).await.unwrap());
    let copied = replay(&store.load_state(env.org, copy.id).await.unwrap());
    assert_eq!(body(&copied), body(&original));
    assert_eq!(body(&copied), "Hello, world");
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
    let store = crdt_store(&pool);
    append(
        &store,
        env.org,
        source.id,
        &[Writer::default().text("body")],
    )
    .await;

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

pub(crate) async fn fresh_org(env: &Env, store: &CrdtStore, race: usize) -> Fixture {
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
    append(
        store,
        org,
        source.id,
        &[Writer::default().text("race body")],
    )
    .await;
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
    let store = crdt_store(&pool);
    let mut copied = 0;
    let mut not_found = 0;
    for race in 0..100 {
        let fixture = fresh_org(&env, &store, race).await;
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

/// 200 races between a duplicate and a compaction of the same doc, started behind one barrier. Each
/// doc has a working snapshot and a pending update when the race starts. Both return Ok, the
/// compaction compacts, and the copy replays to the source's text.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn duplicate_and_compaction_never_deadlock() {
    let env = Env::with_hooks(duplicate_hooks()).await;
    let store = Arc::new(crdt_store(env.pool()));
    let owner = env.person(OrgRole::Member).await;
    let caller = env.caller(&owner);
    for race in 0..200 {
        let source = create_asset(&env.ws, &caller, AssetKind::Doc, None)
            .await
            .id;
        let mut writer = Writer::default();
        append(&store, env.org, source, &[writer.text("one")]).await;
        store.compact(source, CompactKind::Working).await.unwrap();
        append(&store, env.org, source, &[writer.text(" two")]).await;

        let barrier = Arc::new(Barrier::new(2));
        let duplicating = tokio::spawn({
            let (ws, caller) = (env.ws.clone(), caller.clone());
            let barrier = barrier.clone();
            async move {
                barrier.wait().await;
                ws.duplicate_asset(&caller, source, None).await
            }
        });
        let compacting = tokio::spawn({
            let store = store.clone();
            let barrier = barrier.clone();
            async move {
                barrier.wait().await;
                store.compact(source, CompactKind::Working).await
            }
        });
        let copy = join(duplicating)
            .await
            .unwrap_or_else(|err| panic!("race {race}: the duplicate failed: {err}"));
        let outcome = join(compacting).await;
        assert!(
            matches!(outcome, Ok(CompactOutcome::Compacted { .. })),
            "race {race}: the compaction did not compact: {outcome:?}"
        );

        let original = replay(&store.load_state(env.org, source).await.unwrap());
        let copied = replay(&store.load_state(env.org, copy.id).await.unwrap());
        assert_eq!(body(&copied), body(&original), "race {race}");
    }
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
    let store = crdt_store(env.pool());
    append(
        &store,
        env.org,
        source.id,
        &[Writer::default().text("body")],
    )
    .await;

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
