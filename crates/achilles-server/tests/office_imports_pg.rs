#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Office imports against PostgreSQL: the routes through an in-process router, and the jobs run
//! by the service boot builds, with a stub importer and a child the test drives; `registered` runs
//! the registered importers with the real child. Needs
//! `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[path = "office_imports_pg/fakes.rs"]
mod fakes;

#[path = "office_imports_pg/support.rs"]
mod support;

#[path = "office_imports_pg/access.rs"]
mod access;

#[path = "office_imports_pg/jobs.rs"]
mod jobs;

#[path = "office_imports_pg/pictures.rs"]
mod pictures;

#[path = "office_imports_pg/registered.rs"]
mod registered;

use axum::http::StatusCode;
use serde_json::{Value, json};
use support::{CSV, LIMIT, World, XLSX, error_code, id_of, send};
use uuid::Uuid;

fn field(body: &Value) -> &str {
    body["error"]["errors"][0]["field"]
        .as_str()
        .unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_request_sent_again_gets_its_job_and_another_value_conflicts() {
    let world = World::new().await;
    let space = world.space("Office budget", "company").await;
    let blob = world.upload(&world.owner, "Budget 2027.xlsx", XLSX).await;
    let body = json!({ "blobId": blob, "format": "xlsx" });
    let (status, job) = world.start(&world.owner, body.clone()).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{job}");
    assert_eq!(job["status"], "queued");
    assert_eq!(job["title"], "Budget 2027");
    assert_eq!(job["spaceId"], Value::Null);
    assert_eq!(job["dropped"], json!([]));
    assert_eq!(job["error"], Value::Null);

    for same in [
        body.clone(),
        json!({ "blobId": blob, "format": "xlsx", "title": "Budget 2027", "spaceId": null }),
    ] {
        let (status, again) = world.start(&world.owner, same).await;
        assert_eq!(status, StatusCode::OK, "{again}");
        assert_eq!(id_of(&again), id_of(&job));
    }
    for other in [
        json!({ "blobId": blob, "format": "xlsx", "title": "Other" }),
        json!({ "blobId": blob, "format": "csv" }),
        json!({ "blobId": blob, "format": "xlsx", "spaceId": space }),
    ] {
        let (status, refused) = world.start(&world.owner, other).await;
        assert_eq!(status, StatusCode::CONFLICT, "{refused}");
        assert_eq!(error_code(&refused), "conflict");
    }

    // Also after the job ended and its source is gone.
    world.imports.clone().run_next().await.unwrap().unwrap();
    sqlx::query("DELETE FROM blobs WHERE id = $1")
        .bind(blob)
        .execute(&world.pool)
        .await
        .unwrap();
    let (status, ended) = world.start(&world.owner, body).await;
    assert_eq!(status, StatusCode::OK, "{ended}");
    assert_eq!(ended["status"], "succeeded");
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_same_request_twice_at_once_makes_one_job() {
    let world = World::new().await;
    for round in 0..10 {
        let blob = world.upload(&world.owner, "Budget.xlsx", XLSX).await;
        let body = json!({ "blobId": blob, "format": "xlsx" });
        let ask = || {
            let app = world.app();
            let who = world.owner.clone();
            let body = body.clone();
            tokio::spawn(
                async move { send(app, who, "POST", "/v1/office/imports", Some(body)).await },
            )
        };
        let (first, second) = tokio::join!(ask(), ask());
        let ((one, first), (two, second)) = (first.unwrap(), second.unwrap());
        let mut statuses = [one.as_u16(), two.as_u16()];
        statuses.sort_unstable();
        assert_eq!(statuses, [200, 202], "round {round}: {first} {second}");
        assert_eq!(id_of(&first), id_of(&second));
        let (status, _) = world.cancel(&world.owner, id_of(&first)).await;
        assert_eq!(status, StatusCode::OK);
    }
    world.finish().await;
}

#[tokio::test]
async fn another_persons_upload_and_job_are_not_found() {
    let world = World::new().await;
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let blob = world.upload(&world.owner, "Budget.xlsx", XLSX).await;
    let body = json!({ "blobId": blob, "format": "xlsx" });
    let (status, refused) = world.start(&budi, body.clone()).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");

    let (status, job) = world.start(&world.owner, body.clone()).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{job}");
    let id = id_of(&job);
    // The repeat rule does not answer another person with the job.
    let (status, refused) = world.start(&budi, body).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    let uri = format!("/v1/office/imports/{id}");
    let (status, refused) = world.request(&budi, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    let (status, refused) = world.cancel(&budi, id).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    assert_eq!(world.job(&world.owner, id).await["status"], "queued");
    world.finish().await;
}

#[tokio::test]
async fn the_right_to_add_is_checked_as_for_an_upload() {
    let world = World::new().await;
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let hidden = world.space("Board", "private").await;
    let open = world.space("Company news", "company").await;
    sqlx::query("UPDATE workspace_spaces SET default_access = 'view' WHERE id = $1")
        .bind(open)
        .execute(&world.pool)
        .await
        .unwrap();
    let blob = world.upload(&budi, "Budget.xlsx", XLSX).await;
    for (space, status) in [
        (Some(hidden), StatusCode::NOT_FOUND),
        (Some(open), StatusCode::FORBIDDEN),
    ] {
        let body = json!({ "blobId": blob, "format": "xlsx", "spaceId": space });
        let (got, refused) = world.start(&budi, body).await;
        assert_eq!(got, status, "{refused}");
    }
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE user_id = $1")
        .bind(budi.id)
        .execute(&world.pool)
        .await
        .unwrap();
    let body = json!({ "blobId": blob, "format": "xlsx" });
    let (status, refused) = world.start(&budi, body).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    assert_eq!(error_code(&refused), "permission_denied");
    let jobs: i64 = sqlx::query_scalar("SELECT count(*) FROM office_import_jobs")
        .fetch_one(&world.pool)
        .await
        .unwrap();
    assert_eq!(jobs, 0);
    world.finish().await;
}

#[tokio::test]
async fn a_wrong_field_and_a_wrong_file_are_refused_at_once() {
    let world = World::new().await;
    let blob = world.upload(&world.owner, "Budget.xlsx", XLSX).await;
    for (body, at) in [
        (json!({ "blobId": "x", "format": "xlsx" }), "/blobId"),
        (json!({ "blobId": blob, "format": "pdf" }), "/format"),
        // No importer is registered for Word here.
        (json!({ "blobId": blob, "format": "docx" }), "/format"),
        (
            json!({ "blobId": blob, "format": "xlsx", "title": " " }),
            "/title",
        ),
        (
            json!({ "blobId": blob, "format": "xlsx", "spaceId": "x" }),
            "/spaceId",
        ),
    ] {
        let (status, refused) = world.start(&world.owner, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
        assert_eq!(field(&refused), at, "{refused}");
    }

    let not_zip = world.upload(&world.owner, "Budget.xlsx", CSV).await;
    let picture = world
        .upload(&world.owner, "Prices.csv", b"\x89PNG\r\n\x1a\n0000IHDR")
        .await;
    for (blob, format) in [(not_zip, "xlsx"), (picture, "csv")] {
        let body = json!({ "blobId": blob, "format": format });
        let (status, refused) = world.start(&world.owner, body).await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{refused}");
    }
    // The size of the row is judged before any byte is read.
    let large = world
        .blob_row(&world.owner, "Prices.csv", 10 * 1024 * 1024 + 1)
        .await;
    let body = json!({ "blobId": large, "format": "csv" });
    let (status, refused) = world.start(&world.owner, body).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{refused}");

    let unknown = json!({ "blobId": Uuid::now_v7(), "format": "xlsx" });
    let (status, refused) = world.start(&world.owner, unknown).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    world.finish().await;
}

#[tokio::test]
async fn a_drive_file_is_not_imported_and_an_import_is_not_attached() {
    let world = World::new().await;
    let filed = world.upload(&world.owner, "Budget.xlsx", XLSX).await;
    let attach = json!({ "blobId": filed });
    let (status, file) = world
        .request(&world.owner, "POST", "/v1/workspace/files", Some(attach))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{file}");
    let body = json!({ "blobId": filed, "format": "xlsx" });
    let (status, refused) = world.start(&world.owner, body).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");

    let (_, source) = world.queued(&world.owner, None).await;
    let attach = json!({ "blobId": source });
    let (status, refused) = world
        .request(&world.owner, "POST", "/v1/workspace/files", Some(attach))
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert!(world.reserved(source).await);
    world.finish().await;
}

#[tokio::test]
async fn a_full_organization_refuses_a_source_that_lost_its_reservation() {
    let world = World::new().await;
    let blob = world.upload(&world.owner, "Budget.xlsx", XLSX).await;
    sqlx::query("DELETE FROM workspace_upload_reservations WHERE blob_id = $1")
        .bind(blob)
        .execute(&world.pool)
        .await
        .unwrap();
    world.set_used_bytes(LIMIT).await;
    let body = json!({ "blobId": blob, "format": "xlsx" });
    let (status, refused) = world.start(&world.owner, body.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(error_code(&refused), "workspace_storage_limit_reached");

    // With room again the source is reserved again.
    world.set_used_bytes(0).await;
    let (status, job) = world.start(&world.owner, body).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{job}");
    assert!(world.reserved(blob).await);
    world.finish().await;
}

#[tokio::test]
async fn one_person_has_ten_jobs_waiting_at_most() {
    let world = World::new().await;
    let (first, first_blob) = world.queued(&world.owner, None).await;
    for _ in 1..10 {
        world.queued(&world.owner, None).await;
    }
    let blob = world.upload(&world.owner, "Budget.xlsx", XLSX).await;
    let body = json!({ "blobId": blob, "format": "xlsx" });
    let (status, refused) = world.start(&world.owner, body.clone()).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{refused}");
    assert_eq!(error_code(&refused), "rate_limited");
    let again = json!({ "blobId": first_blob, "format": "xlsx" });
    let (status, job) = world.start(&world.owner, again).await;
    assert_eq!((status, id_of(&job)), (StatusCode::OK, first), "{job}");
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    world.queued(&budi, None).await;
    world.finish().await;
}

/// Both requests look for the job before either has queued it, and nine are waiting already.
#[tokio::test]
async fn the_tenth_request_sent_twice_at_once_queues_one_job() {
    let world = World::new().await;
    for _ in 0..9 {
        world.queued(&world.owner, None).await;
    }
    let blob = world.upload(&world.owner, "Budget.xlsx", XLSX).await;
    let body = json!({ "blobId": blob, "format": "xlsx" });
    let mut storage = world.pool.begin().await.unwrap();
    sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(world.org_id)
        .fetch_one(&mut *storage)
        .await
        .unwrap();
    let ask = || {
        let app = world.app();
        let who = world.owner.clone();
        let body = body.clone();
        tokio::spawn(async move { send(app, who, "POST", "/v1/office/imports", Some(body)).await })
    };
    let (first, second) = (ask(), ask());
    world.wait_until_blocked(2).await;
    storage.commit().await.unwrap();
    let ((one, first), (two, second)) = (first.await.unwrap(), second.await.unwrap());
    let mut statuses = [one.as_u16(), two.as_u16()];
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 202], "{first} {second}");
    assert_eq!(id_of(&first), id_of(&second));
    world.finish().await;
}

#[tokio::test]
async fn a_repeat_does_not_depend_on_the_formats_of_this_server() {
    let world = World::new().await;
    let (job, blob) = world.queued(&world.owner, None).await;
    // As a server that imports the format queued it.
    sqlx::query("UPDATE office_import_jobs SET format = 'pptx' WHERE id = $1")
        .bind(job)
        .execute(&world.pool)
        .await
        .unwrap();
    let body = json!({ "blobId": blob, "format": "pptx" });
    let (status, again) = world.start(&world.owner, body).await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(id_of(&again), job);
    world.finish().await;
}

#[tokio::test]
async fn an_upload_that_is_an_image_of_a_document_is_not_imported() {
    let world = World::new().await;
    world.queued(&world.owner, None).await;
    let run = world.imports.clone().run_next().await.unwrap().unwrap();
    let blob = world.upload(&world.owner, "Budget.xlsx", XLSX).await;
    sqlx::query(
        "INSERT INTO workspace_asset_images (org_id, asset_id, blob_id, width, height) \
         VALUES ($1, $2, $3, 640, 480)",
    )
    .bind(world.org_id)
    .bind(run.result_asset_id.unwrap())
    .bind(blob)
    .execute(&world.pool)
    .await
    .unwrap();
    let body = json!({ "blobId": blob, "format": "xlsx" });
    let (status, refused) = world.start(&world.owner, body).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(error_code(&refused), "conflict");
    world.finish().await;
}
