//! "Keep forever" on one version: the limit of 200, the audit rows, `unpinned_at`, and everything a
//! pin leaves alone. The refusals are in the contract suite.

use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::history::{History, expect, history, list};
use crate::rows::release;
use crate::support::row_stamp;
use crate::thinning_support::{DriveFile, settle};
use crate::world::{Call, Person, ROOMY, World, call, filled};

pub fn pin(who: &Person, asset: Uuid, version: Uuid, is_pinned: bool) -> Call {
    let uri = format!("/v1/workspace/assets/{asset}/versions/{version}");
    call(who, "PATCH", uri, Some(json!({ "isPinned": is_pinned })))
}

/// A file of the owner with the versions 1 to `last`, written by plain SQL after the first, and a
/// ledger that agrees with them: (asset, the version ids by number).
pub async fn file_with_versions(world: &World, last: i32) -> (Uuid, Vec<Uuid>) {
    let (asset, _) = world.file(&filled(1, 100)).await;
    let file = DriveFile {
        org: world.org,
        owner: world.owner.id,
        asset,
    };
    file.many(&world.pool, 2..=last, "1 hour").await;
    settle(&world.pool, world.org).await;
    let ids = world
        .versions(asset)
        .await
        .iter()
        .map(|row| row.id)
        .collect();
    (asset, ids)
}

/// Pins the versions numbered `from` to `to` by plain SQL.
pub async fn pinned_by_sql(world: &World, asset: Uuid, from: i32, to: i32) {
    let done = sqlx::query(
        "UPDATE workspace_file_versions SET is_pinned = true \
         WHERE asset_id = $1 AND version_number BETWEEN $2 AND $3",
    )
    .bind(asset)
    .bind(from)
    .bind(to)
    .execute(&world.pool)
    .await
    .unwrap();
    assert_eq!(done.rows_affected(), u64::try_from(to - from + 1).unwrap());
}

pub async fn pinned_rows(world: &World, asset: Uuid) -> i64 {
    let sql = "SELECT count(*) FROM workspace_file_versions WHERE asset_id = $1 AND is_pinned";
    world.count(sql, asset).await
}

/// The transaction and `updated_at` of the organization's storage row, of each of its refs rows
/// and of the file.
async fn other_rows(world: &World, asset: Uuid) -> Vec<(String, String)> {
    sqlx::query_as(
        "SELECT xmin::text, updated_at::text FROM workspace_org_storage WHERE org_id = $1 \
         UNION ALL SELECT xmin::text, blob_id::text FROM workspace_blob_refs WHERE org_id = $1 \
         UNION ALL SELECT xmin::text, updated_at::text FROM workspace_assets WHERE id = $2 \
         ORDER BY 1, 2",
    )
    .bind(world.org)
    .bind(asset)
    .fetch_all(&world.pool)
    .await
    .unwrap()
}

