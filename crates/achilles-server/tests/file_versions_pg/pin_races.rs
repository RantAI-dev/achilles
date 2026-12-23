//! A pin racing other pins, the deletion pass, a new upload, a restore, Trash, purge and a loss of
//! access. The order is forced with a held row and seen in `pg_locks`. Each test ends with a recount
//! of the ledger.

use std::time::{Duration, Instant};

use axum::http::StatusCode;
use serde_json::json;
use sqlx::{Connection, PgConnection};
use uuid::Uuid;

use crate::history::{History, expect, history, in_order, restore};
use crate::pins::{file_with_versions, pin, pinned_by_sql, pinned_rows};
use crate::rows::release;
use crate::thinning_support::{report, superseded, thin, unpinned};
use crate::world::{Call, ROOMY, World, call, filled, post_version, purge, trash};

/// Returns once at least `waiters` backends of this database wait for a lock. It asks on a
/// connection of its own, because the requests it counts hold the whole pool.
async fn waiting(world: &World, waiters: i64) {
    let options = (*world.pool.connect_options()).clone();
    let mut watcher = PgConnection::connect_with(&options).await.unwrap();
    let sql = "SELECT count(DISTINCT l.pid) FROM pg_locks l \
               JOIN pg_stat_activity a ON a.pid = l.pid \
               WHERE NOT l.granted AND a.datname = current_database()";
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        let now: i64 = sqlx::query_scalar(sql)
            .fetch_one(&mut watcher)
            .await
            .unwrap();
        if now >= waiters {
            return;
        }
        assert!(Instant::now() < deadline, "{now} of {waiters} waiting");
        tokio::task::yield_now().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn twenty_pins_at_once_on_a_file_with_195_end_at_exactly_200() {
    let world = World::new(ROOMY).await;
    let (asset, ids) = file_with_versions(&world, 216).await;
    pinned_by_sql(&world, asset, 2, 196).await;
    assert_eq!(pinned_rows(&world, asset).await, 195);

    let holder = world.holding_asset(asset).await;
    // The versions 197 to 216, none of them pinned.
    let pins: Vec<_> = ids[196..]
        .iter()
        .map(|id| world.spawn(pin(&world.owner, asset, *id, true)))
        .collect();
    // As many as the pool lets queue on the file's row; the others wait for a connection.
    waiting(&world, 8).await;
    release(holder).await;

    let mut counts = Vec::new();
    let mut refused = 0;
    for request in pins {
        let reply = request.await.unwrap();
        if reply.0 == StatusCode::OK {
            counts.push(reply.1["pinnedCount"].as_i64().unwrap());
        } else {
            expect(&reply, StatusCode::CONFLICT, "conflict");
            refused += 1;
        }
    }
    counts.sort_unstable();
    assert_eq!(counts, [196, 197, 198, 199, 200]);
    assert_eq!(refused, 15);
    assert_eq!(pinned_rows(&world, asset).await, 200);
    world.finish().await;
}

/// A file at version 3 whose versions 1 and 2 are old enough for the pass.
async fn two_expired() -> History {
    let h = history(3, ROOMY).await;
    for version in &h.versions[..2] {
        superseded(&h.world.pool, *version, "40 days").await;
    }
    h
}

async fn numbers(world: &World, asset: Uuid) -> Vec<i32> {
    let rows = world.versions(asset).await;
    rows.iter().map(|row| row.version_number).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_pinned_in_front_of_the_pass_survives_it() {
    let h = two_expired().await;
    let holder = h.world.holding_asset(h.asset).await;
    let pinning = h.world.spawn(pin(&h.editor, h.asset, h.versions[0], true));
    h.world.queued(1, &pinning).await;
    let pool = h.world.pool.clone();
    let passing = tokio::spawn(async move { thin(&pool).await });
    h.world.queued(2, &passing).await;
    release(holder).await;

    expect(&pinning.await.unwrap(), StatusCode::OK, "");
    assert_eq!(passing.await.unwrap(), report(1, 1));
    assert_eq!(numbers(&h.world, h.asset).await, [1, 3]);
    assert_eq!(h.world.refs(h.blobs[0]).await, Some((1, 0)));
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pin_behind_the_pass_finds_no_version() {
    let h = two_expired().await;
    let holder = h.world.holding_asset(h.asset).await;
    let pool = h.world.pool.clone();
    let passing = tokio::spawn(async move { thin(&pool).await });
    h.world.queued(1, &passing).await;
    let pinning = h.world.spawn(pin(&h.editor, h.asset, h.versions[0], true));
    h.world.queued(2, &pinning).await;
    release(holder).await;

    assert_eq!(passing.await.unwrap(), report(1, 2));
    expect(&pinning.await.unwrap(), StatusCode::NOT_FOUND, "not_found");
    assert_eq!(numbers(&h.world, h.asset).await, [3]);
    h.world.finish().await;
}

/// Version 1 pinned and old enough, version 2 old enough, version 3 current.
async fn one_pinned_and_one_expired() -> History {
    let h = two_expired().await;
    let request = pin(&h.world.owner, h.asset, h.versions[0], true);
    h.world.ok(request, StatusCode::OK).await;
    h
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_unpinned_in_front_of_the_pass_has_another_day() {
    let h = one_pinned_and_one_expired().await;
    let holder = h.world.holding_asset(h.asset).await;
    let unpinning = h.world.spawn(pin(&h.editor, h.asset, h.versions[0], false));
    h.world.queued(1, &unpinning).await;
    let pool = h.world.pool.clone();
    let passing = tokio::spawn(async move { thin(&pool).await });
    h.world.queued(2, &passing).await;
    release(holder).await;

    expect(&unpinning.await.unwrap(), StatusCode::OK, "");
    assert_eq!(passing.await.unwrap(), report(1, 1));
    assert_eq!(numbers(&h.world, h.asset).await, [1, 3]);
    assert_eq!(thin(&h.world.pool).await, report(0, 0));
    // The day ends, and the version goes like any other.
    unpinned(&h.world.pool, h.versions[0], "25 hours").await;
    assert_eq!(thin(&h.world.pool).await, report(1, 1));
    assert_eq!(numbers(&h.world, h.asset).await, [3]);
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unpin_behind_the_pass_keeps_the_version_it_did_not_choose() {
    let h = one_pinned_and_one_expired().await;
    let holder = h.world.holding_asset(h.asset).await;
    let pool = h.world.pool.clone();
    let passing = tokio::spawn(async move { thin(&pool).await });
    h.world.queued(1, &passing).await;
    let unpinning = h.world.spawn(pin(&h.editor, h.asset, h.versions[0], false));
    h.world.queued(2, &unpinning).await;
    release(holder).await;

    assert_eq!(passing.await.unwrap(), report(1, 1));
    expect(&unpinning.await.unwrap(), StatusCode::OK, "");
    assert_eq!(numbers(&h.world, h.asset).await, [1, 3]);
    assert_eq!(thin(&h.world.pool).await, report(0, 0));
    h.world.finish().await;
}

/// The editor's pin of version 2, the current one of a file at version 2.
fn pin_current(h: &History) -> Call {
    pin(&h.editor, h.asset, h.versions[1], true)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pin_and_a_new_upload_both_end_well_in_either_order() {
    for pin_first in [true, false] {
        let h = history(2, ROOMY).await;
        let upload = h
            .world
            .ready(&h.world.owner, h.asset, &filled(3, 300))
            .await;
        let post = post_version(&h.world.owner, h.asset, upload);

        let (pinned, posted) = if pin_first {
            in_order(&h.world, h.asset, pin_current(&h), post).await
        } else {
            let (posted, pinned) = in_order(&h.world, h.asset, post, pin_current(&h)).await;
            (pinned, posted)
        };

        expect(&pinned, StatusCode::OK, "");
        expect(&posted, StatusCode::CREATED, "");
        // The answer is the version as the pin found it.
        assert_eq!(pinned.1["version"]["isCurrent"], pin_first);
        assert_eq!(posted.1["version"]["isPinned"], false);
        assert_eq!(numbers(&h.world, h.asset).await, [1, 2, 3]);
        assert_eq!(pinned_rows(&h.world, h.asset).await, 1);
        h.world.finish().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pin_of_the_version_a_restore_copies_stays_on_that_version_only() {
    for pin_first in [true, false] {
        let h = history(2, ROOMY).await;
        let first = pin(&h.editor, h.asset, h.versions[0], true);
        let copy = restore(&h.world.owner, h.asset, h.versions[0], h.versions[1]);

        let (pinned, restored) = if pin_first {
            in_order(&h.world, h.asset, first, copy).await
        } else {
            let (restored, pinned) = in_order(&h.world, h.asset, copy, first).await;
            (pinned, restored)
        };

        expect(&pinned, StatusCode::OK, "");
        expect(&restored, StatusCode::CREATED, "");
        assert_eq!(restored.1["version"]["isPinned"], false);
        assert_eq!(pinned.1["pinnedCount"], 1);
        assert_eq!(pinned_rows(&h.world, h.asset).await, 1);
        h.world.finish().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pin_that_commits_before_trash_stays_and_one_that_waits_for_it_is_refused() {
    let h = history(2, ROOMY).await;
    let trashed = trash(&h.world.owner, h.asset);
    let (pinned, trashed) = in_order(
        &h.world,
        h.asset,
        pin(&h.editor, h.asset, h.versions[0], true),
        trashed,
    )
    .await;
    expect(&pinned, StatusCode::OK, "");
    expect(&trashed, StatusCode::OK, "");
    assert_eq!(pinned_rows(&h.world, h.asset).await, 1);
    h.world.finish().await;

    let h = history(2, ROOMY).await;
    let trashed = trash(&h.world.owner, h.asset);
    let (trashed, pinned) = in_order(
        &h.world,
        h.asset,
        trashed,
        pin(&h.editor, h.asset, h.versions[0], true),
    )
    .await;
    expect(&trashed, StatusCode::OK, "");
    expect(&pinned, StatusCode::CONFLICT, "asset_trashed");
    assert_eq!(pinned_rows(&h.world, h.asset).await, 0);
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pin_that_waits_for_a_purge_finds_no_file_and_one_in_front_is_refused_by_trash() {
    for purge_first in [true, false] {
        let h = history(2, ROOMY).await;
        let request = trash(&h.world.owner, h.asset);
        h.world.ok(request, StatusCode::OK).await;
        let purged = purge(&h.world.owner, h.asset);
        let pinning = pin(&h.editor, h.asset, h.versions[0], true);

        if purge_first {
            let (purged, pinned) = in_order(&h.world, h.asset, purged, pinning).await;
            expect(&purged, StatusCode::NO_CONTENT, "");
            expect(&pinned, StatusCode::NOT_FOUND, "not_found");
        } else {
            let (pinned, purged) = in_order(&h.world, h.asset, pinning, purged).await;
            expect(&pinned, StatusCode::CONFLICT, "asset_trashed");
            expect(&purged, StatusCode::NO_CONTENT, "");
        }
        assert!(h.world.versions(h.asset).await.is_empty());
        h.world.finish().await;
    }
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
async fn a_pin_that_waits_for_lost_access_is_refused_and_one_in_front_stays() {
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
        let pinning = pin(&h.editor, h.asset, h.versions[0], true);
        let (lost, pinned) = in_order(&h.world, h.asset, change, pinning).await;
        expect(&lost, changed, "");
        expect(&pinned, status, code);
        assert_eq!(pinned_rows(&h.world, h.asset).await, 0);
        h.world.finish().await;

        let h = history(2, ROOMY).await;
        let (change, changed) = loss.request(&h);
        let pinning = pin(&h.editor, h.asset, h.versions[0], true);
        let (pinned, lost) = in_order(&h.world, h.asset, pinning, change).await;
        expect(&pinned, StatusCode::OK, "");
        expect(&lost, changed, "");
        assert_eq!(pinned_rows(&h.world, h.asset).await, 1);
        h.world.finish().await;
    }
}

const DEACTIVATE: &str =
    "UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_editor_deactivated_while_the_pin_waits_is_denied() {
    let h = history(2, ROOMY).await;
    let holder = h.world.holding_asset(h.asset).await;
    let pinning = h.world.spawn(pin_current(&h));
    h.world.queued(1, &pinning).await;

    sqlx::query(DEACTIVATE)
        .bind(h.world.org)
        .bind(h.editor.id)
        .execute(&h.world.pool)
        .await
        .unwrap();
    release(holder).await;

    let pinned = pinning.await.unwrap();
    expect(&pinned, StatusCode::FORBIDDEN, "permission_denied");
    assert_eq!(pinned_rows(&h.world, h.asset).await, 0);
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_deactivation_waits_for_a_pin_that_already_judged_the_editor() {
    let h = history(2, ROOMY).await;
    // The pin stops at the version row, after its access rows.
    let sql = "SELECT id FROM workspace_file_versions WHERE id = $1 FOR UPDATE";
    let holder = h.world.holding(sql, h.versions[1]).await;
    let pinning = h.world.spawn(pin_current(&h));
    h.world.queued(1, &pinning).await;

    let (pool, org, editor) = (h.world.pool.clone(), h.world.org, h.editor.id);
    let deactivated = tokio::spawn(async move {
        let query = sqlx::query(DEACTIVATE).bind(org).bind(editor);
        query.execute(&pool).await.unwrap().rows_affected()
    });
    h.world.queued(2, &deactivated).await;
    release(holder).await;

    expect(&pinning.await.unwrap(), StatusCode::OK, "");
    assert_eq!(deactivated.await.unwrap(), 1);
    assert_eq!(pinned_rows(&h.world, h.asset).await, 1);
    h.world.finish().await;
}
