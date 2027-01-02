#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Images in a Doc against PostgreSQL: registration against `blob.reclaim`, duplicate, revoke and
//! compaction, and what each leaves in the ledger. Races hold a lock on a second connection and
//! read `pg_stat_activity`. Written before the build; do not edit to make a test pass. Needs
//! `--features pg-tests`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "asset_images_pg/support.rs"]
mod support;

use achilles_auth::OrgRole;
use achilles_crdt::CompactKind;
use achilles_workspace::{WorkspaceCaller, WorkspaceError};
use axum::http::StatusCode;
use support::{Editor, LIMIT, SIZE, World, call, commit, download, error_code, exec, paste};
use uuid::Uuid;

async fn assert_kept(world: &World, blob: Uuid, registrations: i64) {
    assert_eq!(world.blobs(blob).await, 1, "the blob row");
    assert_eq!(world.registrations(blob).await, registrations);
    assert!(world.has_object(blob), "the object");
}

async fn assert_gone(world: &World, blob: Uuid) {
    assert_eq!(world.blobs(blob).await, 0, "the blob row");
    assert_eq!(world.registrations(blob).await, 0, "its registrations");
    assert_eq!(world.reservations(blob).await, 0, "its reservation");
    assert_eq!(world.reserved_bytes().await, 0);
}

#[tokio::test]
async fn a_job_reads_the_reservation_again_after_it_locks_the_blob_and_a_prune_gets_it_back() {
    let world = World::new().await;
    let (source, blob) = world.source().await;
    let target = world.doc().await;

    // The job has read "no reservation" and waits for the row; the registration commits past it.
    let (mut holder, holder_pid) = world.holder().await;
    exec(
        &mut holder,
        "SELECT id FROM blobs WHERE id = $1 FOR KEY SHARE",
        &[blob],
    )
    .await;
    let (job_pid, job) = world.reclaim(blob).await;
    assert_eq!(world.blocked_by(holder_pid, &job).await, job_pid);
    let request = paste(&world.owner, target, blob, source);
    world.ok(request, StatusCode::CREATED).await;
    commit(holder).await;
    job.await.unwrap();

    assert_kept(&world, blob, 2).await;
    assert_eq!(world.reservations(blob).await, 1);
    assert_eq!(world.reserved_bytes().await, SIZE);

    // The image is never inserted: the reservation expires, and the prune schedules a new job.
    let expire = "UPDATE workspace_upload_reservations SET expires_at = now() - interval '1 second' \
                  WHERE blob_id = $1";
    assert_eq!(world.exec(expire, &[blob]).await, 1);
    achilles_workspace::storage::prune_expired_committed(&world.pool, world.org_id)
        .await
        .unwrap();
    assert_eq!(world.reservations(blob).await, 0);
    assert!(world.reclaim_when_due(blob).await >= 1);
    assert_gone(&world, blob).await;
    world.finish().await;
}

#[tokio::test]
async fn a_job_waits_for_a_registration_that_holds_the_blob_and_then_keeps_it() {
    let world = World::new().await;
    let (source, blob) = world.source().await;
    let target = world.doc().await;

    // EXCLUSIVE lets the registration read its table and stops only its insert.
    let (mut holder, holder_pid) = world.holder().await;
    exec(
        &mut holder,
        "LOCK TABLE workspace_asset_images IN EXCLUSIVE MODE",
        &[],
    )
    .await;
    let request = paste(&world.owner, target, blob, source);
    let (paste_pid, registration) = world.behind(holder_pid, request).await;
    let (job_pid, job) = world.reclaim(blob).await;
    assert_eq!(world.blocked_by(paste_pid, &job).await, job_pid);
    commit(holder).await;

    let (status, body) = registration.await.unwrap();
    assert_eq!(status, StatusCode::CREATED, "{body}");
    job.await.unwrap();
    assert_kept(&world, blob, 2).await;
    assert_eq!(world.reservations(blob).await, 1);
    world.finish().await;
}

#[tokio::test]
async fn a_registration_that_waits_for_the_job_answers_404_and_reserves_nothing() {
    let world = World::new().await;
    let (source, blob) = world.source().await;
    let target = world.doc().await;

    // The job has deleted the row and stops where it schedules the object's delete.
    let (mut holder, holder_pid) = world.holder().await;
    exec(
        &mut holder,
        "LOCK TABLE scheduled_jobs IN EXCLUSIVE MODE",
        &[],
    )
    .await;
    let (job_pid, job) = world.reclaim(blob).await;
    assert_eq!(world.blocked_by(holder_pid, &job).await, job_pid);
    let request = paste(&world.owner, target, blob, source);
    let (_, registration) = world.behind(job_pid, request).await;
    commit(holder).await;
    job.await.unwrap();

    let (status, body) = registration.await.unwrap();
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(error_code(&body), "not_found");
    assert_gone(&world, blob).await;
    world.finish().await;
}

