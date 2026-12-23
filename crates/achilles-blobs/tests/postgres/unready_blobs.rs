//! A blob that is not `ready`, in each state it can be in, against every reader in this crate:
//! the service, the server-side readers, `blob.reclaim` and the clean-up of single uploads.

use achilles_blobs::{
    BlobCleanupConfig, BlobReclaimHandler, BlobStatus, DownloadOptions, PendingCleanupReport,
    lock_ready_blob, run_pending_cleanup_once,
};
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use bytes::Bytes;

use super::orphan_keys::{deps, queued_keys};
use super::unready::{Unready, unready_blob, upload_row};
use super::*;

async fn org_with_member(f: &Fixture) -> (Uuid, Uuid, Caller) {
    let org = f.create_org("Unready Org").await;
    let user = f.create_user(org, "member").await;
    (org, user, caller(org, user, false))
}

/// The status of the blob and the state of its upload row, if either is still there.
async fn rows(f: &Fixture, id: Uuid) -> (Option<String>, Option<String>) {
    sqlx::query_as(
        "SELECT (SELECT status FROM blobs WHERE id = $1), \
         (SELECT state FROM blob_multipart_uploads WHERE blob_id = $1)",
    )
    .bind(id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

async fn count(f: &Fixture, sql: &'static str, id: Uuid) -> i64 {
    sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap()
}

/// What the upload routes leave once a multipart blob has been checked.
async fn make_ready(f: &Fixture, org: Uuid, id: Uuid) -> String {
    let key = format!("blobs/{org}/{id}/parts");
    sqlx::query("UPDATE blob_multipart_uploads SET state = 'ready' WHERE blob_id = $1")
        .bind(id)
        .execute(&f.db.pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE blobs SET status = 'ready', sha256 = $2, storage_key = $3, uploaded_at = now() \
         WHERE id = $1",
    )
    .bind(id)
    .bind(vec![7_u8; 32])
    .bind(&key)
    .execute(&f.db.pool)
    .await
    .unwrap();
    f.store.put(&key, b"joined", "image/png", "photo.png");
    key
}

fn conflict<T: std::fmt::Debug>(outcome: Result<T, BlobError>, what: &str) {
    let error = ApiError::from(outcome.expect_err(what));
    assert_eq!(
        (error.status(), error.code()),
        (409, ErrorCode::Conflict),
        "{what}: {error:?}"
    );
}

#[tokio::test]
async fn the_service_refuses_an_unready_multipart_blob_and_changes_nothing() {
    let f = Fixture::new().await;
    let (org, user, me) = org_with_member(&f).await;
    for kind in Unready::MULTIPART {
        let id = unready_blob(&f.db.pool, org, user, kind).await;
        let before = rows(&f, id).await;

        conflict(f.service.get(&me, id).await, "get");
        conflict(f.service.complete(&me, id).await, "complete");
        conflict(f.service.download(&me, id).await, "download");
        conflict(f.service.cancel(&me, id).await, "cancel");

        assert_eq!(rows(&f, id).await, before, "{kind:?}");
        assert_eq!(before.0.as_deref(), Some(kind.status()));
        // The room media route asks this only for ownership; the attach then judges the status,
        // and a missing digest must not turn into a 500.
        let owned = f.service.get_owned(&me, id).await.unwrap();
        assert_eq!(owned.blob.status.as_str(), kind.status());
        assert_eq!(owned.blob.sha256, "");
    }
    // The routes never reach the store for one.
    assert_eq!(f.store.s3_calls(), (0, 0, 0));
    assert_eq!(f.store.deletes(), Vec::<String>::new());

    // A single pending blob answers as before.
    let id = unready_blob(&f.db.pool, org, user, Unready::SinglePending).await;
    assert_eq!(
        f.service.get(&me, id).await.unwrap().status,
        BlobStatus::Pending
    );
    conflict(f.service.download(&me, id).await, "download");
    f.service.cancel(&me, id).await.unwrap();
    assert_eq!(rows(&f, id).await, (None, None));
    f.finish().await;
}

#[tokio::test]
async fn the_service_serves_a_multipart_blob_once_it_is_ready() {
    let f = Fixture::new().await;
    let (org, user, me) = org_with_member(&f).await;
    let id = unready_blob(&f.db.pool, org, user, Unready::Verifying).await;
    make_ready(&f, org, id).await;

    let blob = f.service.get(&me, id).await.unwrap();
    assert_eq!(
        (blob.status, blob.sha256),
        (BlobStatus::Ready, "07".repeat(32))
    );
    let completed = f.service.complete(&me, id).await.unwrap();
    assert_eq!(completed.status, BlobStatus::Ready);
    f.service.download(&me, id).await.unwrap();
    f.service.cancel(&me, id).await.unwrap();
    assert_eq!(
        rows(&f, id).await,
        (Some("ready".to_owned()), Some("ready".to_owned()))
    );
    f.finish().await;
}

#[tokio::test]
async fn server_side_readers_refuse_every_unready_blob() {
    let f = Fixture::new().await;
    let (org, user, me) = org_with_member(&f).await;
    for kind in Unready::ALL {
        let id = unready_blob(&f.db.pool, org, user, kind).await;

        let mut tx = f.db.pool.begin().await.unwrap();
        conflict(lock_ready_blob(&mut tx, org, id).await, "lock_ready_blob");
        tx.rollback().await.unwrap();
        conflict(f.service.probe_raster(org, id).await, "probe_raster");
        conflict(
            f.service.download_attachment(&me, org, id).await,
            "download_attachment",
        );
        let options = DownloadOptions {
            disposition: ContentDisposition::Inline,
            use_detected_type: false,
            share_link_id: None,
            asset_id: None,
            filename: None,
        };
        conflict(
            f.service.download_with_options(&me, org, id, options).await,
            "download_with_options",
        );
        let bytes = Bytes::from_static(b"\x89PNG\r\n\x1a\n");
        conflict(
            f.service
                .create_ready(&me, id, "photo.png", "image/png", bytes)
                .await,
            "create_ready",
        );
    }
    assert!(f.store.keys().is_empty());
    f.finish().await;
}

/// A due `blob.reclaim` for `id`, run once. Returns the job's status.
async fn reclaim(f: &Fixture, org: Uuid, id: Uuid) -> String {
    let job = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, payload, run_at) \
         VALUES ($1, $2, 'blob.reclaim', $3, now() - interval '1 second')",
    )
    .bind(job)
    .bind(org)
    .bind(serde_json::json!({ "blobId": id }))
    .execute(&f.db.pool)
    .await
    .unwrap();
    let registry = JobRegistry::new()
        .register(Arc::new(BlobReclaimHandler::new()))
        .unwrap();
    run_due_jobs_for_org(&f.db.pool, &registry, org, None, 0, 10)
        .await
        .unwrap();
    sqlx::query_scalar("SELECT status FROM scheduled_jobs WHERE id = $1")
        .bind(job)
        .fetch_one(&f.db.pool)
        .await
        .unwrap()
}

