//! The pictures of an imported file: stored, registered and pinned with the new asset, or given
//! back.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use achilles_blobs::{
    BLOB_DELETE_OBJECT_JOB, BLOB_RECLAIM_JOB, BlobQuotaGuard,
    register_job_handlers_with_quota_guard,
};
use achilles_core::asset_kind::AssetKind;
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_office::OfficeImportJobView;
use achilles_server::office::OfficeImports;
use achilles_workspace::WorkspaceCaller;
use achilles_workspace::files::images::ImageSize;
use achilles_workspace::storage::{lock_org_storage, reconcile_org, used_bytes};
use axum::http::StatusCode;
use serde_json::json;
use uuid::Uuid;

use super::fakes::Deck;
use super::support::{LIMIT, Person, World, XLSX, deck_service, guard, id_of};

const MIB: usize = 1024 * 1024;
const BIG: u64 = 300 * 1024 * 1024;

/// A PNG header of the given sides, filled up to `len` bytes.
fn png(width: u32, height: u32, len: usize) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    bytes.extend_from_slice(&width.to_be_bytes());
    bytes.extend_from_slice(&height.to_be_bytes());
    bytes.extend_from_slice(&[8, 2, 0, 0, 0]);
    bytes.resize(len.max(bytes.len()), 0);
    bytes
}

fn gif(width: u16, height: u16) -> Vec<u8> {
    let mut bytes = b"GIF89a".to_vec();
    bytes.extend_from_slice(&width.to_le_bytes());
    bytes.extend_from_slice(&height.to_le_bytes());
    bytes.resize(32, 0);
    bytes
}

fn jpeg(width: u16, height: u16) -> Vec<u8> {
    let mut bytes = vec![0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08];
    bytes.extend_from_slice(&height.to_be_bytes());
    bytes.extend_from_slice(&width.to_be_bytes());
    bytes.resize(32, 0);
    bytes
}

fn webp(width: u16, height: u16) -> Vec<u8> {
    let mut bytes = b"RIFF\x18\0\0\0WEBPVP8 \x0c\0\0\0\0\0\0\x9d\x01\x2a".to_vec();
    bytes.extend_from_slice(&width.to_le_bytes());
    bytes.extend_from_slice(&height.to_le_bytes());
    bytes.resize(32, 0);
    bytes
}

async fn queue(world: &World, who: &Person, space: Option<Uuid>) -> (Uuid, Uuid) {
    let source = world.upload(who, "Quarterly review.pptx", XLSX).await;
    let body = json!({ "blobId": source, "format": "pptx", "spaceId": space });
    let (status, job) = world.start(who, body).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{job}");
    (id_of(&job), source)
}

async fn run(world: &World) -> OfficeImportJobView {
    world.imports.clone().run_next().await.unwrap().unwrap()
}

/// An import of the deck into My Drive that succeeds, with its asset and picture ids.
async fn imported(world: &World, deck: &Deck) -> (Uuid, Vec<Uuid>) {
    queue(world, &world.owner, None).await;
    let view = run(world).await;
    assert_eq!(view.status.as_str(), "succeeded", "{view:?}");
    (view.result_asset_id.unwrap(), deck.last_named())
}