#[tokio::test]
async fn a_duplicate_leaves_out_the_blob_a_job_is_reclaiming_and_keeps_the_others() {
    let world = World::new().await;
    let (source, reclaimed) = world.source().await;
    let kept = world.blob().await;
    world.seed_registration(source, kept).await;

    let (mut holder, holder_pid) = world.holder().await;
    exec(
        &mut holder,
        "LOCK TABLE scheduled_jobs IN EXCLUSIVE MODE",
        &[],
    )
    .await;
    let (job_pid, job) = world.reclaim(reclaimed).await;
    assert_eq!(world.blocked_by(holder_pid, &job).await, job_pid);
    let uri = format!("/v1/workspace/assets/{source}/duplicate");
    let request = call(&world.owner, "POST", uri, Some(serde_json::json!({})));
    let (_, duplicate) = world.behind(job_pid, request).await;
    commit(holder).await;
    job.await.unwrap();

    let (status, body) = duplicate.await.unwrap();
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let copy: Uuid = body["id"].as_str().unwrap().parse().unwrap();
    let of_copy = "SELECT count(*) FROM workspace_asset_images WHERE asset_id = $1";
    assert_eq!(world.count(of_copy, copy).await, 1);
    assert_eq!(world.registrations(kept).await, 2);
    assert_eq!(world.registrations(reclaimed).await, 0);
    world.finish().await;
}

#[tokio::test]
async fn a_copy_keeps_its_images_for_an_owner_without_access_to_the_source() {
    let world = World::new().await;
    let member = world.member("mira@acme.test").await;
    let (source, blob) = world.source().await;
    world.grant(source, "mira@acme.test", "viewer").await;

    let uri = format!("/v1/workspace/assets/{source}/duplicate");
    let request = call(&member, "POST", uri, Some(serde_json::json!({})));
    let (status, body) = world.send(request).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let copy: Uuid = body["id"].as_str().unwrap().parse().unwrap();
    assert_eq!(world.registrations(blob).await, 2);

    // The grant on the source goes, and with it every access to the source.
    let revoke = "DELETE FROM permission_tuples WHERE object_id = $1 AND subject_id = $2";
    assert_eq!(world.exec(revoke, &[source, member.id]).await, 1);

    // The copy is the member's own: its picture still downloads there, and the
    // source answers as if it were not there.
    world
        .ok(download(&member, copy, blob), StatusCode::OK)
        .await;
    let (status, body) = world.send(download(&member, source, blob)).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(error_code(&body), "not_found");
    world.finish().await;
}

#[tokio::test]
async fn two_registrations_of_one_blob_at_once_reserve_and_audit_once() {
    let world = World::new().await;
    let (source, blob) = world.source().await;
    let target = world.doc().await;
    let row = "INSERT INTO workspace_org_storage (org_id) VALUES ($1) ON CONFLICT DO NOTHING";
    world.exec(row, &[world.org_id]).await;

    let (mut holder, holder_pid) = world.holder().await;
    let lock = "SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE";
    exec(&mut holder, lock, &[world.org_id]).await;
    let (first_pid, first) = world
        .behind(holder_pid, paste(&world.owner, target, blob, source))
        .await;
    let second = world.spawn(paste(&world.owner, target, blob, source));
    // The second queues behind the holder or behind the first.
    let waiters = "SELECT count(*) FROM pg_stat_activity \
                   WHERE datname = current_database() AND wait_event_type = 'Lock'";
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
    loop {
        let waiting: i64 = sqlx::query_scalar(waiters)
            .fetch_one(&world.pool)
            .await
            .unwrap();
        if waiting >= 2 {
            break;
        }
        assert!(
            !second.is_finished(),
            "finished without waiting for {first_pid}"
        );
        assert!(
            std::time::Instant::now() < deadline,
            "the second never waited"
        );
    }
    commit(holder).await;

    let mut statuses = [first.await.unwrap().0, second.await.unwrap().0];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::CREATED]);
    assert_eq!(world.reservations(blob).await, 1);
    assert_eq!(world.reserved_bytes().await, SIZE);
    let audits = "SELECT count(*) FROM audit_logs \
                  WHERE org_id = $1 AND action = 'workspace.image_added'";
    assert_eq!(world.count(audits, world.org_id).await, 1);
    world.finish().await;
}

