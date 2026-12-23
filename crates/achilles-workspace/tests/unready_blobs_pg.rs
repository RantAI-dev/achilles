#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Drive and the upload reservations on blobs that are not `ready`, the ones uploaded in parts
//! included: every use of the bytes is refused as for a pending single upload, and the prune keeps
//! the reservation of an upload that is still running.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "../../achilles-blobs/tests/support/unready.rs"]
mod unready;

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::images::ImageSize;
use achilles_workspace::storage::{PgUploadReservationReleaser, prune_expired_committed};
use achilles_workspace::{WorkspaceError, WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::PgPool;
use uuid::Uuid;

use unready::{Unready, reserve, unready_blob, upload_row};

const MAX_IMAGE_BYTES: u64 = 10_000_000;

fn service(pool: PgPool) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let hooks = WorkspaceHooks::builder()
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .build()
        .unwrap();
    WorkspaceService::new(pool, perm, hooks)
}

/// An organization with one member.
async fn org_with_member(pool: &PgPool) -> (Uuid, Uuid) {
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Parts Org')")
        .bind(org)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Parts Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    (org, user)
}

fn caller(user: Uuid, org: Uuid) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id: org,
        role: OrgRole::Member,
        request_id: None,
    }
}

async fn count(pool: &PgPool, sql: &'static str, org: Uuid) -> i64 {
    sqlx::query_scalar(sql)
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn drive_refuses_every_unready_blob() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let (org, user) = org_with_member(&pool).await;
    let svc = service(pool.clone());
    let who = caller(user, org);

    let picture = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
          detected_type, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 9, 'image/png', 'ready.png', $4, 'ready', 'blobs/ready', \
          'image/png', now() + interval '1 hour', now())",
    )
    .bind(picture)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(user)
    .execute(&pool)
    .await
    .unwrap();
    let file = svc.attach_file(&who, picture, None, None).await.unwrap();
    let version = file.current_version.unwrap().id;
    let doc = svc
        .create_asset(
            &who,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();

    for kind in Unready::ALL {
        let blob = unready_blob(&pool, org, user, kind).await;

        let attached = svc.attach_file(&who, blob, None, None).await;
        assert!(
            matches!(attached, Err(WorkspaceError::Conflict(_))),
            "{kind:?} attach: {attached:?}"
        );
        let thumbnail = svc.commit_thumbnail(&who, file.id, version, blob).await;
        assert!(
            matches!(thumbnail, Err(WorkspaceError::Conflict(_))),
            "{kind:?} thumbnail: {thumbnail:?}"
        );
        // A failed thumbnail releases the upload, so the next checks take a blob of their own.
        let blob = unready_blob(&pool, org, user, kind).await;
        let prepared = svc
            .prepare_image(&who, doc.id, blob, None, MAX_IMAGE_BYTES)
            .await;
        assert!(
            matches!(prepared, Err(WorkspaceError::Conflict(_))),
            "{kind:?} prepare_image: {prepared:?}"
        );
        let size = ImageSize {
            width: 1,
            height: 1,
        };
        let registered = svc
            .register_image(&who, doc.id, blob, None, size, MAX_IMAGE_BYTES)
            .await;
        assert!(
            matches!(registered, Err(WorkspaceError::Conflict(_))),
            "{kind:?} register_image: {registered:?}"
        );
    }

    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM workspace_blob_refs WHERE org_id = $1",
            org
        )
        .await,
        1
    );
    assert_eq!(
        count(
            &pool,
            "SELECT count(*) FROM workspace_asset_images WHERE org_id = $1",
            org
        )
        .await,
        0
    );
    db.finish().await;
}

async fn reserved_blobs(pool: &PgPool, org: Uuid) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT blob_id FROM workspace_upload_reservations WHERE org_id = $1 ORDER BY blob_id",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn prune_keeps_a_reservation_of_a_running_upload() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let (org, user) = org_with_member(&pool).await;

    // Every blob and reservation is an hour past its time.
    let mut running = Vec::new();
    for state in ["open", "completing", "verifying"] {
        let kind = if state == "verifying" {
            Unready::Verifying
        } else {
            Unready::Pending
        };
        let blob = unready_blob(&pool, org, user, kind).await;
        sqlx::query(
            "UPDATE blob_multipart_uploads SET state = $2, next_verify_at = now() \
             WHERE blob_id = $1",
        )
        .bind(blob)
        .bind(state)
        .execute(&pool)
        .await
        .unwrap();
        running.push(blob);
    }
    let failed = unready_blob(&pool, org, user, Unready::Failed).await;
    let single = unready_blob(&pool, org, user, Unready::SinglePending).await;
    // A multipart blob whose upload row is gone, and one that was aborted.
    let no_upload = unready_blob(&pool, org, user, Unready::Pending).await;
    sqlx::query("DELETE FROM blob_multipart_uploads WHERE blob_id = $1")
        .bind(no_upload)
        .execute(&pool)
        .await
        .unwrap();
    let aborted = unready_blob(&pool, org, user, Unready::Pending).await;
    sqlx::query("DELETE FROM blob_multipart_uploads WHERE blob_id = $1")
        .bind(aborted)
        .execute(&pool)
        .await
        .unwrap();
    upload_row(&pool, org, aborted, "blobs/aborted", "aborted").await;
    sqlx::query("UPDATE blobs SET expires_at = now() - interval '1 hour' WHERE org_id = $1")
        .bind(org)
        .execute(&pool)
        .await
        .unwrap();
    for blob in running
        .iter()
        .chain([&failed, &single, &no_upload, &aborted])
    {
        reserve(&pool, org, *blob, -3600).await;
    }

    let outcome = prune_expired_committed(&pool, org).await.unwrap();

    assert_eq!(outcome.released_bytes, 4 * 2048);
    assert_eq!(outcome.blob_ids, [single]);
    running.sort();
    assert_eq!(reserved_blobs(&pool, org).await, running);
    assert_eq!(
        count(
            &pool,
            "SELECT reserved_bytes FROM workspace_org_storage WHERE org_id = $1",
            org
        )
        .await,
        3 * 2048
    );
    db.finish().await;
}
