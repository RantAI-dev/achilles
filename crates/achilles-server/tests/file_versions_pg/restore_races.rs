//! A restore racing a new upload, another restore, Trash, purge, a loss of access and the
//! deletion of the version it restores. The order is forced on the file's row and seen in
//! `pg_locks`. Each test ends with a recount of the ledger.

use axum::http::StatusCode;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::history::{History, expect, history, in_order, restore};
use crate::rows::release;
use crate::world::{
    Call, ROOMY, World, call, filled, id_of, jpeg, post_version, purge, put_thumbnail, trash,
};

async fn numbers(world: &World, asset: Uuid) -> Vec<i32> {
    let rows = world.versions(asset).await;
    rows.iter().map(|row| row.version_number).collect()
}

/// The editor's restore of version 1 of a file at version 2.
fn restore_first_version(h: &History) -> Call {
    restore(&h.editor, h.asset, h.versions[0], h.versions[1])
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_that_commits_before_an_upload_takes_the_earlier_number() {
    let h = history(2, ROOMY).await;
    let upload = h
        .world
        .ready(&h.world.owner, h.asset, &filled(3, 300))
        .await;

    let post = post_version(&h.world.owner, h.asset, upload);
    let (restored, posted) = in_order(&h.world, h.asset, restore_first_version(&h), post).await;

    expect(&restored, StatusCode::CREATED, "");
    expect(&posted, StatusCode::CREATED, "");
    assert_eq!(restored.1["version"]["versionNumber"], 3);
    assert_eq!(posted.1["version"]["versionNumber"], 4);
    assert_eq!(h.world.current(h.asset).await, 4);
    assert_eq!(h.world.ledger().await, (2_000, 0, 0));
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_that_waits_for_an_upload_is_a_conflict() {
    let h = history(2, ROOMY).await;
    let upload = h
        .world
        .ready(&h.world.owner, h.asset, &filled(3, 300))
        .await;

    let post = post_version(&h.world.owner, h.asset, upload);
    let (posted, restored) = in_order(&h.world, h.asset, post, restore_first_version(&h)).await;

    expect(&posted, StatusCode::CREATED, "");
    expect(&restored, StatusCode::CONFLICT, "conflict");
    assert_eq!(numbers(&h.world, h.asset).await, [1, 2, 3]);
    assert_eq!(h.world.ref_row(h.blobs[0]).await, (1_000, 1, 0));
    assert!(h.world.restore_audit(h.asset).await.is_empty());
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn of_two_restores_with_one_expectation_the_first_in_line_wins() {
    for owner_first in [true, false] {
        let h = history(3, ROOMY).await;
        let mine = restore(&h.world.owner, h.asset, h.versions[0], h.versions[2]);
        let theirs = restore(&h.editor, h.asset, h.versions[1], h.versions[2]);
        let (first, second, source) = if owner_first {
            (mine, theirs, 1)
        } else {
            (theirs, mine, 2)
        };

        let (won, lost) = in_order(&h.world, h.asset, first, second).await;

        expect(&won, StatusCode::CREATED, "");
        expect(&lost, StatusCode::CONFLICT, "conflict");
        assert_eq!(won.1["version"]["restoredFromVersion"], source);
        assert_eq!(numbers(&h.world, h.asset).await, [1, 2, 3, 4]);
        assert_eq!(h.world.restore_audit(h.asset).await.len(), 1);
        h.world.finish().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_that_commits_before_trash_is_trashed_with_the_file() {
    let h = history(2, ROOMY).await;

    let trashed = trash(&h.world.owner, h.asset);
    let (restored, trashed) = in_order(&h.world, h.asset, restore_first_version(&h), trashed).await;

    expect(&restored, StatusCode::CREATED, "");
    expect(&trashed, StatusCode::OK, "");
    assert_eq!(h.world.ref_row(h.blobs[0]).await, (1_000, 0, 2));
    assert_eq!(h.world.ledger().await, (0, 1_700, 0));
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_that_waits_for_trash_is_refused() {
    let h = history(2, ROOMY).await;

    let trashed = trash(&h.world.owner, h.asset);
    let (trashed, restored) = in_order(&h.world, h.asset, trashed, restore_first_version(&h)).await;

    expect(&trashed, StatusCode::OK, "");
    expect(&restored, StatusCode::CONFLICT, "asset_trashed");
    assert_eq!(numbers(&h.world, h.asset).await, [1, 2]);
    assert_eq!(h.world.ref_row(h.blobs[0]).await, (1_000, 0, 1));
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_that_waits_for_a_purge_finds_no_file() {
    let h = history(2, ROOMY).await;
    let request = trash(&h.world.owner, h.asset);
    h.world.ok(request, StatusCode::OK).await;

    let purged = purge(&h.world.owner, h.asset);
    let (purged, restored) = in_order(&h.world, h.asset, purged, restore_first_version(&h)).await;

    expect(&purged, StatusCode::NO_CONTENT, "");
    expect(&restored, StatusCode::NOT_FOUND, "not_found");
    assert!(h.world.versions(h.asset).await.is_empty());
    assert_eq!(h.world.ledger().await, (0, 0, 0));
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_in_front_of_a_purge_is_refused_by_trash() {
    let h = history(2, ROOMY).await;
    let request = trash(&h.world.owner, h.asset);
    h.world.ok(request, StatusCode::OK).await;

    let purged = purge(&h.world.owner, h.asset);
    let (restored, purged) = in_order(&h.world, h.asset, restore_first_version(&h), purged).await;

    expect(&restored, StatusCode::CONFLICT, "asset_trashed");
    expect(&purged, StatusCode::NO_CONTENT, "");
    assert_eq!(h.world.ledger().await, (0, 0, 0));
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restored_file_purges_to_nothing() {
    let h = history(2, ROOMY).await;
    let trashed = trash(&h.world.owner, h.asset);
    let (restored, trashed) = in_order(&h.world, h.asset, restore_first_version(&h), trashed).await;
    expect(&restored, StatusCode::CREATED, "");
    expect(&trashed, StatusCode::OK, "");

    let request = purge(&h.world.owner, h.asset);
    h.world.ok(request, StatusCode::NO_CONTENT).await;

    assert_eq!(h.world.refs(h.blobs[0]).await, None);
    assert_eq!(h.world.ledger().await, (0, 0, 0));
    h.world.finish().await;
}

#[derive(Clone, Copy)]
enum Loss {
    GrantRemoved,
    RoleLowered,
}

impl Loss {
    fn request(self, h: &History) -> (Call, StatusCode) {
        let uri = format!("/v1/workspace/assets/{}/grants/{}", h.asset, h.grant);
        let owner = &h.world.owner;
        match self {
            Self::GrantRemoved => (call(owner, "DELETE", uri, None), StatusCode::NO_CONTENT),
            Self::RoleLowered => {
                let body = json!({ "role": "viewer" });
                (call(owner, "PATCH", uri, Some(body)), StatusCode::OK)
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_that_waits_for_lost_access_is_refused() {
    for (loss, status, code) in [
        (Loss::GrantRemoved, StatusCode::NOT_FOUND, "not_found"),
        (
            Loss::RoleLowered,
            StatusCode::FORBIDDEN,
            "permission_denied",
        ),
    ] {
        let h = history(2, ROOMY).await;
        let (change, changed) = loss.request(&h);

        let (lost, restored) = in_order(&h.world, h.asset, change, restore_first_version(&h)).await;

        expect(&lost, changed, "");
        expect(&restored, status, code);
        assert_eq!(numbers(&h.world, h.asset).await, [1, 2]);
        h.world.finish().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_that_commits_before_access_is_lost_stays() {
    for loss in [Loss::GrantRemoved, Loss::RoleLowered] {
        let h = history(2, ROOMY).await;
        let (change, changed) = loss.request(&h);

        let (restored, lost) = in_order(&h.world, h.asset, restore_first_version(&h), change).await;

        expect(&restored, StatusCode::CREATED, "");
        expect(&lost, changed, "");
        assert_eq!(numbers(&h.world, h.asset).await, [1, 2, 3]);
        h.world.finish().await;
    }
}

const DEACTIVATE: &str =
    "UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_editor_deactivated_while_the_restore_waits_is_denied() {
    let h = history(2, ROOMY).await;
    let holder = h.world.holding_asset(h.asset).await;
    let restored = h.world.spawn(restore_first_version(&h));
    h.world.queued(1, &restored).await;

    sqlx::query(DEACTIVATE)
        .bind(h.world.org)
        .bind(h.editor.id)
        .execute(&h.world.pool)
        .await
        .unwrap();
    release(holder).await;

    let restored = restored.await.unwrap();
    expect(&restored, StatusCode::FORBIDDEN, "permission_denied");
    assert_eq!(numbers(&h.world, h.asset).await, [1, 2]);
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_deactivation_waits_for_a_restore_that_already_judged_the_editor() {
    let h = history(2, ROOMY).await;
    // The restore stops at the ledger row, after its access rows.
    let holder = h.world.holding_storage().await;
    let restored = h.world.spawn(restore_first_version(&h));
    h.world.queued(1, &restored).await;

    let (pool, org, editor) = (h.world.pool.clone(), h.world.org, h.editor.id);
    let deactivated = tokio::spawn(async move {
        let query = sqlx::query(DEACTIVATE).bind(org).bind(editor);
        query.execute(&pool).await.unwrap().rows_affected()
    });
    h.world.queued(2, &deactivated).await;
    release(holder).await;

    expect(&restored.await.unwrap(), StatusCode::CREATED, "");
    assert_eq!(deactivated.await.unwrap(), 1);
    assert_eq!(numbers(&h.world, h.asset).await, [1, 2, 3]);
    h.world.finish().await;
}

/// A file at version 2 whose first version has a thumbnail.
struct Drawn {
    asset: Uuid,
    first: Uuid,
    blob: Uuid,
    thumbnail: Uuid,
    current: Uuid,
}

async fn drawn_first_version(world: &World) -> Drawn {
    let (asset, blob) = world.file(&jpeg(1)).await;
    let first = world.versions(asset).await[0].id;
    let drawn = put_thumbnail(&world.owner, asset, Some(first));
    world.ok(drawn, StatusCode::OK).await;
    let thumbnail = world.versions(asset).await[0].thumbnail_blob_id.unwrap();
    let (_, answer) = world.new_version(&world.owner, asset, &jpeg(2)).await;
    Drawn {
        asset,
        first,
        blob,
        thumbnail,
        current: id_of(&answer["version"]["id"]),
    }
}

/// `blob.reclaim` locks a blob and then its refs, so a restore must lock the old blob and
/// thumbnail before it touches the refs: the new row's foreign keys would lock them after.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_locks_the_old_blobs_before_their_refs() {
    let world = World::new(ROOMY).await;
    let Drawn {
        asset,
        first,
        blob,
        thumbnail,
        mut current,
    } = drawn_first_version(&world).await;

    for held in [blob, thumbnail] {
        let sql = "SELECT id FROM blobs WHERE id = $1 FOR UPDATE";
        let mut holder = world.holding(sql, held).await;
        let restored = world.spawn(restore(&world.owner, asset, first, current));
        world.queued(1, &restored).await;

        for refs in [blob, thumbnail] {
            let sql = "SELECT blob_id FROM workspace_blob_refs WHERE blob_id = $1 \
                       FOR KEY SHARE NOWAIT";
            release(world.holding(sql, refs).await).await;
        }
        sqlx::query("ROLLBACK").execute(&mut holder).await.unwrap();

        let (status, body) = restored.await.unwrap();
        assert_eq!(status, StatusCode::CREATED, "{body}");
        current = id_of(&body["version"]["id"]);
    }
    world.finish().await;
}

/// Ids follow the clock of the server that made them, so a thumbnail can sort before its file.
/// The two columns are swapped here to get that order, which leaves every reference count.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_locks_a_lower_thumbnail_before_the_file() {
    let world = World::new(ROOMY).await;
    let drawn = drawn_first_version(&world).await;
    let swap = "UPDATE workspace_file_versions \
                SET blob_id = thumbnail_blob_id, thumbnail_blob_id = blob_id WHERE id = $1";
    world.set(swap, drawn.first).await;
    let (file, thumbnail) = (drawn.thumbnail, drawn.blob);
    assert!(thumbnail < file, "{thumbnail} {file}");

    let sql = "SELECT id FROM blobs WHERE id = $1 FOR UPDATE";
    let mut holder = world.holding(sql, thumbnail).await;
    let request = restore(&world.owner, drawn.asset, drawn.first, drawn.current);
    let restored = world.spawn(request);
    world.queued(1, &restored).await;

    // Queued on the lower id, the restore must not hold the higher one yet.
    let sql = "SELECT id FROM blobs WHERE id = $1 FOR UPDATE NOWAIT";
    release(world.holding(sql, file).await).await;
    sqlx::query("ROLLBACK").execute(&mut holder).await.unwrap();

    let (status, body) = restored.await.unwrap();
    assert_eq!(status, StatusCode::CREATED, "{body}");
    world.finish().await;
}

/// What the age rule does to one version, on a connection that holds the file's row: the row
/// goes, its blob loses one reference and, with the last one, its bytes.
async fn delete_version(conn: &mut PgConnection, org: Uuid, version: Uuid, blob: Uuid) {
    sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(org)
        .execute(&mut *conn)
        .await
        .unwrap();
    let gone = sqlx::query("DELETE FROM workspace_file_versions WHERE id = $1")
        .bind(version)
        .execute(&mut *conn)
        .await
        .unwrap();
    assert_eq!(gone.rows_affected(), 1);
    let last: Option<i64> = sqlx::query_scalar(
        "DELETE FROM workspace_blob_refs \
         WHERE org_id = $1 AND blob_id = $2 AND live_ref_count = 1 AND trashed_ref_count = 0 \
         RETURNING size_bytes",
    )
    .bind(org)
    .bind(blob)
    .fetch_optional(&mut *conn)
    .await
    .unwrap();
    let (sql, amount) = match last {
        Some(size) => (
            "UPDATE workspace_org_storage SET active_blob_bytes = active_blob_bytes - $3 \
             WHERE org_id = $1 AND $2::uuid IS NOT NULL",
            size,
        ),
        None => (
            "UPDATE workspace_blob_refs SET live_ref_count = live_ref_count - $3 \
             WHERE org_id = $1 AND blob_id = $2",
            1,
        ),
    };
    let moved = sqlx::query(sql)
        .bind(org)
        .bind(blob)
        .bind(amount)
        .execute(&mut *conn)
        .await
        .unwrap();
    assert_eq!(moved.rows_affected(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_deleted_while_the_restore_waits_is_not_found() {
    let h = history(2, ROOMY).await;
    let mut holder = h.world.holding_asset(h.asset).await;
    let restored = h.world.spawn(restore_first_version(&h));
    h.world.queued(1, &restored).await;

    delete_version(&mut holder, h.world.org, h.versions[0], h.blobs[0]).await;
    release(holder).await;

    expect(&restored.await.unwrap(), StatusCode::NOT_FOUND, "not_found");
    assert_eq!(numbers(&h.world, h.asset).await, [2]);
    assert_eq!(h.world.refs(h.blobs[0]).await, None);
    assert_eq!(h.world.ledger().await, (700, 0, 0));
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_deleted_after_its_restore_leaves_the_blob_held() {
    let h = history(2, ROOMY).await;
    let holder = h.world.holding_asset(h.asset).await;
    let restored = h.world.spawn(restore_first_version(&h));
    h.world.queued(1, &restored).await;
    let mut deleter = h.world.pool.acquire().await.unwrap().detach();
    let (org, asset, version, blob) = (h.world.org, h.asset, h.versions[0], h.blobs[0]);
    let deleted = tokio::spawn(async move {
        sqlx::query("BEGIN").execute(&mut deleter).await.unwrap();
        sqlx::query("SELECT id FROM workspace_assets WHERE id = $1 FOR UPDATE")
            .bind(asset)
            .execute(&mut deleter)
            .await
            .unwrap();
        delete_version(&mut deleter, org, version, blob).await;
        release(deleter).await;
    });
    h.world.queued(2, &deleted).await;
    release(holder).await;

    expect(&restored.await.unwrap(), StatusCode::CREATED, "");
    deleted.await.unwrap();
    assert_eq!(numbers(&h.world, h.asset).await, [2, 3]);
    assert_eq!(h.world.ref_row(blob).await, (1_000, 1, 0));
    assert_eq!(h.world.ledger().await, (1_700, 0, 0));
    h.world.finish().await;
}