#[tokio::test]
async fn access_lost_while_a_registration_waits_is_judged_again() {
    const DELETE: &str = "DELETE FROM permission_tuples WHERE object_id = $1 AND subject_id = $2";
    // An editor's grant is a viewer, a commenter and an editor tuple.
    const LOWER: &str = "DELETE FROM permission_tuples WHERE object_id = $1 AND subject_id = $2 \
                         AND relation <> 'viewer'";
    // (what happens, on the source or the target, the change, the answer)
    let cases = [
        (
            "target grant removed",
            false,
            DELETE,
            StatusCode::NOT_FOUND,
            "not_found",
        ),
        (
            "target grant lowered",
            false,
            LOWER,
            StatusCode::FORBIDDEN,
            "permission_denied",
        ),
        (
            "source grant removed",
            true,
            DELETE,
            StatusCode::NOT_FOUND,
            "not_found",
        ),
    ];
    let world = World::new().await;
    let member = world.member("mira@acme.test").await;
    for (name, on_source, change, status, code) in cases {
        let (source, blob) = world.source().await;
        let target = world.doc().await;
        world.grant(source, "mira@acme.test", "viewer").await;
        world.grant(target, "mira@acme.test", "editor").await;

        let (mut holder, holder_pid) = world.holder().await;
        let lock = "SELECT id FROM workspace_assets WHERE id = $1 FOR UPDATE";
        exec(&mut holder, lock, &[target]).await;
        let request = paste(&member, target, blob, source);
        let (_, registration) = world.behind(holder_pid, request).await;
        let object = if on_source { source } else { target };
        assert!(
            exec(&mut holder, change, &[object, member.id]).await > 0,
            "{name}"
        );
        commit(holder).await;

        let (got, body) = registration.await.unwrap();
        assert_eq!((got, error_code(&body)), (status, code), "{name}: {body}");
        assert_eq!(world.registrations(blob).await, 1, "{name}");
        assert_eq!(world.reservations(blob).await, 0, "{name}");
    }
    world.finish().await;
}

#[tokio::test]
async fn a_download_does_not_see_a_registration_made_after_its_access_was_revoked() {
    let world = World::new().await;
    let member = world.member("mira@acme.test").await;
    let (asset, shown) = world.source().await;
    let blob = world.blob().await;
    world.grant(asset, "mira@acme.test", "viewer").await;
    world
        .ok(download(&member, asset, shown), StatusCode::OK)
        .await;

    let (mut holder, holder_pid) = world.holder().await;
    exec(
        &mut holder,
        "LOCK TABLE workspace_asset_images IN ACCESS EXCLUSIVE MODE",
        &[],
    )
    .await;
    let request = download(&member, asset, blob);
    let (_, read) = world.behind(holder_pid, request).await;
    let revoke = "DELETE FROM permission_tuples WHERE object_id = $1 AND subject_id = $2";
    assert_eq!(exec(&mut holder, revoke, &[asset, member.id]).await, 1);
    let register = "INSERT INTO workspace_asset_images (org_id, asset_id, blob_id, width, height) \
                    VALUES ($1, $2, $3, 640, 480)";
    exec(&mut holder, register, &[world.org_id, asset, blob]).await;
    commit(holder).await;

    let (status, body) = read.await.unwrap();
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(error_code(&body), "not_found");
    world.finish().await;
}

#[tokio::test]
async fn an_image_that_fits_is_accepted_when_compaction_pins_it_during_the_check() {
    let world = World::new().await;
    let (source, blob) = world.source().await;
    let target = world.doc().await;
    let other = world.doc().await;
    world
        .compact(other, &Editor::default().text(), CompactKind::Working)
        .await;
    let row = "INSERT INTO workspace_org_storage (org_id) VALUES ($1) ON CONFLICT DO NOTHING";
    world.exec(row, &[world.org_id]).await;
    let full = LIMIT - SIZE - world.snapshot_bytes().await;
    sqlx::query("UPDATE workspace_org_storage SET active_blob_bytes = $2 WHERE org_id = $1")
        .bind(world.org_id)
        .bind(full)
        .execute(&world.pool)
        .await
        .unwrap();

    // Stops the usage read and not the pin lookup, then commits what a compaction would: a pin.
    let (mut holder, holder_pid) = world.holder().await;
    exec(
        &mut holder,
        "LOCK TABLE crdt_snapshots IN ACCESS EXCLUSIVE MODE",
        &[],
    )
    .await;
    let request = paste(&world.owner, target, blob, source);
    let (_, registration) = world.behind(holder_pid, request).await;
    let pin = "INSERT INTO crdt_snapshot_blob_pins (id, org_id, asset_id, snapshot_id, blob_id) \
               SELECT $1, org_id, asset_id, id, $2 FROM crdt_snapshots WHERE asset_id = $3";
    assert_eq!(
        exec(&mut holder, pin, &[Uuid::now_v7(), blob, other]).await,
        1
    );
    commit(holder).await;

    let (status, body) = registration.await.unwrap();
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(world.reservations(blob).await, 0);
    world.finish().await;
}