async fn pinned(world: &World, who: &Person, asset: Uuid, version: Uuid, is_pinned: bool) -> Value {
    let request = pin(who, asset, version, is_pinned);
    world.ok(request, StatusCode::OK).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_200th_pin_is_accepted_and_the_201st_is_a_conflict() {
    let world = World::new(ROOMY).await;
    let (asset, ids) = file_with_versions(&world, 201).await;
    pinned_by_sql(&world, asset, 2, 200).await;
    let owner = &world.owner;

    let last = pinned(&world, owner, asset, ids[200], true).await;
    assert_eq!(last["pinnedCount"], 200);
    assert_eq!(last["pinLimit"], 200);

    let over = world.send(pin(owner, asset, ids[0], true)).await;
    expect(&over, StatusCode::CONFLICT, "conflict");
    assert_eq!(pinned_rows(&world, asset).await, 200);
    // The limit is about new pins: a version that is pinned already is asked for the same value.
    let same = pinned(&world, owner, asset, ids[200], true).await;
    assert_eq!(same["pinnedCount"], 200);

    let freed = pinned(&world, owner, asset, ids[200], false).await;
    assert_eq!(freed["pinnedCount"], 199);
    let again = pinned(&world, owner, asset, ids[0], true).await;
    assert_eq!(again["pinnedCount"], 200);
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pins_above_the_limit_can_still_be_taken_off() {
    let world = World::new(ROOMY).await;
    let (asset, ids) = file_with_versions(&world, 202).await;
    pinned_by_sql(&world, asset, 2, 202).await;
    let owner = &world.owner;

    let page = world
        .ok(list(owner, asset, "?limit=1"), StatusCode::OK)
        .await;
    assert_eq!(page["pinnedCount"], 201);
    let over = world.send(pin(owner, asset, ids[0], true)).await;
    expect(&over, StatusCode::CONFLICT, "conflict");

    let at_the_limit = pinned(&world, owner, asset, ids[1], false).await;
    assert_eq!(at_the_limit["pinnedCount"], 200);
    let over = world.send(pin(owner, asset, ids[1], true)).await;
    expect(&over, StatusCode::CONFLICT, "conflict");
    let below = pinned(&world, owner, asset, ids[2], false).await;
    assert_eq!(below["pinnedCount"], 199);
    let back = pinned(&world, owner, asset, ids[1], true).await;
    assert_eq!(back["pinnedCount"], 200);
    world.finish().await;
}

async fn pin_audit(world: &World, asset: Uuid) -> Vec<(Option<Uuid>, String, Value)> {
    sqlx::query_as(
        "SELECT actor_id, action, metadata FROM audit_logs \
         WHERE action IN ('workspace.file_version_pinned', 'workspace.file_version_unpinned') \
         AND object_type = 'asset' AND object_id = $1 ORDER BY created_at, id",
    )
    .bind(asset)
    .fetch_all(&world.pool)
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_change_writes_one_audit_row_and_the_same_value_none() {
    let History {
        world,
        asset,
        editor,
        versions,
        blobs,
        ..
    } = history(2, ROOMY).await;
    let owner = &world.owner;

    // It is not pinned, so this changes nothing.
    pinned(&world, owner, asset, versions[0], false).await;
    assert!(pin_audit(&world, asset).await.is_empty());

    pinned(&world, &editor, asset, versions[0], true).await;
    pinned(&world, owner, asset, versions[0], true).await;
    pinned(&world, owner, asset, versions[0], false).await;
    pinned(&world, &editor, asset, versions[0], false).await;

    let metadata = json!({ "versionNumber": 1, "blobId": blobs[0], "sizeBytes": 1_000 });
    assert_eq!(
        pin_audit(&world, asset).await,
        [
            (
                Some(editor.id),
                "workspace.file_version_pinned".to_owned(),
                metadata.clone()
            ),
            (
                Some(owner.id),
                "workspace.file_version_unpinned".to_owned(),
                metadata
            ),
        ]
    );
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pin_clears_unpinned_at_and_an_unpin_sets_it_by_the_database_clock() {
    let h = history(2, ROOMY).await;
    let (world, asset, first) = (&h.world, h.asset, h.versions[0]);
    let owner = &world.owner;
    // Superseded and last unpinned long ago, so only a new unpin keeps it for another day.
    let age = "UPDATE workspace_file_versions \
               SET superseded_at = now() - interval '60 days', \
                   unpinned_at = now() - interval '3 days' WHERE id = $1";
    world.set(age, first).await;
    let unset = "SELECT count(*) FROM workspace_file_versions \
                 WHERE id = $1 AND unpinned_at IS NULL";

    let kept = pinned(world, owner, asset, first, true).await;
    assert_eq!(world.count(unset, first).await, 1);
    assert_eq!(kept["version"]["keptUntil"], Value::Null);

    let before: String = sqlx::query_scalar("SELECT clock_timestamp()::text")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    let freed = pinned(world, owner, asset, first, false).await;
    let (now_set, a_day_later): (bool, String) = sqlx::query_as(
        "SELECT unpinned_at BETWEEN $2::timestamptz AND clock_timestamp(), \
             to_char((unpinned_at + interval '24 hours') AT TIME ZONE 'UTC', \
                 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM workspace_file_versions WHERE id = $1",
    )
    .bind(first)
    .bind(before)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert!(now_set);
    assert_eq!(freed["version"]["keptUntil"], a_day_later.as_str());
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_day_after_an_unpin_starts_when_it_happened_not_when_the_request_began() {
    let h = history(2, ROOMY).await;
    let (world, first) = (&h.world, h.versions[0]);
    pinned(world, &world.owner, h.asset, first, true).await;

    let holder = world.holding_asset(h.asset).await;
    let unpinning = world.spawn(pin(&world.owner, h.asset, first, false));
    world.queued(1, &unpinning).await;
    // The request's transaction has begun, and the unpin itself has not happened.
    let waiting: String = sqlx::query_scalar("SELECT clock_timestamp()::text")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    release(holder).await;

    expect(&unpinning.await.unwrap(), StatusCode::OK, "");
    let later: bool = sqlx::query_scalar(
        "SELECT unpinned_at > $2::timestamptz FROM workspace_file_versions WHERE id = $1",
    )
    .bind(first)
    .bind(waiting)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert!(later);
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pin_writes_the_version_row_and_no_other() {
    let h = history(2, ROOMY).await;
    let (world, asset, first) = (&h.world, h.asset, h.versions[0]);
    let others = other_rows(world, asset).await;
    assert_eq!(others.len(), 4);
    let current = row_stamp(&world.pool, h.versions[1]).await;
    let untouched = row_stamp(&world.pool, first).await;

    pinned(world, &world.owner, asset, first, false).await;
    assert_eq!(row_stamp(&world.pool, first).await, untouched);

    pinned(world, &world.owner, asset, first, true).await;
    let written = row_stamp(&world.pool, first).await;
    assert_ne!(written, untouched);
    pinned(world, &world.owner, asset, first, true).await;
    assert_eq!(row_stamp(&world.pool, first).await, written);
    pinned(world, &world.owner, asset, first, false).await;

    assert_eq!(other_rows(world, asset).await, others);
    assert_eq!(row_stamp(&world.pool, h.versions[1]).await, current);
    h.world.finish().await;
}

/// Every upload of the organization waits for its storage row, and a pin changes no number.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pin_and_an_unpin_do_not_wait_for_the_storage_row() {
    let h = history(2, ROOMY).await;
    let holder = h.world.holding_storage().await;

    pinned(&h.world, &h.world.owner, h.asset, h.versions[0], true).await;
    pinned(&h.world, &h.world.owner, h.asset, h.versions[0], false).await;

    release(holder).await;
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_of_another_file_is_not_found_and_a_viewer_is_denied() {
    let h = history(2, ROOMY).await;
    let (other, _) = h.world.file(&filled(9, 50)).await;
    let foreign = h.world.versions(other).await[0].id;

    let reply = h.world.send(pin(&h.editor, h.asset, foreign, true)).await;
    expect(&reply, StatusCode::NOT_FOUND, "not_found");
    assert_eq!(pinned_rows(&h.world, other).await, 0);

    let grant = format!("/v1/workspace/assets/{}/grants/{}", h.asset, h.grant);
    let body = json!({ "role": "viewer" });
    let lowered = call(&h.world.owner, "PATCH", grant, Some(body));
    h.world.ok(lowered, StatusCode::OK).await;
    let reply = h
        .world
        .send(pin(&h.editor, h.asset, h.versions[0], true))
        .await;
    expect(&reply, StatusCode::FORBIDDEN, "permission_denied");
    assert_eq!(pinned_rows(&h.world, h.asset).await, 0);
    h.world.finish().await;
}