async fn failure(world: &World, job: Uuid) -> (String, Option<String>) {
    sqlx::query_as("SELECT status, error_code FROM office_import_jobs WHERE id = $1")
        .bind(job)
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

async fn has_row(world: &World, blob: Uuid) -> bool {
    world
        .count("SELECT count(*) FROM blobs WHERE id = $1", blob)
        .await
        == 1
}

fn has_object(world: &World, blob: Uuid) -> bool {
    let objects = world.store.objects.lock().unwrap();
    objects.keys().any(|key| key.contains(&blob.to_string()))
}

async fn registrations(world: &World, blob: Uuid) -> i64 {
    world
        .count(
            "SELECT count(*) FROM workspace_asset_images WHERE blob_id = $1",
            blob,
        )
        .await
}

async fn pins(world: &World, blob: Uuid) -> i64 {
    world
        .count(
            "SELECT count(*) FROM crdt_snapshot_blob_pins WHERE blob_id = $1",
            blob,
        )
        .await
}

/// Runs the scheduled reclaim of blobs and objects as if their grace had passed.
async fn reclaim_now(world: &World) {
    let registry = register_job_handlers_with_quota_guard(
        JobRegistry::new(),
        Arc::new(world.store.clone()),
        guard() as Arc<dyn BlobQuotaGuard>,
    )
    .unwrap();
    for kind in [BLOB_RECLAIM_JOB, BLOB_DELETE_OBJECT_JOB] {
        run_due_jobs_for_org(
            &world.pool,
            &registry,
            world.org_id,
            Some(kind),
            200_000,
            1_000,
        )
        .await
        .unwrap();
    }
}

async fn eventually(what: &str, mut done: impl AsyncFnMut() -> bool) {
    for _ in 0..500 {
        if done().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never: {what}");
}

/// The pictures lose their reservation and get a reclaim at once, and that reclaim removes row
/// and object.
async fn assert_given_back(world: &World, pictures: &[Uuid]) {
    for &blob in pictures {
        eventually("the picture is given back", async || {
            !world.reserved(blob).await && world.reclaim_scheduled(blob).await
        })
        .await;
    }
    reclaim_now(world).await;
    for &blob in pictures {
        assert!(!has_row(world, blob).await, "the row of {blob}");
        assert!(!has_object(world, blob), "the object of {blob}");
    }
}

/// The blobs of the organization that are not the source of an import.
async fn pictures_left(world: &World) -> i64 {
    world
        .count(
            "SELECT count(*) FROM blobs b WHERE b.org_id = $1 AND NOT EXISTS \
             (SELECT 1 FROM office_import_jobs j WHERE j.source_blob_id = b.id)",
            world.org_id,
        )
        .await
}

async fn lock_space(world: &World, space: Uuid) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = world.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM workspace_spaces WHERE id = $1 FOR UPDATE")
        .bind(space)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

#[tokio::test]
async fn an_imported_picture_is_registered_pinned_and_counted_once() {
    let (world, deck) = World::with_deck(LIMIT).await;
    let bytes = [
        png(640, 480, 1_000),
        jpeg(300, 200),
        gif(16, 8),
        webp(50, 60),
    ];
    let sizes: usize = bytes.iter().map(Vec::len).sum();
    deck.show(bytes);
    let (asset, pictures) = imported(&world, &deck).await;

    let rows: Vec<(Uuid, i32, i32, Option<Uuid>)> = sqlx::query_as(
        "SELECT blob_id, width, height, added_by FROM workspace_asset_images \
         WHERE asset_id = $1 ORDER BY blob_id",
    )
    .bind(asset)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    let owner = Some(world.owner.id);
    let expected: Vec<_> = [(640, 480), (300, 200), (16, 8), (50, 60)]
        .into_iter()
        .zip(&pictures)
        .map(|((width, height), &blob)| (blob, width, height, owner))
        .collect();
    assert_eq!(rows, expected);
    for &blob in &pictures {
        assert_eq!(pins(&world, blob).await, 1);
        assert!(!world.reserved(blob).await);
        let uri = format!("/v1/workspace/assets/{asset}/images/{blob}/download");
        let (status, body) = world.request(&world.owner, "GET", &uri, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let audits = world
        .count(
            "SELECT count(*) FROM audit_logs WHERE object_id = $1 \
             AND action = 'workspace.image_added'",
            asset,
        )
        .await;
    assert_eq!(audits, 4);

    // Another asset does not serve them.
    deck.show([]);
    let (other, _) = imported(&world, &deck).await;
    let uri = format!(
        "/v1/workspace/assets/{other}/images/{}/download",
        pictures[0]
    );
    let (status, refused) = world.request(&world.owner, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");

    let snapshots = world
        .count(
            "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM crdt_snapshots WHERE org_id = $1",
            world.org_id,
        )
        .await;
    let mut tx = world.pool.begin().await.unwrap();
    let storage = lock_org_storage(&mut tx, world.org_id).await.unwrap();
    let contributors = achilles_server::storage_boot::quota_contributors();
    let used = used_bytes(&mut tx, world.org_id, &storage, &contributors)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(
        used,
        u64::try_from(snapshots).unwrap() + u64::try_from(sizes).unwrap()
    );
    world.finish().await;
}

#[tokio::test]
async fn an_imported_picture_outlives_the_reservation() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(10, 10, 100)]);
    let (_, pictures) = imported(&world, &deck).await;
    assert_eq!(*deck.asked.lock().unwrap(), [10 * MIB]);

    sqlx::query("UPDATE workspace_upload_reservations SET expires_at = now() - interval '1 hour'")
        .execute(&world.pool)
        .await
        .unwrap();
    reconcile_org(&world.pool, world.org_id).await.unwrap();
    reclaim_now(&world).await;

    assert!(has_row(&world, pictures[0]).await);
    assert!(has_object(&world, pictures[0]));
    assert_eq!(registrations(&world, pictures[0]).await, 1);
    world.finish().await;
}

/// The import stands for one on a server that died: its second write never returns, so nothing of
/// that run gives anything back.
#[tokio::test]
async fn pictures_of_a_job_whose_server_died_are_reclaimed_by_the_sweep() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100), png(2, 2, 100)]);
    let (job, _) = queue(&world, &world.owner, None).await;
    world.store.puts.hold(2);
    let dead = tokio::spawn(world.imports.clone().run_next());
    world.store.puts.started_holding().await;
    let lost = deck.last_named();
    assert!(world.reserved(lost[0]).await);

    sqlx::query("UPDATE workspace_upload_reservations SET expires_at = now() - interval '1 hour'")
        .execute(&world.pool)
        .await
        .unwrap();
    reconcile_org(&world.pool, world.org_id).await.unwrap();
    reclaim_now(&world).await;
    assert!(!has_row(&world, lost[0]).await);
    assert!(!has_object(&world, lost[0]));

    // The job runs again elsewhere, under new ids.
    world.expire_lease(job).await;
    let restarted = deck_service(
        world.pool.clone(),
        world.child.clone(),
        world.store.clone(),
        &deck,
        LIMIT,
    );
    restarted.recover().await;
    world.pass_retry_delay().await;
    let view = restarted.run_next().await.unwrap().unwrap();
    assert_eq!(view.status.as_str(), "succeeded", "{view:?}");
    let kept = deck.last_named();
    assert!(kept.iter().all(|blob| !lost.contains(blob)));
    for &blob in &kept {
        assert_eq!(
            (registrations(&world, blob).await, pins(&world, blob).await),
            (1, 1)
        );
    }

    world.store.puts.release();
    dead.await.unwrap().unwrap().unwrap();
    assert_given_back(&world, &lost[1..]).await;
    assert_eq!(pictures_left(&world).await, 2);
    world.finish().await;
}

