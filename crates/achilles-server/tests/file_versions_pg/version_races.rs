//! A new version racing another upload, itself, Trash, purge, a loss of access and the thumbnail of
//! the old version. A second connection holds a row, the requests queue on it in a known order
//! (seen in `pg_locks`), and the answers must fit that order. Each test ends with a recount of the
//! ledger.

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::rows::release;
use crate::world::{
    Call, Person, ROOMY, Reply, World, call, error_code, filled, id_of, jpeg, post_version, purge,
    put_thumbnail, trash,
};

/// Both requests wait for the file's row, `first` in front; returns their answers.
async fn in_order(world: &World, asset: Uuid, first: Call, second: Call) -> (Reply, Reply) {
    let holder = world.holding_asset(asset).await;
    let first = world.spawn(first);
    world.queued(1, &first).await;
    let second = world.spawn(second);
    world.queued(2, &second).await;
    release(holder).await;
    (first.await.unwrap(), second.await.unwrap())
}

/// A file of 1000 bytes, an editor of it, and that editor's ready upload of 700 bytes.
struct Shared {
    world: World,
    asset: Uuid,
    editor: Person,
    grant: Uuid,
    upload: Uuid,
}

async fn shared() -> Shared {
    let world = World::new(ROOMY).await;
    let (asset, _) = world.file(&filled(1, 1_000)).await;
    let editor = world.member("editor@acme.test").await;
    let grant = world.grant(asset, &editor, "editor").await;
    let upload = world.ready(&editor, asset, &filled(2, 700)).await;
    Shared {
        world,
        asset,
        editor,
        grant,
        upload,
    }
}

async fn numbers(world: &World, asset: Uuid) -> Vec<i32> {
    let rows = world.versions(asset).await;
    rows.iter().map(|row| row.version_number).collect()
}

