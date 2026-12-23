//! The restore of an older version: what the new version points at, what it costs, what it
//! refuses and its audit row. Each test ends with a recount of the ledger.

use axum::http::StatusCode;
use serde_json::json;
use uuid::Uuid;

use crate::history::{expect, history, restore};
use crate::rows::Row;
use crate::world::{ROOMY, World, id_of, jpeg, put_thumbnail};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_points_a_new_current_version_at_the_old_blob_and_thumbnail() {
    let world = World::new(ROOMY).await;
    let (asset, blob) = world.file(&jpeg(1)).await;
    let first = world.versions(asset).await[0].id;
    let drawn = put_thumbnail(&world.owner, asset, Some(first));
    world.ok(drawn, StatusCode::OK).await;
    let thumbnail = world.versions(asset).await[0].thumbnail_blob_id.unwrap();
    let (newer, answer) = world.new_version(&world.owner, asset, &jpeg(2)).await;
    let second = id_of(&answer["version"]["id"]);
    let ledger = world.ledger().await;
    let (file_ref, thumbnail_ref) = (world.ref_row(blob).await, world.ref_row(thumbnail).await);
    let newer_ref = world.ref_row(newer).await;

    let request = restore(&world.owner, asset, first, second);
    let body = world.ok(request, StatusCode::CREATED).await;

    let version = &body["version"];
    assert_eq!(version["versionNumber"], 3);
    assert_eq!(version["restoredFromVersion"], 1);
    assert_eq!(version["filename"], "first.bin");
    assert_eq!(version["isCurrent"], true);
    assert_eq!(version["hasThumbnail"], true);
    assert_eq!(body["asset"]["currentVersion"]["id"], version["id"]);
    let rows = world.versions(asset).await;
    assert_eq!(
        rows[2],
        Row {
            id: id_of(&version["id"]),
            version_number: 3,
            blob_id: blob,
            thumbnail_blob_id: Some(thumbnail),
            created_by: Some(world.owner.id),
        }
    );
    assert_eq!(world.current(asset).await, 3);
    // The same bytes under the same count: only the references grow.
    assert_eq!(world.ledger().await, ledger);
    let (size, live, trashed) = file_ref;
    assert_eq!(world.ref_row(blob).await, (size, live + 1, trashed));
    let (size, live, trashed) = thumbnail_ref;
    assert_eq!(world.ref_row(thumbnail).await, (size, live + 1, trashed));
    assert_eq!(world.ref_row(newer).await, newer_ref);
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_moves_the_files_updated_at() {
    let h = history(2, ROOMY).await;
    let updated_at = "SELECT count(*) FROM workspace_assets \
                      WHERE id = $1 AND updated_at > now() - interval '1 minute'";
    h.world
        .set(
            "UPDATE workspace_assets SET updated_at = now() - interval '1 day' WHERE id = $1",
            h.asset,
        )
        .await;
    assert_eq!(h.world.count(updated_at, h.asset).await, 0);

    let request = restore(&h.world.owner, h.asset, h.versions[0], h.versions[1]);
    h.world.ok(request, StatusCode::CREATED).await;

    assert_eq!(h.world.count(updated_at, h.asset).await, 1);
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_writes_one_audit_row_of_the_caller() {
    let h = history(2, ROOMY).await;
    let request = || restore(&h.editor, h.asset, h.versions[0], h.versions[1]);

    h.world.ok(request(), StatusCode::CREATED).await;
    // The same restore sent again after a lost answer.
    let again = h.world.send(request()).await;

    expect(&again, StatusCode::CONFLICT, "conflict");
    let metadata = json!({
        "versionNumber": 3,
        "blobId": h.blobs[0],
        "sizeBytes": 1_000,
        "restoredFromVersion": 1,
    });
    assert_eq!(
        h.world.restore_audit(h.asset).await,
        [(Some(h.editor.id), metadata)]
    );
    assert_eq!(h.world.versions(h.asset).await.len(), 3);
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_full_organization_still_restores() {
    // Exactly the bytes of the two versions.
    let h = history(2, 1_700).await;
    assert_eq!(h.world.ledger().await, (1_700, 0, 0));

    let request = restore(&h.world.owner, h.asset, h.versions[0], h.versions[1]);
    h.world.ok(request, StatusCode::CREATED).await;

    assert_eq!(h.world.ledger().await, (1_700, 0, 0));
    assert_eq!(h.world.ref_row(h.blobs[0]).await, (1_000, 2, 0));
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restored_version_is_not_pinned() {
    let h = history(2, ROOMY).await;
    h.world
        .set(
            "UPDATE workspace_file_versions SET is_pinned = true WHERE id = $1",
            h.versions[0],
        )
        .await;

    let request = restore(&h.world.owner, h.asset, h.versions[0], h.versions[1]);
    let body = h.world.ok(request, StatusCode::CREATED).await;

    assert_eq!(body["version"]["isPinned"], false);
    let pinned = "SELECT count(*) FROM workspace_file_versions WHERE asset_id = $1 AND is_pinned";
    assert_eq!(h.world.count(pinned, h.asset).await, 1);
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_current_version_and_a_stale_expectation_are_conflicts() {
    let h = history(3, ROOMY).await;
    let [first, second, third] = [h.versions[0], h.versions[1], h.versions[2]];
    let before = (h.world.versions(h.asset).await, h.world.ledger().await);

    for (version, expected) in [
        (third, third),
        (first, second),
        (first, first),
        (first, Uuid::now_v7()),
    ] {
        let reply = h
            .world
            .send(restore(&h.world.owner, h.asset, version, expected))
            .await;
        expect(&reply, StatusCode::CONFLICT, "conflict");
    }

    assert_eq!(
        (h.world.versions(h.asset).await, h.world.ledger().await),
        before
    );
    assert!(h.world.restore_audit(h.asset).await.is_empty());
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_of_another_file_is_not_found_before_any_conflict() {
    let h = history(2, ROOMY).await;
    let (other, _) = h.world.file(&jpeg(1)).await;
    let foreign = h.world.versions(other).await[0].id;
    let before = (h.world.versions(h.asset).await, h.world.ledger().await);

    for version in [foreign, Uuid::now_v7()] {
        for expected in [h.versions[1], Uuid::now_v7()] {
            let reply = h
                .world
                .send(restore(&h.world.owner, h.asset, version, expected))
                .await;
            expect(&reply, StatusCode::NOT_FOUND, "not_found");
        }
    }

    assert_eq!(
        (h.world.versions(h.asset).await, h.world.ledger().await),
        before
    );
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewer_may_not_restore_and_a_stranger_sees_nothing() {
    let h = history(2, ROOMY).await;
    let viewer = h.world.member("viewer@acme.test").await;
    h.world.grant(h.asset, &viewer, "viewer").await;
    let stranger = h.world.member("stranger@acme.test").await;

    for (who, status, code) in [
        (&viewer, StatusCode::FORBIDDEN, "permission_denied"),
        (&stranger, StatusCode::NOT_FOUND, "not_found"),
    ] {
        let request = restore(who, h.asset, h.versions[0], h.versions[1]);
        expect(&h.world.send(request).await, status, code);
    }

    assert_eq!(h.world.versions(h.asset).await.len(), 2);
    h.world.finish().await;
}