#[tokio::test]
async fn a_cancelled_import_gives_its_pictures_back_at_once() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100), png(2, 2, 100)]);

    // While the second picture is being stored.
    let (job, _) = queue(&world, &world.owner, None).await;
    world.store.puts.hold(2);
    let running = tokio::spawn(world.imports.clone().run_next());
    world.store.puts.started_holding().await;
    let pictures = deck.last_named();
    let (status, cancelled) = world.cancel(&world.owner, job).await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
    let view = running.await.unwrap().unwrap().unwrap();
    assert_eq!(view.status.as_str(), "cancelled");
    world.store.puts.release();
    assert_given_back(&world, &pictures).await;

    // With both stored, just before the settlement.
    let space = world.space("Board", "private").await;
    let (job, _) = queue(&world, &world.owner, Some(space)).await;
    let held = lock_space(&world, space).await;
    let running = tokio::spawn(world.imports.clone().run_next());
    world.wait_until_blocked(1).await;
    let pictures = deck.last_named();
    assert!(has_row(&world, pictures[1]).await);
    let (status, cancelled) = world.cancel(&world.owner, job).await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
    held.commit().await.unwrap();
    let view = running.await.unwrap().unwrap().unwrap();
    assert_eq!(view.status.as_str(), "cancelled");
    assert_given_back(&world, &pictures).await;
    assert_eq!(world.assets().await, 0);
    world.finish().await;
}

#[tokio::test]
async fn attach_refuses_a_picture_whose_reservation_is_gone() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100), png(2, 2, 100)]);
    let space = world.space("Board", "private").await;
    let (job, _) = queue(&world, &world.owner, Some(space)).await;
    let held = lock_space(&world, space).await;
    let running = tokio::spawn(world.imports.clone().run_next());
    world.wait_until_blocked(1).await;
    let pictures = deck.last_named();
    let gone = sqlx::query("DELETE FROM workspace_upload_reservations WHERE blob_id = $1")
        .bind(pictures[1])
        .execute(&world.pool)
        .await
        .unwrap();
    assert_eq!(gone.rows_affected(), 1);
    held.commit().await.unwrap();
    running.await.unwrap().unwrap().unwrap();

    assert_eq!(failure(&world, job).await.0, "failed");
    assert_eq!(world.assets().await, 0);
    for &blob in &pictures {
        assert_eq!(
            (registrations(&world, blob).await, pins(&world, blob).await),
            (0, 0)
        );
    }
    assert_given_back(&world, &pictures).await;
    world.finish().await;
}

#[tokio::test]
async fn a_right_lost_while_pictures_are_stored_leaves_no_asset_and_no_picture() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100), png(2, 2, 100)]);
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let space = world.space("Board", "private").await;
    world.space_role(space, &budi, "member").await;
    let (job, _) = queue(&world, &budi, Some(space)).await;
    world.store.puts.hold(2);
    let running = tokio::spawn(world.imports.clone().run_next());
    world.store.puts.started_holding().await;
    let uri = format!("/v1/workspace/spaces/{space}/members/{}", budi.id);
    let (left, _) = world.request(&world.owner, "DELETE", &uri, None).await;
    assert!(left.is_success(), "{left}");
    world.store.puts.release();
    running.await.unwrap().unwrap().unwrap();

    assert_eq!(
        failure(&world, job).await,
        ("failed".to_owned(), Some("not_found".to_owned()))
    );
    assert_eq!(world.assets().await, 0);
    assert_given_back(&world, &deck.last_named()).await;
    world.finish().await;
}

/// A ready blob of a person of another organization.
async fn foreign_blob(world: &World) -> Uuid {
    let outsider = world.outsider().await;
    let foreign = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, uploaded_by, \
         status, storage_key, detected_type, uploaded_at, expires_at) \
         SELECT $1, org_id, $2, 100, 'image/png', 'Theirs.png', user_id, 'ready', $3, \
         'image/png', now(), now() + interval '1 hour' FROM org_members WHERE user_id = $4",
    )
    .bind(foreign)
    .bind(vec![5_u8; 32])
    .bind(format!("blobs/{foreign}"))
    .bind(outsider.id)
    .execute(&world.pool)
    .await
    .unwrap();
    foreign
}