#[tokio::test]
async fn an_image_in_use_is_counted_once_and_survives_prune_and_reclaim() {
    let world = World::new().await;
    let (source, blob) = world.source().await;
    let (target, third) = (world.doc().await, world.doc().await);
    let request = paste(&world.owner, target, blob, source);
    world.ok(request, StatusCode::CREATED).await;
    assert_eq!(world.reserved_bytes().await, SIZE);

    let editor = Editor::default();
    world
        .compact(target, &editor.image(blob), CompactKind::Working)
        .await;
    assert_eq!(world.reservations(blob).await, 0);
    assert_eq!(world.reserved_bytes().await, 0);
    assert_eq!(
        world.used_bytes().await,
        world.snapshot_bytes().await + SIZE
    );

    // A pinned blob is already counted: registering it again reserves nothing.
    let request = paste(&world.owner, third, blob, target);
    world.ok(request, StatusCode::CREATED).await;
    assert_eq!(world.reservations(blob).await, 0);

    achilles_workspace::storage::prune_expired_committed(&world.pool, world.org_id)
        .await
        .unwrap();
    assert!(world.reclaim_when_due(blob).await >= 1);
    assert_kept(&world, blob, 3).await;
    world
        .ok(download(&world.owner, target, blob), StatusCode::OK)
        .await;
    world.finish().await;
}

#[tokio::test]
async fn an_image_that_leaves_the_document_goes_unless_a_checkpoint_still_names_it() {
    for (first, kept) in [
        (CompactKind::Working, false),
        (CompactKind::Checkpoint, true),
    ] {
        let world = World::new().await;
        let (source, blob) = world.source().await;
        let target = world.doc().await;
        let request = paste(&world.owner, target, blob, source);
        world.ok(request, StatusCode::CREATED).await;

        let editor = Editor::default();
        world.compact(target, &editor.image(blob), first).await;
        world
            .compact(target, &editor.clear(), CompactKind::Working)
            .await;
        assert!(world.reclaim_when_due(blob).await >= 1);

        if kept {
            assert_kept(&world, blob, 2).await;
        } else {
            assert_gone(&world, blob).await;
        }
        world.finish().await;
    }
}

#[tokio::test]
async fn a_pinned_blob_with_a_reservation_is_counted_once() {
    let world = World::new().await;
    let blob = world.blob().await;
    let asset = world.doc().await;
    world
        .compact(asset, &Editor::default().image(blob), CompactKind::Working)
        .await;
    let pinned = world.snapshot_bytes().await + SIZE;
    assert_eq!(world.used_bytes().await, pinned);

    let reserve = "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, \
                   expires_at) VALUES ($1, $2, 4096, now() + interval '1 hour')";
    world.exec(reserve, &[world.org_id, blob]).await;
    let ledger = "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, 4096) \
                  ON CONFLICT (org_id) DO UPDATE SET reserved_bytes = 4096";
    world.exec(ledger, &[world.org_id]).await;
    assert_eq!(world.used_bytes().await, pinned);
    world.finish().await;
}

#[tokio::test]
async fn a_blob_a_drive_file_already_counts_is_registered_without_a_reservation() {
    let world = World::new().await;
    let (source, blob) = world.source().await;
    let target = world.doc().await;
    let refs = "INSERT INTO workspace_blob_refs (org_id, blob_id, size_bytes, live_ref_count, \
                trashed_ref_count) VALUES ($1, $2, 4096, 1, 0)";
    world.exec(refs, &[world.org_id, blob]).await;
    let ledger = "INSERT INTO workspace_org_storage (org_id, active_blob_bytes) VALUES ($1, 4096) \
                  ON CONFLICT (org_id) DO UPDATE SET active_blob_bytes = 4096";
    world.exec(ledger, &[world.org_id]).await;

    let request = paste(&world.owner, target, blob, source);
    world.ok(request, StatusCode::CREATED).await;
    assert_eq!(world.reservations(blob).await, 0);
    assert_eq!(world.used_bytes().await, SIZE);
    world.finish().await;
}

