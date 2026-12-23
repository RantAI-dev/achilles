//! Who may see a job or get an asset from it, also while that changes under a running job.

use achilles_office::{OfficeError, OfficeImportJobView};
use axum::http::StatusCode;
use serde_json::json;
use sqlx::Row;
use tokio::task::JoinHandle;
use uuid::Uuid;

use super::support::{Person, World, XLSX, error_code, send};

type Running = JoinHandle<Option<Result<OfficeImportJobView, OfficeError>>>;

/// A job of a new member into My Drive, its child held.
async fn held_job(world: &World) -> (Person, Uuid, Uuid, Running) {
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let (job, source) = world.queued(&budi, None).await;
    world.child.hold();
    let running = tokio::spawn(world.imports.clone().run_next());
    world.child.started().await;
    (budi, job, source, running)
}

#[tokio::test]
async fn a_deactivation_waits_for_the_settlement_that_judged_the_person() {
    let world = World::new().await;
    let (budi, _, source, running) = held_job(&world).await;
    // The settlement stops at the storage row, after it judged the person.
    let mut storage = world.pool.begin().await.unwrap();
    sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(world.org_id)
        .fetch_one(&mut *storage)
        .await
        .unwrap();
    world.child.release(1);
    world.wait_until_blocked(1).await;
    let (app, owner) = (world.app(), world.owner.clone());
    let uri = format!("/v1/admin/users/{}/deactivate", budi.id);
    let deactivating = tokio::spawn(async move { send(app, owner, "POST", &uri, None).await });
    world.wait_until_blocked(2).await;
    storage.commit().await.unwrap();
    let run = running.await.unwrap().unwrap().unwrap();
    assert_eq!(run.status.as_str(), "succeeded", "{run:?}");
    let (status, body) = deactivating.await.unwrap();
    assert!(status.is_success(), "{status}: {body}");
    assert_eq!(world.assets().await, 1);
    assert!(!world.reserved(source).await);
    world.finish().await;
}

/// `change` is written first and committed once the settlement waits for the membership row.
async fn changed_before_the_settlement_locks(change: &'static str) {
    let world = World::new().await;
    let (budi, job, source, running) = held_job(&world).await;
    let mut removal = world.pool.begin().await.unwrap();
    sqlx::query(change)
        .bind(budi.id)
        .execute(&mut *removal)
        .await
        .unwrap();
    world.child.release(1);
    world.wait_until_blocked(1).await;
    removal.commit().await.unwrap();
    running.await.unwrap().unwrap().unwrap();
    let ended = sqlx::query("SELECT status, error_code FROM office_import_jobs WHERE id = $1")
        .bind(job)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(ended.get::<String, _>("status"), "failed");
    assert_eq!(ended.get::<String, _>("error_code"), "permission_denied");
    world.assert_nothing_left(source).await;
    world.finish().await;
}

#[tokio::test]
async fn a_deactivation_that_commits_first_leaves_no_asset() {
    changed_before_the_settlement_locks(
        "UPDATE org_members SET deactivated_at = now() WHERE user_id = $1",
    )
    .await;
}

#[tokio::test]
async fn a_change_to_guest_that_commits_first_leaves_no_asset() {
    changed_before_the_settlement_locks("UPDATE org_members SET role = 'guest' WHERE user_id = $1")
        .await;
}

/// The reserved bytes of an upload and when the reservation ends.
async fn reservation(world: &World, blob: Uuid) -> (i64, String) {
    sqlx::query_as(
        "SELECT size_bytes, expires_at::text FROM workspace_upload_reservations \
         WHERE blob_id = $1",
    )
    .bind(blob)
    .fetch_one(&world.pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn somebody_elses_upload_answers_like_an_unknown_one() {
    let world = World::new().await;
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let open = world.space("Company news", "company").await;
    sqlx::query("UPDATE workspace_spaces SET default_access = 'view' WHERE id = $1")
        .bind(open)
        .execute(&world.pool)
        .await
        .unwrap();
    let (_, imported) = world.queued(&world.owner, None).await;
    let waiting = world.upload(&world.owner, "Budget.xlsx", XLSX).await;
    let reserved = reservation(&world, waiting).await;
    for space in [Some(open), None] {
        let ask = |blob: Uuid| json!({ "blobId": blob, "format": "xlsx", "spaceId": space });
        let (unknown, unknown_body) = world.start(&budi, ask(Uuid::now_v7())).await;
        for theirs in [imported, waiting] {
            let (foreign, foreign_body) = world.start(&budi, ask(theirs)).await;
            assert_eq!(
                (foreign, error_code(&foreign_body)),
                (unknown, error_code(&unknown_body)),
                "into {space:?}"
            );
        }
    }
    let jobs = "SELECT count(*) FROM office_import_jobs WHERE source_blob_id = $1";
    assert_eq!(world.count(jobs, waiting).await, 0);
    assert_eq!(reservation(&world, waiting).await, reserved);
    world.finish().await;
}

#[tokio::test]
async fn a_person_of_another_organization_finds_neither_the_job_nor_the_upload() {
    let world = World::new().await;
    let (job, blob) = world.queued(&world.owner, None).await;
    let outsider = world.outsider().await;
    let uri = format!("/v1/office/imports/{job}");
    let (status, refused) = world.request(&outsider, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    let (status, refused) = world.cancel(&outsider, job).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    let unused = world.upload(&world.owner, "Budget.xlsx", XLSX).await;
    for theirs in [blob, unused] {
        let body = json!({ "blobId": theirs, "format": "xlsx" });
        let (status, refused) = world.start(&outsider, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    }
    assert_eq!(world.job(&world.owner, job).await["status"], "queued");
    world.finish().await;
}