#[tokio::test]
async fn an_id_the_importer_did_not_make_is_refused_and_left_alone() {
    let (world, deck) = World::with_deck(LIMIT).await;
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let theirs = world.upload(&budi, "Team.png", &png(3, 3, 100)).await;
    let own = world
        .upload(&world.owner, "Mine.png", &png(3, 3, 100))
        .await;
    let foreign = foreign_blob(&world).await;

    for named in [theirs, own, foreign] {
        deck.show_named(vec![(None, png(1, 1, 100)), (Some(named), png(2, 2, 100))]);
        let (job, _) = queue(&world, &world.owner, None).await;
        run(&world).await;
        assert_eq!(failure(&world, job).await.0, "failed");
        assert_given_back(&world, &deck.last_named()[..1]).await;
        assert!(has_row(&world, named).await);
        assert!(!world.reclaim_scheduled(named).await);
        assert_eq!(registrations(&world, named).await, 0);
    }
    assert!(world.reserved(theirs).await);
    assert!(world.reserved(own).await);
    assert_eq!(world.assets().await, 0);

    // Twice in one list is refused too.
    let twice = Uuid::now_v7();
    deck.show_named(vec![
        (Some(twice), png(1, 1, 100)),
        (Some(twice), png(1, 1, 100)),
    ]);
    let (job, _) = queue(&world, &world.owner, None).await;
    run(&world).await;
    assert_eq!(failure(&world, job).await.0, "failed");
    assert_eq!(registrations(&world, twice).await, 0);
    world.finish().await;
}

/// A small picture uploaded by `who`, ready and reserved, sniffed as `detected`.
async fn uploaded(world: &World, who: &Person, detected: Option<&str>) -> Uuid {
    let blob = world.upload(who, "Picture.png", &png(3, 3, 100)).await;
    sqlx::query("UPDATE blobs SET detected_type = $2 WHERE id = $1")
        .bind(blob)
        .bind(detected)
        .execute(&world.pool)
        .await
        .unwrap();
    blob
}

/// The registration judges each blob itself, whatever stored it.
#[tokio::test]
async fn the_registration_judges_each_picture_itself() {
    let (world, _) = World::with_deck(LIMIT).await;
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let owner = &world.owner;
    let good = uploaded(&world, owner, Some("image/png")).await;
    let theirs = uploaded(&world, &budi, Some("image/png")).await;
    let text = uploaded(&world, owner, Some("application/pdf")).await;
    let unsniffed = uploaded(&world, owner, None).await;
    let unready = uploaded(&world, owner, Some("image/png")).await;
    sqlx::query(
        "UPDATE blobs SET status = 'pending', storage_key = NULL, uploaded_at = NULL WHERE id = $1",
    )
    .bind(unready)
    .execute(&world.pool)
    .await
    .unwrap();
    let unreserved = uploaded(&world, owner, Some("image/png")).await;
    sqlx::query("DELETE FROM workspace_upload_reservations WHERE blob_id = $1")
        .bind(unreserved)
        .execute(&world.pool)
        .await
        .unwrap();
    let foreign = foreign_blob(&world).await;

    let workspace = world.workspace();
    let person = WorkspaceCaller {
        user_id: world.owner.id,
        org_id: world.org_id,
        role: achilles_auth::OrgRole::Owner,
        request_id: None,
    };
    let size = ImageSize {
        width: 3,
        height: 3,
    };
    for (kind, blob, accepted) in [
        (AssetKind::Slide, good, true),
        (AssetKind::Sheet, good, false),
        (AssetKind::Slide, theirs, false),
        (AssetKind::Slide, text, false),
        (AssetKind::Slide, unsniffed, false),
        (AssetKind::Slide, unready, false),
        (AssetKind::Slide, unreserved, false),
        (AssetKind::Slide, foreign, false),
        (AssetKind::Slide, Uuid::now_v7(), false),
    ] {
        let mut tx = world.pool.begin().await.unwrap();
        let asset = workspace
            .create_imported_asset(&mut tx, &person, kind, "Review".to_owned(), None)
            .await
            .unwrap();
        // A good one beside it: one refusal refuses all.
        let images = [(good, size), (blob, size)];
        let images = if blob == good {
            &images[..1]
        } else {
            &images[..]
        };
        let judged = workspace
            .register_imported_images(&mut tx, &person, &asset, images)
            .await;
        assert_eq!(judged.is_ok(), accepted, "{kind:?} {blob}: {judged:?}");
        tx.rollback().await.unwrap();
    }
    world.finish().await;
}