const DELETE_JOBS: &str = "SELECT count(*) FROM scheduled_jobs \
    WHERE kind = 'blob.delete_object' AND org_id = $1";
const TUPLES: &str = "SELECT count(*) FROM permission_tuples WHERE object_id = $1";

#[tokio::test]
async fn reclaim_leaves_an_unready_multipart_blob_to_its_upload() {
    let f = Fixture::new().await;
    let (org, user, _) = org_with_member(&f).await;
    for kind in Unready::MULTIPART {
        let id = unready_blob(&f.db.pool, org, user, kind).await;
        let before = rows(&f, id).await;

        assert_eq!(reclaim(&f, org, id).await, "completed", "{kind:?}");

        assert_eq!(rows(&f, id).await, before, "{kind:?}");
        assert_eq!(count(&f, TUPLES, id).await, 2);
    }
    assert_eq!(count(&f, DELETE_JOBS, org).await, 0);
    assert!(queued_keys(&f.db.pool).await.is_empty());

    // Once it is ready it goes as a single blob does, and its upload row with it.
    let id = unready_blob(&f.db.pool, org, user, Unready::Verifying).await;
    let key = make_ready(&f, org, id).await;
    assert_eq!(reclaim(&f, org, id).await, "completed");
    assert_eq!(rows(&f, id).await, (None, None));
    assert_eq!(count(&f, TUPLES, id).await, 0);
    let delete: String = sqlx::query_scalar(
        "SELECT payload->>'storageKey' FROM scheduled_jobs WHERE kind = 'blob.delete_object'",
    )
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(delete, key);
    assert!(queued_keys(&f.db.pool).await.is_empty());
    f.finish().await;
}

#[tokio::test]
async fn the_single_upload_expiry_ignores_multipart_blobs() {
    let f = Fixture::new().await;
    let (org, user, _) = org_with_member(&f).await;
    let single = unready_blob(&f.db.pool, org, user, Unready::SinglePending).await;
    let open = unready_blob(&f.db.pool, org, user, Unready::Pending).await;
    // A start that crashed before its upload row was written.
    let no_upload = unready_blob(&f.db.pool, org, user, Unready::Pending).await;
    sqlx::query("DELETE FROM blob_multipart_uploads WHERE blob_id = $1")
        .bind(no_upload)
        .execute(&f.db.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM blob_orphan_keys")
        .execute(&f.db.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE blobs SET expires_at = now() - interval '2 hours'")
        .execute(&f.db.pool)
        .await
        .unwrap();

    let report = run_pending_cleanup_once(&deps(&f, f.store.clone()), BlobCleanupConfig::DEFAULT)
        .await
        .unwrap();

    assert_eq!(
        report,
        PendingCleanupReport {
            deleted: 1,
            ..Default::default()
        }
    );
    assert_eq!(rows(&f, single).await.0, None);
    assert_eq!(rows(&f, open).await.0.as_deref(), Some("pending"));
    assert_eq!(rows(&f, no_upload).await.0.as_deref(), Some("pending"));
    assert_eq!(queued_keys(&f.db.pool).await, [staging_key(org, single)]);
    f.finish().await;
}

/// Sets `state` on a fresh upload row whose blob is `pending`, and returns its blob and key.
pub(super) async fn upload_in(f: &Fixture, org: Uuid, user: Uuid, state: &str) -> (Uuid, String) {
    let id = unready_blob(&f.db.pool, org, user, Unready::Pending).await;
    sqlx::query("DELETE FROM blob_multipart_uploads WHERE blob_id = $1")
        .bind(id)
        .execute(&f.db.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM blob_orphan_keys")
        .execute(&f.db.pool)
        .await
        .unwrap();
    let key = format!("blobs/{org}/{id}/{state}");
    upload_row(&f.db.pool, org, id, &key, state).await;
    (id, key)
}
