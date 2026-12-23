//! A new version of a Drive file over the real routes: the quota and the reservation, bytes the
//! file already holds, blobs somebody already uses, and the audit row. Each test ends with a
//! recount of the ledger.

use achilles_workspace::storage::prune_expired_committed;
use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::world::{ROOMY, World, call, error_code, filled, id_of, post_version, start_version};

/// The version id and number of a `{asset, version}` answer.
fn version_of(answer: &Value) -> (Uuid, i64) {
    let version = &answer["version"];
    (
        id_of(&version["id"]),
        version["versionNumber"].as_i64().unwrap(),
    )
}

/// The POST is refused with `status` and `code`, and nothing about the file or the ledger moves.
async fn refused(world: &World, asset: Uuid, blob: Uuid, status: StatusCode, code: &str) {
    let before = (world.versions(asset).await, world.ledger().await);
    let held = world.reservations(blob).await;

    let (got, body) = world.send(post_version(&world.owner, asset, blob)).await;

    assert_eq!((got, error_code(&body)), (status, code), "{body}");
    assert_eq!((world.versions(asset).await, world.ledger().await), before);
    assert_eq!(world.reservations(blob).await, held);
}

async fn expire_reservations(world: &World) {
    sqlx::query(
        "UPDATE workspace_upload_reservations SET expires_at = now() - interval '1 minute' \
         WHERE org_id = $1",
    )
    .bind(world.org)
    .execute(&world.pool)
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn upload_start_without_room_reserves_nothing_and_expired_reservations_are_pruned() {
    let world = World::new(3_000).await;
    let (asset, _) = world.file(&filled(1, 1_000)).await;
    world.file(&filled(2, 1_500)).await;
    let before = world.versions(asset).await;

    let request = start_version(&world.owner, asset, &filled(3, 600));
    let (status, body) = world.send(request).await;
    assert_eq!(
        (status, error_code(&body)),
        (StatusCode::CONFLICT, "workspace_storage_limit_reached")
    );
    assert_eq!(world.ledger().await, (2_500, 0, 0));
    assert_eq!(world.versions(asset).await, before);
    assert_eq!(world.current(asset).await, 1);

    // An upload that fits takes the room; once its reservation expired, the next one fits again.
    for tag in [4, 5] {
        let request = start_version(&world.owner, asset, &filled(tag, 400));
        world.ok(request, StatusCode::CREATED).await;
        assert_eq!(world.ledger().await, (2_500, 0, 400));
        expire_reservations(&world).await;
    }
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_a_reservation_the_post_judges_the_quota_and_same_bytes_are_never_refused() {
    let world = World::new(3_000).await;
    let first = filled(1, 1_000);
    let (asset, _) = world.file(&first).await;
    let other = world.ready(&world.owner, asset, &filled(2, 1_000)).await;
    let same = world.ready(&world.owner, asset, &first).await;
    expire_reservations(&world).await;
    prune_expired_committed(&world.pool, world.org)
        .await
        .unwrap();
    assert_eq!(
        world.reservations(other).await + world.reservations(same).await,
        0
    );
    // The organization is now exactly full.
    world.file(&filled(3, 2_000)).await;
    assert_eq!(world.ledger().await, (3_000, 0, 0));

    let status = StatusCode::CONFLICT;
    refused(
        &world,
        asset,
        other,
        status,
        "workspace_storage_limit_reached",
    )
    .await;

    let request = post_version(&world.owner, asset, same);
    let answer = world.ok(request, StatusCode::CREATED).await;
    assert_eq!(version_of(&answer).1, 2);
    assert_eq!(world.ledger().await, (3_000, 0, 0));
    assert_eq!(world.current(asset).await, 2);
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_reservation_of_a_new_version_is_consumed_exactly_once() {
    let world = World::new(ROOMY).await;
    let (asset, first) = world.file(&filled(1, 1_000)).await;
    let blob = world.ready(&world.owner, asset, &filled(2, 700)).await;
    let waiting = world.ready(&world.owner, asset, &filled(3, 300)).await;
    assert_eq!(world.ledger().await, (1_000, 0, 1_000));

    let request = post_version(&world.owner, asset, blob);
    let answer = world.ok(request, StatusCode::CREATED).await;

    assert_eq!(world.ledger().await, (1_700, 0, 300));
    assert_eq!(world.reservations(blob).await, 0);
    assert_eq!(world.reservations(waiting).await, 1);
    assert_eq!(world.refs(blob).await, Some((1, 0)));
    assert_eq!(world.refs(first).await, Some((1, 0)));
    assert_eq!(world.reclaim_jobs(blob).await, 0);

    let request = post_version(&world.owner, asset, blob);
    let again = world.ok(request, StatusCode::OK).await;
    assert_eq!(version_of(&again), version_of(&answer));
    assert_eq!(world.ledger().await, (1_700, 0, 300));
    assert_eq!(world.refs(blob).await, Some((1, 0)));
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shared_bytes_release_the_reservation_and_the_uploaded_blob_is_reclaimed_once() {
    let world = World::new(ROOMY).await;
    let bytes = filled(1, 1_000);
    let (asset, older) = world.file(&bytes).await;

    let (uploaded, answer) = world.new_version(&world.owner, asset, &bytes).await;

    assert_eq!(world.ledger().await, (1_000, 0, 0));
    assert_eq!(world.reservations(uploaded).await, 0);
    assert_eq!(world.refs(uploaded).await, None);
    assert_eq!(world.refs(older).await, Some((2, 0)));
    let blobs: Vec<Uuid> = world
        .versions(asset)
        .await
        .iter()
        .map(|v| v.blob_id)
        .collect();
    assert_eq!(blobs, [older, older]);
    assert_eq!(world.reclaim_jobs(uploaded).await, 1);
    assert_eq!(world.reclaim_jobs(older).await, 0);

    let request = post_version(&world.owner, asset, uploaded);
    let again = world.ok(request, StatusCode::OK).await;
    assert_eq!(version_of(&again), version_of(&answer));
    assert_eq!(world.reclaim_jobs(uploaded).await, 1);

    world.run_reclaims().await;

    assert_eq!(world.blob_rows(uploaded).await, 0);
    assert_eq!(world.blob_rows(older).await, 1);
    // The retry still finds its version after the uploaded blob is gone.
    let request = post_version(&world.owner, asset, uploaded);
    let late = world.ok(request, StatusCode::OK).await;
    assert_eq!(version_of(&late), version_of(&answer));
    assert_eq!(world.versions(asset).await.len(), 2);
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_shared_upload_attached_to_another_file_is_counted_there_and_survives_its_job() {
    let world = World::new(ROOMY).await;
    let bytes = filled(1, 1_000);
    let (asset, _) = world.file(&bytes).await;
    let (uploaded, _) = world.new_version(&world.owner, asset, &bytes).await;
    assert_eq!(world.reclaim_jobs(uploaded).await, 1);

    let other = world.attach(&world.owner, uploaded).await;
    world.run_reclaims().await;

    assert_eq!(world.blob_rows(uploaded).await, 1);
    assert_eq!(world.refs(uploaded).await, Some((1, 0)));
    assert_eq!(world.versions(other).await[0].blob_id, uploaded);
    assert_eq!(world.ledger().await, (2_000, 0, 0));
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_blob_with_a_running_office_import_is_refused_and_keeps_its_reservation() {
    let world = World::new(ROOMY).await;
    let (asset, _) = world.file(&filled(1, 1_000)).await;
    let blob = world.ready(&world.owner, asset, &filled(2, 700)).await;
    let job = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO office_import_jobs (id, org_id, created_by, source_blob_id, format, status, \
         request_id, claim_id, lease_expires_at, active_source_blob_id) \
         VALUES ($1, $2, $3, $4, 'docx', 'running', 'versions-test', $5, \
         now() + interval '5 minutes', $4)",
    )
    .bind(job)
    .bind(world.org)
    .bind(world.owner.id)
    .bind(blob)
    .bind(Uuid::now_v7())
    .execute(&world.pool)
    .await
    .unwrap();

    refused(&world, asset, blob, StatusCode::CONFLICT, "conflict").await;
    assert_eq!(world.reservations(blob).await, 1);

    sqlx::query("DELETE FROM office_import_jobs WHERE id = $1")
        .bind(job)
        .execute(&world.pool)
        .await
        .unwrap();
    let request = post_version(&world.owner, asset, blob);
    world.ok(request, StatusCode::CREATED).await;
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_blob_attached_to_a_chat_message_is_refused() {
    let world = World::new(ROOMY).await;
    let (asset, _) = world.file(&filled(1, 1_000)).await;
    let blob = world.ready(&world.owner, asset, &filled(2, 700)).await;
    world.attach_to_chat(blob).await;
    // The blob left nothing behind that a later POST could mistake for a free upload.
    let spare = world.ready(&world.owner, asset, &filled(3, 300)).await;

    refused(&world, asset, blob, StatusCode::CONFLICT, "conflict").await;
    assert_eq!(world.blob_rows(blob).await, 1);

    let request = post_version(&world.owner, asset, spare);
    world.ok(request, StatusCode::CREATED).await;
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn another_persons_blob_that_made_a_version_of_this_file_is_not_found() {
    let world = World::new(ROOMY).await;
    let bytes = filled(1, 1_000);
    let (asset, _) = world.file(&bytes).await;
    let editor = world.member("editor@acme.test").await;
    world.grant(asset, &editor, "editor").await;
    let (own_bytes, _) = world.new_version(&editor, asset, &filled(2, 700)).await;
    let (shared, _) = world.new_version(&editor, asset, &bytes).await;

    for blob in [own_bytes, shared] {
        refused(&world, asset, blob, StatusCode::NOT_FOUND, "not_found").await;
        let request = post_version(&editor, asset, blob);
        world.ok(request, StatusCode::OK).await;
    }
    assert_eq!(world.versions(asset).await.len(), 3);
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_version_writes_one_audit_row_however_often_it_is_posted() {
    let world = World::new(ROOMY).await;
    let (asset, _) = world.file(&filled(1, 1_000)).await;
    let editor = world.member("editor@acme.test").await;
    world.grant(asset, &editor, "editor").await;

    let (blob, _) = world.new_version(&editor, asset, &filled(2, 700)).await;
    for _ in 0..2 {
        let request = post_version(&editor, asset, blob);
        world.ok(request, StatusCode::OK).await;
    }

    let rows = world.version_audit(asset).await;
    assert_eq!(rows.len(), 2);
    let expected = json!({ "versionNumber": 2, "blobId": blob, "sizeBytes": 700 });
    assert_eq!(rows[1], (Some(editor.id), expected));
    let read = call(
        &world.owner,
        "GET",
        format!("/v1/workspace/assets/{asset}"),
        None,
    );
    let current = world.ok(read, StatusCode::OK).await["currentVersion"].clone();
    assert_eq!(current["versionNumber"], 2);
    assert_eq!(world.versions(asset).await[1].created_by, Some(editor.id));
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_post_prunes_an_expired_reservation_that_holds_the_last_room() {
    let world = World::new(3_000).await;
    let (asset, _) = world.file(&filled(1, 1_000)).await;
    let mine = world.ready(&world.owner, asset, &filled(2, 1_000)).await;
    expire_reservations(&world).await;
    prune_expired_committed(&world.pool, world.org)
        .await
        .unwrap();
    // Another upload takes the rest, expires, and nobody prunes it.
    let stale = world.ready(&world.owner, asset, &filled(3, 2_000)).await;
    expire_reservations(&world).await;
    assert_eq!(world.ledger().await, (1_000, 0, 2_000));
    assert_eq!(world.reservations(mine).await, 0);

    let request = post_version(&world.owner, asset, mine);
    let answer = world.ok(request, StatusCode::CREATED).await;

    assert_eq!(version_of(&answer).1, 2);
    assert_eq!(world.reservations(stale).await, 0);
    assert_eq!(world.ledger().await, (2_000, 0, 0));
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_same_bytes_in_another_file_are_not_shared() {
    let world = World::new(ROOMY).await;
    let bytes = filled(2, 700);
    let (asset, _) = world.file(&filled(1, 1_000)).await;
    let (_, theirs) = world.file(&bytes).await;

    let (uploaded, _) = world.new_version(&world.owner, asset, &bytes).await;

    assert_eq!(world.versions(asset).await[1].blob_id, uploaded);
    assert_eq!(world.refs(uploaded).await, Some((1, 0)));
    assert_eq!(world.refs(theirs).await, Some((1, 0)));
    assert_eq!(world.reclaim_jobs(uploaded).await, 0);
    assert_eq!(world.ledger().await, (2_400, 0, 0));
    world.finish().await;
}