#[tokio::test]
async fn a_picture_over_a_limit_or_no_picture_fails_the_import() {
    let (world, deck) = World::with_deck(BIG).await;
    let good = || png(1, 1, 100);
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"#.to_vec();
    let cases: [(&str, Vec<Vec<u8>>, &str); 6] = [
        ("201 pictures", vec![good(); 201], "payload_too_large"),
        (
            "one over 10 MiB",
            vec![good(), png(1, 1, 10 * MIB + 1)],
            "payload_too_large",
        ),
        (
            "100 MiB together",
            vec![png(1, 1, 10 * MIB); 11],
            "payload_too_large",
        ),
        ("an SVG", vec![good(), svg], "invalid_request"),
        (
            "no picture",
            vec![good(), b"Item,Price".to_vec()],
            "invalid_request",
        ),
        (
            "16385 pixels",
            vec![good(), png(16_385, 1, 100)],
            "invalid_request",
        ),
    ];
    for (case, pictures, code) in cases {
        let many = pictures.len() > 200;
        deck.show(pictures);
        let before = world.store.puts.started.load(Ordering::SeqCst);
        let (job, _) = queue(&world, &world.owner, None).await;
        run(&world).await;
        assert_eq!(
            failure(&world, job).await,
            ("failed".to_owned(), Some(code.to_owned())),
            "{case}"
        );
        assert_eq!(world.assets().await, 0, "{case}");
        let after = world.store.puts.started.load(Ordering::SeqCst);
        if many {
            assert_eq!(
                after, before,
                "{case}: the count is judged before any write"
            );
        }
        let named = deck.last_named();
        eventually(case, async || {
            let mut left = 0;
            for &blob in &named {
                left += i64::from(world.reserved(blob).await);
            }
            left == 0
        })
        .await;
        reclaim_now(&world).await;
        assert_eq!(pictures_left(&world).await, 0, "{case}");
    }
    world.finish().await;
}

#[tokio::test]
async fn a_full_quota_in_the_middle_leaves_nothing() {
    let limit = u64::try_from(XLSX.len()).unwrap() + 150;
    let (world, deck) = World::with_deck(limit).await;
    deck.show([png(1, 1, 100), png(2, 2, 100)]);
    let (job, _) = queue(&world, &world.owner, None).await;
    run(&world).await;
    assert_eq!(
        failure(&world, job).await,
        (
            "failed".to_owned(),
            Some("workspace_storage_limit_reached".to_owned())
        )
    );
    assert_eq!(world.assets().await, 0);
    let named = deck.last_named();
    assert_given_back(&world, &named[..1]).await;
    // The second was refused, so there is nothing of it to give back.
    assert!(!has_row(&world, named[1]).await);
    assert!(!has_object(&world, named[1]));
    assert!(!world.reserved(named[1]).await);
    assert!(!world.reclaim_scheduled(named[1]).await);
    world.finish().await;
}

#[tokio::test]
async fn storage_down_in_the_middle_is_tried_again_and_nothing_is_doubled() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100), png(2, 2, 100)]);
    let (job, _) = queue(&world, &world.owner, None).await;
    world.store.puts.fail(2);
    run(&world).await;
    assert_eq!(failure(&world, job).await.0, "queued");
    let first = deck.last_named();
    assert_given_back(&world, &first[..1]).await;

    world.pass_retry_delay().await;
    let view = run(&world).await;
    assert_eq!(view.status.as_str(), "succeeded", "{view:?}");
    assert_eq!(world.assets().await, 1);
    for &blob in &deck.last_named() {
        assert_eq!(
            (registrations(&world, blob).await, pins(&world, blob).await),
            (1, 1)
        );
    }
    assert_eq!(pictures_left(&world).await, 2);
    world.finish().await;
}

#[tokio::test]
async fn an_import_without_pictures_writes_no_blob() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([]);
    imported(&world, &deck).await;
    assert_eq!(pictures_left(&world).await, 0);
    let images = world
        .count(
            "SELECT count(*) FROM workspace_asset_images WHERE org_id = $1",
            world.org_id,
        )
        .await;
    assert_eq!(images, 0);
    world.finish().await;
}

#[tokio::test]
async fn a_picture_in_use_is_never_given_back() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100)]);
    let space = world.space("Board", "private").await;
    let (job, _) = queue(&world, &world.owner, Some(space)).await;
    let held = lock_space(&world, space).await;
    let running = tokio::spawn(world.imports.clone().run_next());
    world.wait_until_blocked(1).await;
    let picture = deck.last_named()[0];
    // Something else starts to use it while the import is still running.
    let attach = json!({ "blobId": picture });
    let (status, file) = world
        .request(&world.owner, "POST", "/v1/workspace/files", Some(attach))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{file}");
    let (status, cancelled) = world.cancel(&world.owner, job).await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
    held.commit().await.unwrap();
    running.await.unwrap().unwrap().unwrap();

    eventually("the guard ran", async || {
        world.reclaim_scheduled(picture).await
    })
    .await;
    reclaim_now(&world).await;
    assert!(has_row(&world, picture).await);
    assert!(has_object(&world, picture));
    world.finish().await;
}