fn expect(reply: &Reply, status: StatusCode, code: &str) {
    assert_eq!(
        (reply.0, error_code(&reply.1)),
        (status, code),
        "{}",
        reply.1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_editors_uploading_at_once_get_the_numbers_two_and_three() {
    let s = shared().await;
    let mine = s
        .world
        .ready(&s.world.owner, s.asset, &filled(3, 300))
        .await;

    let (a, b) = in_order(
        &s.world,
        s.asset,
        post_version(&s.world.owner, s.asset, mine),
        post_version(&s.editor, s.asset, s.upload),
    )
    .await;

    expect(&a, StatusCode::CREATED, "");
    expect(&b, StatusCode::CREATED, "");
    let mut got = [&a.1, &b.1].map(|body| body["version"]["versionNumber"].as_i64().unwrap());
    got.sort_unstable();
    assert_eq!(got, [2, 3]);
    assert_eq!(numbers(&s.world, s.asset).await, [1, 2, 3]);
    assert_eq!(s.world.current(s.asset).await, 3);
    assert_eq!(s.world.ledger().await, (2_000, 0, 0));
    assert_eq!(s.world.version_audit(s.asset).await.len(), 3);
    s.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_same_post_twice_at_once_makes_one_version_and_one_audit_row() {
    let s = shared().await;
    let post = || post_version(&s.editor, s.asset, s.upload);

    let (a, b) = in_order(&s.world, s.asset, post(), post()).await;

    let mut statuses = [a.0, b.0];
    statuses.sort_unstable();
    assert_eq!(
        statuses,
        [StatusCode::OK, StatusCode::CREATED],
        "{} {}",
        a.1,
        b.1
    );
    assert_eq!(id_of(&a.1["version"]["id"]), id_of(&b.1["version"]["id"]));
    assert_eq!(numbers(&s.world, s.asset).await, [1, 2]);
    assert_eq!(s.world.version_audit(s.asset).await.len(), 2);
    assert_eq!(s.world.refs(s.upload).await, Some((1, 0)));
    assert_eq!(s.world.ledger().await, (1_700, 0, 0));
    s.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upload_that_commits_before_trash_is_trashed_with_the_file() {
    let s = shared().await;

    let (posted, trashed) = in_order(
        &s.world,
        s.asset,
        post_version(&s.editor, s.asset, s.upload),
        trash(&s.world.owner, s.asset),
    )
    .await;

    expect(&posted, StatusCode::CREATED, "");
    expect(&trashed, StatusCode::OK, "");
    assert_eq!(numbers(&s.world, s.asset).await, [1, 2]);
    assert_eq!(s.world.refs(s.upload).await, Some((0, 1)));
    assert_eq!(s.world.ledger().await, (0, 1_700, 0));
    s.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upload_that_waits_for_trash_is_refused_and_keeps_its_reservation() {
    let s = shared().await;

    let (trashed, posted) = in_order(
        &s.world,
        s.asset,
        trash(&s.world.owner, s.asset),
        post_version(&s.editor, s.asset, s.upload),
    )
    .await;

    expect(&trashed, StatusCode::OK, "");
    expect(&posted, StatusCode::CONFLICT, "asset_trashed");
    assert_eq!(numbers(&s.world, s.asset).await, [1]);
    assert_eq!(s.world.reservations(s.upload).await, 1);
    assert_eq!(s.world.ledger().await, (0, 1_000, 700));
    s.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upload_that_waits_for_a_purge_finds_no_file() {
    let s = shared().await;
    let request = trash(&s.world.owner, s.asset);
    s.world.ok(request, StatusCode::OK).await;

    let (purged, posted) = in_order(
        &s.world,
        s.asset,
        purge(&s.world.owner, s.asset),
        post_version(&s.editor, s.asset, s.upload),
    )
    .await;

    expect(&purged, StatusCode::NO_CONTENT, "");
    expect(&posted, StatusCode::NOT_FOUND, "not_found");
    assert!(s.world.versions(s.asset).await.is_empty());
    assert_eq!(s.world.reservations(s.upload).await, 1);
    assert_eq!(s.world.ledger().await, (0, 0, 700));
    s.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upload_that_commits_before_trash_and_purge_leaves_nothing_counted() {
    let s = shared().await;

    let (posted, trashed) = in_order(
        &s.world,
        s.asset,
        post_version(&s.editor, s.asset, s.upload),
        trash(&s.world.owner, s.asset),
    )
    .await;
    expect(&posted, StatusCode::CREATED, "");
    expect(&trashed, StatusCode::OK, "");
    let request = purge(&s.world.owner, s.asset);
    s.world.ok(request, StatusCode::NO_CONTENT).await;

    assert!(s.world.versions(s.asset).await.is_empty());
    assert_eq!(s.world.refs(s.upload).await, None);
    assert_eq!(s.world.ledger().await, (0, 0, 0));
    s.world.finish().await;
}

#[derive(Clone, Copy)]
enum Loss {
    GrantRemoved,
    RoleLowered,
}

impl Loss {
    fn request(self, s: &Shared) -> (Call, StatusCode) {
        let uri = format!("/v1/workspace/assets/{}/grants/{}", s.asset, s.grant);
        let owner = &s.world.owner;
        match self {
            Self::GrantRemoved => (call(owner, "DELETE", uri, None), StatusCode::NO_CONTENT),
            Self::RoleLowered => {
                let body: Value = json!({ "role": "viewer" });
                (call(owner, "PATCH", uri, Some(body)), StatusCode::OK)
            }
        }
    }
}

async fn access_is_lost_first(loss: Loss, status: StatusCode, code: &str) {
    let s = shared().await;
    let (change, changed) = loss.request(&s);

    let post = post_version(&s.editor, s.asset, s.upload);
    let (lost, posted) = in_order(&s.world, s.asset, change, post).await;

    expect(&lost, changed, "");
    expect(&posted, status, code);
    assert_eq!(numbers(&s.world, s.asset).await, [1]);
    assert_eq!(s.world.reservations(s.upload).await, 1);
    assert_eq!(s.world.ledger().await, (1_000, 0, 700));
    s.world.finish().await;
}

async fn upload_is_first(loss: Loss) {
    let s = shared().await;
    let (change, changed) = loss.request(&s);

    let post = post_version(&s.editor, s.asset, s.upload);
    let (posted, lost) = in_order(&s.world, s.asset, post, change).await;

    expect(&posted, StatusCode::CREATED, "");
    expect(&lost, changed, "");
    assert_eq!(numbers(&s.world, s.asset).await, [1, 2]);
    assert_eq!(s.world.ledger().await, (1_700, 0, 0));
    s.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upload_that_waits_for_a_removed_grant_is_not_found() {
    access_is_lost_first(Loss::GrantRemoved, StatusCode::NOT_FOUND, "not_found").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upload_that_waits_for_a_lowered_role_is_denied() {
    access_is_lost_first(
        Loss::RoleLowered,
        StatusCode::FORBIDDEN,
        "permission_denied",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upload_that_commits_before_a_grant_is_removed_stays() {
    upload_is_first(Loss::GrantRemoved).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upload_that_commits_before_a_role_is_lowered_stays() {
    upload_is_first(Loss::RoleLowered).await;
}

const DEACTIVATE: &str =
    "UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_editor_deactivated_while_the_upload_waits_is_denied() {
    let s = shared().await;
    let holder = s.world.holding_asset(s.asset).await;
    let posted = s.world.spawn(post_version(&s.editor, s.asset, s.upload));
    s.world.queued(1, &posted).await;

    sqlx::query(DEACTIVATE)
        .bind(s.world.org)
        .bind(s.editor.id)
        .execute(&s.world.pool)
        .await
        .unwrap();
    release(holder).await;

    let posted = posted.await.unwrap();
    expect(&posted, StatusCode::FORBIDDEN, "permission_denied");
    assert_eq!(numbers(&s.world, s.asset).await, [1]);
    assert_eq!(s.world.ledger().await, (1_000, 0, 700));
    s.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_deactivation_waits_for_an_upload_that_already_judged_the_editor() {
    let s = shared().await;
    // The upload stops at the ledger row, after its access rows.
    let holder = s.world.holding_storage().await;
    let posted = s.world.spawn(post_version(&s.editor, s.asset, s.upload));
    s.world.queued(1, &posted).await;

    let (pool, org, editor) = (s.world.pool.clone(), s.world.org, s.editor.id);
    let deactivated = tokio::spawn(async move {
        let query = sqlx::query(DEACTIVATE).bind(org).bind(editor);
        query.execute(&pool).await.unwrap().rows_affected()
    });
    s.world.queued(2, &deactivated).await;
    release(holder).await;

    expect(&posted.await.unwrap(), StatusCode::CREATED, "");
    assert_eq!(deactivated.await.unwrap(), 1);
    assert_eq!(numbers(&s.world, s.asset).await, [1, 2]);
    s.world.finish().await;
}

/// An image file at version 1 and the owner's ready upload of a second picture.
async fn picture() -> (World, Uuid, Uuid, Uuid) {
    let world = World::new(ROOMY).await;
    let (asset, _) = world.file(&jpeg(1)).await;
    let first = world.versions(asset).await[0].id;
    let upload = world.ready(&world.owner, asset, &jpeg(2)).await;
    (world, asset, first, upload)
}

async fn thumbnails(world: &World, asset: Uuid) -> Vec<bool> {
    let rows = world.versions(asset).await;
    rows.iter()
        .map(|row| row.thumbnail_blob_id.is_some())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_thumbnail_still_being_stored_when_the_upload_commits_lands_nowhere() {
    // With the version it was drawn from, and as a tab of the previous release sends it.
    for named in [true, false] {
        let (world, asset, first, upload) = picture().await;
        world.store.hold.store(true, Ordering::SeqCst);
        let thumbnail = world.spawn(put_thumbnail(&world.owner, asset, named.then_some(first)));
        let deadline = Instant::now() + Duration::from_secs(30);
        while world.store.puts.load(Ordering::SeqCst) == 0 {
            assert!(!thumbnail.is_finished(), "answered before storing");
            assert!(Instant::now() < deadline, "no put arrived");
            tokio::task::yield_now().await;
        }

        let request = post_version(&world.owner, asset, upload);
        world.ok(request, StatusCode::CREATED).await;
        world.store.release.send_replace(true);

        expect(&thumbnail.await.unwrap(), StatusCode::CONFLICT, "conflict");
        assert_eq!(thumbnails(&world, asset).await, [false, false]);
        assert_eq!(world.ledger().await.2, 0);
        world.finish().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_thumbnail_that_commits_after_the_upload_is_refused() {
    let (world, asset, first, upload) = picture().await;

    let (posted, thumbnail) = in_order(
        &world,
        asset,
        post_version(&world.owner, asset, upload),
        put_thumbnail(&world.owner, asset, Some(first)),
    )
    .await;

    expect(&posted, StatusCode::CREATED, "");
    expect(&thumbnail, StatusCode::CONFLICT, "conflict");
    assert_eq!(thumbnails(&world, asset).await, [false, false]);
    assert_eq!(world.ledger().await.2, 0);
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_thumbnail_that_commits_before_the_upload_stays_on_the_old_version() {
    let (world, asset, first, upload) = picture().await;

    let (thumbnail, posted) = in_order(
        &world,
        asset,
        put_thumbnail(&world.owner, asset, Some(first)),
        post_version(&world.owner, asset, upload),
    )
    .await;

    expect(&thumbnail, StatusCode::OK, "");
    expect(&posted, StatusCode::CREATED, "");
    assert_eq!(thumbnails(&world, asset).await, [true, false]);
    assert_eq!(world.current(asset).await, 2);
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_same_bytes_upload_waits_for_the_older_blob_before_it_locks_the_refs_row() {
    let world = World::new(ROOMY).await;
    let bytes = filled(1, 1_000);
    let (asset, older) = world.file(&bytes).await;
    let uploaded = world.ready(&world.owner, asset, &bytes).await;
    assert!(older < uploaded);
    waits_for_the_older_blob(world, asset, older, uploaded).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_same_bytes_upload_that_began_first_still_waits_before_it_locks_the_refs_row() {
    let world = World::new(ROOMY).await;
    let bytes = filled(1, 1_000);
    let uri = "/v1/workspace/uploads".to_owned();
    let uploaded = world.upload(&world.owner, uri, "next.bin", &bytes).await;
    let (asset, older) = world.file(&bytes).await;
    assert!(uploaded < older);
    waits_for_the_older_blob(world, asset, older, uploaded).await;
}

/// Posts `uploaded` while the older blob's row is held as `blob.reclaim` holds it, when its delete
/// reads the refs row.
async fn waits_for_the_older_blob(world: World, asset: Uuid, older: Uuid, uploaded: Uuid) {
    let sql = "SELECT id FROM blobs WHERE id = $1 FOR UPDATE";
    let holder = world.holding(sql, older).await;
    let posted = world.spawn(post_version(&world.owner, asset, uploaded));
    world.queued(1, &posted).await;

    let refs = "SELECT blob_id FROM workspace_blob_refs WHERE blob_id = $1 FOR KEY SHARE NOWAIT";
    let free: Uuid = sqlx::query_scalar(refs)
        .bind(older)
        .fetch_one(&world.pool)
        .await
        .expect("the refs row is free while the POST waits for the blob");
    assert_eq!(free, older);
    release(holder).await;

    expect(&posted.await.unwrap(), StatusCode::CREATED, "");
    assert_eq!(world.refs(older).await, Some((2, 0)));
    assert_eq!(world.ledger().await, (1_000, 0, 0));
    world.finish().await;
}