#[tokio::test]
async fn cancelling_a_registered_upload_is_409_and_keeps_its_reservation() {
    let world = World::new().await;
    let (source, blob) = world.source().await;
    let target = world.doc().await;
    let request = paste(&world.owner, target, blob, source);
    world.ok(request, StatusCode::CREATED).await;

    let cancel = call(&world.uploader, "DELETE", format!("/v1/blobs/{blob}"), None);
    let (status, body) = world.send(cancel).await;
    assert_eq!(
        (status, error_code(&body)),
        (StatusCode::CONFLICT, "conflict")
    );
    assert_eq!(world.reservations(blob).await, 1);
    assert_eq!(world.reserved_bytes().await, SIZE);
    world.finish().await;
}

#[tokio::test]
async fn registrations_go_with_their_asset_and_with_their_organization() {
    let world = World::new().await;
    let (asset, blob) = world.source().await;
    let (_, other) = world.source().await;

    let purge = "DELETE FROM workspace_assets WHERE id = $1";
    assert_eq!(world.exec(purge, &[asset]).await, 1);
    assert_eq!(world.registrations(blob).await, 0);
    assert_eq!(world.registrations(other).await, 1);

    // NO ACTION on the blob key still lets the organization go: both rows vanish together.
    let org = "DELETE FROM organizations WHERE id = $1";
    assert_eq!(world.exec(org, &[world.org_id]).await, 1);
    assert_eq!(world.registrations(other).await, 0);
    assert_eq!(world.blobs(other).await, 0);
    world.finish().await;
}

#[tokio::test]
async fn a_group_removal_waits_until_a_running_duplicate_has_copied_the_images() {
    let world = World::new().await;
    let member = world.member("mira@acme.test").await;
    let (source, blob) = world.source().await;
    let group = world.group_grant(source, &member, "viewer").await;

    // The duplicate has judged the member and stops at its copy of the registrations.
    let (mut holder, holder_pid) = world.holder().await;
    exec(
        &mut holder,
        "LOCK TABLE workspace_asset_images IN ACCESS EXCLUSIVE MODE",
        &[],
    )
    .await;
    let uri = format!("/v1/workspace/assets/{source}/duplicate");
    let request = call(&member, "POST", uri, Some(serde_json::json!({})));
    let (duplicate_pid, duplicate) = world.behind(holder_pid, request).await;
    let uri = format!("/v1/user-groups/{group}/members/{}", member.id);
    let request = call(&world.owner, "DELETE", uri, None);
    let (_, removal) = world.behind(duplicate_pid, request).await;
    commit(holder).await;

    let (status, body) = duplicate.await.unwrap();
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let (status, body) = removal.await.unwrap();
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    assert_eq!(world.registrations(blob).await, 2);
    world
        .ok(download(&member, source, blob), StatusCode::NOT_FOUND)
        .await;
    world.finish().await;
}

#[tokio::test]
async fn a_download_refuses_a_viewer_deactivated_after_the_session_check() {
    let world = World::new().await;
    let member = world.member("mira@acme.test").await;
    let (asset, blob) = world.source().await;
    let unseen = world.doc().await;
    world.grant(asset, "mira@acme.test", "viewer").await;
    let service = world.workspace();
    // What the session check handed the request, before the deactivation committed.
    let caller = WorkspaceCaller {
        user_id: member.id,
        org_id: world.org_id,
        role: OrgRole::Member,
        request_id: None,
    };
    service
        .resolve_image_download(&caller, asset, blob)
        .await
        .unwrap();

    let deactivate = "UPDATE org_members SET deactivated_at = now() \
                      WHERE org_id = $1 AND user_id = $2";
    assert_eq!(world.exec(deactivate, &[world.org_id, member.id]).await, 1);

    let refused = service.resolve_image_download(&caller, asset, blob).await;
    assert!(
        matches!(refused, Err(WorkspaceError::PermissionDenied)),
        "{refused:?}"
    );
    // Without a view the answer stays 404.
    let refused = service.resolve_image_download(&caller, unseen, blob).await;
    assert!(
        matches!(refused, Err(WorkspaceError::NotFound)),
        "{refused:?}"
    );
    world.finish().await;
}