/// Both servers have stored their pictures and stand at the settlement.
#[tokio::test]
async fn two_servers_that_settle_one_import_register_once() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100), png(2, 2, 100)]);
    let space = world.space("Board", "private").await;
    let (job, _) = queue(&world, &world.owner, Some(space)).await;
    let held = lock_space(&world, space).await;
    let first = tokio::spawn(world.imports.clone().run_next());
    world.wait_until_blocked(1).await;
    let lost = deck.last_named();

    world.expire_lease(job).await;
    let second = deck_service(
        world.pool.clone(),
        world.child.clone(),
        world.store.clone(),
        &deck,
        LIMIT,
    );
    second.recover().await;
    world.pass_retry_delay().await;
    let second = tokio::spawn(second.run_next());
    world.wait_until_blocked(2).await;
    let kept = deck.last_named();
    held.commit().await.unwrap();
    first.await.unwrap().unwrap().unwrap();
    let view = second.await.unwrap().unwrap().unwrap();
    assert_eq!(view.status.as_str(), "succeeded", "{view:?}");

    assert_eq!(world.assets().await, 1);
    for &blob in &kept {
        assert_eq!(
            (registrations(&world, blob).await, pins(&world, blob).await),
            (1, 1)
        );
    }
    assert_given_back(&world, &lost).await;
    for &blob in &kept {
        assert!(has_row(&world, blob).await);
        assert!(has_object(&world, blob));
    }
    world.finish().await;
}

/// A server whose settlement gets no answer to its commit, after the commit reached the
/// database or after it was rolled back.
fn losing_the_answer(world: &World, deck: &Arc<Deck>, committed: bool) -> Arc<OfficeImports> {
    let server = deck_service(
        world.pool.clone(),
        world.child.clone(),
        world.store.clone(),
        deck,
        LIMIT,
    );
    let server = Arc::into_inner(server)
        .unwrap()
        .with_commit_seam_for_test(Arc::new(move |tx| {
            Box::pin(async move {
                if committed {
                    tx.commit().await?;
                } else {
                    tx.rollback().await?;
                }
                Err(sqlx::Error::Io(std::io::Error::other("commit answer lost")))
            })
        }));
    Arc::new(server)
}

#[tokio::test]
async fn a_settlement_that_was_rolled_back_gives_the_pictures_back() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100)]);
    queue(&world, &world.owner, None).await;
    let lost = losing_the_answer(&world, &deck, false)
        .run_next()
        .await
        .unwrap();
    assert!(lost.is_err(), "{lost:?}");
    assert_given_back(&world, &deck.last_named()).await;
    assert_eq!(world.assets().await, 0);
    world.finish().await;
}

#[tokio::test]
async fn a_lost_answer_of_the_commit_keeps_the_picture() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100)]);
    queue(&world, &world.owner, None).await;
    let server = losing_the_answer(&world, &deck, true);
    let lost = server.run_next().await.unwrap();
    assert!(lost.is_err(), "{lost:?}");
    let picture = deck.last_named()[0];
    eventually("the guard ran", async || {
        world.reclaim_scheduled(picture).await
    })
    .await;
    reclaim_now(&world).await;

    assert_eq!(world.assets().await, 1);
    assert!(has_row(&world, picture).await);
    assert!(has_object(&world, picture));
    assert_eq!(
        (
            registrations(&world, picture).await,
            pins(&world, picture).await
        ),
        (1, 1)
    );
    world.finish().await;
}

/// A lease short enough for a test to outlive it by holding two writes.
const SHORT_LEASE: Duration = Duration::from_secs(4);
/// Shorter than [`SHORT_LEASE`]; two of them are longer.
const UNDER_A_LEASE: Duration = Duration::from_millis(2200);

/// A server whose claims last `lease` and whose pictures may take `phase`.
fn timed(world: &World, deck: &Arc<Deck>, lease: Duration, phase: Duration) -> Arc<OfficeImports> {
    let server = deck_service(
        world.pool.clone(),
        world.child.clone(),
        world.store.clone(),
        deck,
        LIMIT,
    );
    let server = Arc::into_inner(server).unwrap();
    Arc::new(server.with_picture_timing_for_test(lease, phase))
}

fn writes(world: &World) -> usize {
    world.store.puts.started.load(Ordering::SeqCst)
}

async fn status_and_attempts(world: &World, job: Uuid) -> (String, i16) {
    sqlx::query_as("SELECT status, attempts FROM office_import_jobs WHERE id = $1")
        .bind(job)
        .fetch_one(&world.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_picture_phase_longer_than_the_lease_succeeds() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100), png(2, 2, 100)]);
    let (job, _) = queue(&world, &world.owner, None).await;
    let server = timed(&world, &deck, SHORT_LEASE, Duration::from_secs(60));
    world.store.puts.hold(1);
    let running = tokio::spawn(server.run_next());
    world.store.puts.started_holding().await;
    tokio::time::sleep(UNDER_A_LEASE).await;
    world.store.puts.hold(2);
    world.store.puts.release();
    world.store.puts.started_holding().await;
    tokio::time::sleep(UNDER_A_LEASE).await;

    // Past the first lease: a second server finds nothing to recover and nothing to claim.
    let second = timed(&world, &deck, SHORT_LEASE, Duration::from_secs(60));
    second.recover().await;
    world.pass_retry_delay().await;
    assert_eq!(
        status_and_attempts(&world, job).await,
        ("running".to_owned(), 1)
    );
    assert!(second.run_next().await.is_none());
    world.store.puts.release();

    let view = running.await.unwrap().unwrap().unwrap();
    assert_eq!(view.status.as_str(), "succeeded", "{view:?}");
    assert_eq!(world.assets().await, 1);
    assert_eq!(
        status_and_attempts(&world, job).await,
        ("succeeded".to_owned(), 1)
    );
    for blob in deck.last_named() {
        assert_eq!(
            (registrations(&world, blob).await, pins(&world, blob).await),
            (1, 1)
        );
    }
    world.finish().await;
}

#[tokio::test]
async fn a_job_cancelled_between_two_pictures_stores_no_further_one() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100), png(2, 2, 100), png(3, 3, 100)]);
    let (job, _) = queue(&world, &world.owner, None).await;
    let before = writes(&world);
    world.store.puts.hold(before + 1);
    let running = tokio::spawn(world.imports.clone().run_next());
    world.store.puts.started_holding().await;
    let (status, cancelled) = world.cancel(&world.owner, job).await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
    world.store.puts.release();
    let view = running.await.unwrap().unwrap().unwrap();
    assert_eq!(view.status.as_str(), "cancelled");

    let named = deck.last_named();
    assert_given_back(&world, &named[..1]).await;
    assert_eq!(writes(&world) - before, 1);
    world.finish().await;
}

#[tokio::test]
async fn a_claim_taken_over_between_two_pictures_stops_the_first_run() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100), png(2, 2, 100)]);
    let (job, _) = queue(&world, &world.owner, None).await;
    let before = writes(&world);
    world.store.puts.hold(before + 1);
    let first = tokio::spawn(world.imports.clone().run_next());
    world.store.puts.started_holding().await;
    let lost = deck.last_named();

    world.expire_lease(job).await;
    let second = timed(&world, &deck, SHORT_LEASE, Duration::from_secs(60));
    second.recover().await;
    world.pass_retry_delay().await;
    let view = second.run_next().await.unwrap().unwrap();
    assert_eq!(view.status.as_str(), "succeeded", "{view:?}");
    let kept = deck.last_named();
    world.store.puts.release();
    first.await.unwrap().unwrap().unwrap();

    // One picture of the first run and both of the second.
    assert_given_back(&world, &lost[..1]).await;
    assert_eq!(writes(&world) - before, 3);
    assert!(!has_row(&world, lost[1]).await);
    assert_eq!(world.assets().await, 1);
    for &blob in &kept {
        assert!(has_row(&world, blob).await);
        assert!(has_object(&world, blob));
        assert_eq!(
            (registrations(&world, blob).await, pins(&world, blob).await),
            (1, 1)
        );
    }
    world.finish().await;
}

#[tokio::test]
async fn a_picture_phase_over_its_bound_is_tried_again() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100), png(2, 2, 100)]);
    let (job, _) = queue(&world, &world.owner, None).await;
    let server = timed(
        &world,
        &deck,
        Duration::from_secs(180),
        Duration::from_secs(1),
    );
    let before = writes(&world);
    world.store.puts.hold(before + 1);
    let running = tokio::spawn(server.run_next());
    world.store.puts.started_holding().await;
    tokio::time::sleep(Duration::from_millis(1100)).await;
    world.store.puts.release();
    running.await.unwrap().unwrap().unwrap();

    assert_eq!(
        status_and_attempts(&world, job).await,
        ("queued".to_owned(), 1)
    );
    assert_eq!(world.assets().await, 0);
    let named = deck.last_named();
    assert_given_back(&world, &named[..1]).await;
    assert!(!has_row(&world, named[1]).await);
    assert_eq!(writes(&world) - before, 1);
    world.finish().await;
}

/// An import of two pictures, held while the second is being written, with their ids.
async fn second_write_held(
    world: &World,
    deck: &Deck,
) -> (Uuid, tokio::task::JoinHandle<()>, Vec<Uuid>) {
    deck.show([png(1, 1, 100), png(2, 2, 100)]);
    let (job, _) = queue(world, &world.owner, None).await;
    world.store.puts.hold(2);
    let imports = world.imports.clone();
    let running = tokio::spawn(async move {
        imports.run_next().await.unwrap().unwrap();
    });
    world.store.puts.started_holding().await;
    (job, running, deck.last_named())
}

/// Puts a ready upload of `who` under `id`.
async fn occupy(world: &World, who: &Person, id: Uuid) {
    world
        .upload_under(id, who, "Team.png", &png(3, 3, 100))
        .await;
    sqlx::query(
        "UPDATE blobs SET content_type = 'image/png', detected_type = 'image/png' WHERE id = $1",
    )
    .bind(id)
    .execute(&world.pool)
    .await
    .unwrap();
}

fn objects_of(world: &World, blob: Uuid) -> Vec<String> {
    let objects = world.store.objects.lock().unwrap();
    let mine = |key: &&String| key.contains(&blob.to_string());
    objects.keys().filter(mine).cloned().collect()
}

/// The upload under `blob` is as it was made, and no asset has it.
async fn assert_left_alone(world: &World, blob: Uuid) {
    assert!(world.reserved(blob).await, "the reservation of {blob}");
    assert!(!world.reclaim_scheduled(blob).await);
    assert!(has_row(world, blob).await);
    assert_eq!(objects_of(world, blob), [format!("blobs/{blob}")]);
    assert_eq!(registrations(world, blob).await, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_import_stores_a_picture_only_under_an_unused_id() {
    let (world, deck) = World::with_deck(LIMIT).await;
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let (job, running, pictures) = second_write_held(&world, &deck).await;
    occupy(&world, &budi, pictures[1]).await;
    world.store.puts.release();
    running.await.unwrap();

    assert_eq!(failure(&world, job).await.0, "failed");
    assert_given_back(&world, &pictures[..1]).await;
    assert_left_alone(&world, pictures[1]).await;
    assert_eq!(world.assets().await, 0);
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_import_registers_only_pictures_it_stored_itself() {
    let (world, deck) = World::with_deck(LIMIT).await;
    let (job, running, pictures) = second_write_held(&world, &deck).await;
    occupy(&world, &world.owner, pictures[1]).await;
    world.store.puts.release();
    running.await.unwrap();

    assert_eq!(failure(&world, job).await.0, "failed");
    assert_eq!(world.assets().await, 0);
    assert_given_back(&world, &pictures[..1]).await;
    assert_left_alone(&world, pictures[1]).await;
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_import_gives_back_only_pictures_it_stored_itself() {
    let (world, deck) = World::with_deck(LIMIT).await;
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    world.store.puts.fail(2);
    let (job, running, pictures) = second_write_held(&world, &deck).await;
    occupy(&world, &budi, pictures[1]).await;
    world.store.puts.release();
    running.await.unwrap();

    assert_eq!(failure(&world, job).await.0, "queued");
    assert_given_back(&world, &pictures[..1]).await;
    assert_left_alone(&world, pictures[1]).await;
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_write_that_ends_after_its_run_is_given_back() {
    let (world, deck) = World::with_deck(LIMIT).await;
    deck.show([png(1, 1, 100)]);
    let (job, _) = queue(&world, &world.owner, None).await;
    world.store.puts.hold(1);
    let running = tokio::spawn(world.imports.clone().run_next());
    world.store.puts.started_holding().await;
    let pictures = deck.last_named();
    let (status, cancelled) = world.cancel(&world.owner, job).await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
    running.await.unwrap().unwrap().unwrap();
    world.store.puts.release();

    assert_given_back(&world, &pictures).await;
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_write_refused_after_its_run_ended_gives_nothing_back() {
    let (world, deck) = World::with_deck(LIMIT).await;
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let (job, running, pictures) = second_write_held(&world, &deck).await;
    let (status, cancelled) = world.cancel(&world.owner, job).await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
    running.await.unwrap();
    occupy(&world, &budi, pictures[1]).await;
    world.store.puts.release();

    // What is given back goes in one transaction, after the write in flight has answered.
    assert_given_back(&world, &pictures[..1]).await;
    assert_left_alone(&world, pictures[1]).await;
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_key_of_the_own_write_is_queued() {
    let (world, deck) = World::with_deck(LIMIT).await;
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let (job, running, pictures) = second_write_held(&world, &deck).await;
    occupy(&world, &budi, pictures[1]).await;
    world.store.failing_deletes.store(true, Ordering::SeqCst);
    world.store.puts.release();
    running.await.unwrap();

    assert_eq!(failure(&world, job).await.0, "failed");
    let queued: Vec<String> = sqlx::query_scalar("SELECT storage_key FROM blob_orphan_keys")
        .fetch_all(&world.pool)
        .await
        .unwrap();
    let mut objects = objects_of(&world, pictures[1]);
    objects.retain(|key| *key != format!("blobs/{}", pictures[1]));
    assert_eq!(queued, objects, "the key of the own object");
    assert_eq!(queued.len(), 1);
    world.store.failing_deletes.store(false, Ordering::SeqCst);
    assert_given_back(&world, &pictures[..1]).await;
    assert!(world.reserved(pictures[1]).await);
    assert!(has_row(&world, pictures[1]).await);
    assert!(objects_of(&world, pictures[1]).contains(&format!("blobs/{}", pictures[1])));
    world.finish().await;
}
