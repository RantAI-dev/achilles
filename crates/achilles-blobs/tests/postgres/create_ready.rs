//! `create_ready`, the trusted write seed-dev uses: an existing ready blob is returned, a blob in
//! another state is a conflict, a row that appears mid-write wins, and a declared type the bytes
//! do not announce is refused before anything is stored.

use achilles_blobs::{
    Blob, BlobCleanupConfig, BlobCleanupDeps, NoQuota, OrphanDrainReport, drain_orphan_keys,
};
use tokio::sync::Notify;

use super::*;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01";

async fn audit_count(f: &Fixture, id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE object_id = $1 AND action = 'blob.uploaded'",
    )
    .bind(id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

async fn blob_rows(f: &Fixture, id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
        .bind(id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn an_existing_ready_blob_is_returned_without_a_second_write() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let id = Uuid::now_v7();

    let first = f
        .service
        .create_ready(
            &me,
            id,
            "first.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await
        .unwrap();
    let keys = f.store.keys();
    assert_eq!(keys.len(), 1);

    let again = f
        .service
        .create_ready(
            &me,
            id,
            "second.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await
        .unwrap();
    assert_eq!(again.id, first.id);
    assert_eq!(
        again.filename, "first.png",
        "the stored row is returned, not the new name"
    );
    assert_eq!(again.status, BlobStatus::Ready);
    assert_eq!(f.store.keys(), keys, "no new object is written");
    assert_eq!(
        audit_count(&f, id).await,
        1,
        "one upload audit row, from the first write"
    );
    f.finish().await;
}

#[tokio::test]
async fn a_pending_blob_with_the_same_id_is_a_conflict() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let pending = f
        .service
        .create(&me, new_blob("pending.png", "image/png", PNG))
        .await
        .unwrap();

    let result = f
        .service
        .create_ready(
            &me,
            pending.blob.id,
            "pending.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await;
    assert!(matches!(result, Err(BlobError::Conflict)), "{result:?}");
    assert!(
        f.store.keys().is_empty(),
        "nothing is written for a conflict"
    );
    assert_eq!(audit_count(&f, pending.blob.id).await, 0);
    f.finish().await;
}

#[tokio::test]
async fn a_row_that_appears_during_the_write_wins_and_the_copy_is_deleted() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let id = Uuid::now_v7();
    f.store.arm_put_race(RaceRow {
        pool: f.db.pool.clone(),
        org_id,
        id,
        user_id,
        filename: "raced.png",
        bytes: PNG,
        pending: false,
    });

    let blob = f
        .service
        .create_ready(
            &me,
            id,
            "mine.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await
        .unwrap();
    assert_eq!(
        blob.filename, "raced.png",
        "the row that won the race is returned"
    );
    assert_eq!(f.store.deletes().len(), 1, "this write's copy is removed");
    assert_eq!(
        audit_count(&f, id).await,
        0,
        "the losing write writes no audit row"
    );
    assert_eq!(blob_rows(&f, id).await, 1);
    f.finish().await;
}

#[tokio::test]
async fn a_declared_type_the_bytes_do_not_announce_is_refused_before_any_write() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let id = Uuid::now_v7();
    let pdf = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";

    let result = f
        .service
        .create_ready(
            &me,
            id,
            "fake.png",
            "image/png",
            bytes::Bytes::from_static(pdf),
        )
        .await;
    assert!(
        matches!(&result, Err(BlobError::Invalid(errors)) if errors[0].field == "/contentType"),
        "{result:?}"
    );
    assert!(f.store.keys().is_empty(), "no object is stored");
    assert_eq!(blob_rows(&f, id).await, 0, "no row is written");
    assert_eq!(audit_count(&f, id).await, 0);
    f.finish().await;
}

#[tokio::test]
async fn a_nil_id_is_refused_before_any_object_is_written() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let result = f
        .service
        .create_ready(
            &me,
            Uuid::nil(),
            "first.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await;
    assert!(matches!(&result, Err(BlobError::Internal(_))), "{result:?}");
    assert!(
        f.store.keys().is_empty(),
        "a refused id leaves no object behind: {:?}",
        f.store.keys()
    );
    // The check runs before any upload, so nothing is uploaded and then deleted.
    assert!(
        f.store.deletes().is_empty(),
        "nothing is uploaded and then deleted: {:?}",
        f.store.deletes()
    );
    assert_eq!(blob_rows(&f, Uuid::nil()).await, 0, "no row is written");
    f.finish().await;
}

/// A service whose commit answer is lost. With `land` the commit reaches the database when the
/// second notify fires, without it the transaction is rolled back at once.
fn lost_answer_service(f: &Fixture, land: Option<Arc<Notify>>) -> BlobService {
    let store: Arc<dyn ObjectStore> = f.store.clone();
    let landed = Arc::new(Notify::new());
    let done = landed.clone();
    BlobService::new(
        f.db.pool.clone(),
        f.perm.clone(),
        store,
        S3Config {
            endpoint: "http://s3.internal:8333".to_owned(),
            public_endpoint: "https://blobs.example.test".to_owned(),
            bucket: "achilles-test".to_owned(),
            region: "us-east-1".to_owned(),
            access_key_id: "test-key".to_owned(),
            secret_access_key: "test-secret".to_owned(),
            timeout: Duration::from_secs(30),
            upload_ttl: Duration::from_secs(900),
            download_ttl: Duration::from_secs(300),
            max_size_bytes: 26_214_400,
        },
    )
    .with_commit_seam_for_test(Arc::new(move |tx| {
        let (land, done) = (land.clone(), done.clone());
        Box::pin(async move {
            match land {
                Some(land) => {
                    tokio::spawn(async move {
                        land.notified().await;
                        tx.commit().await.unwrap();
                        done.notify_one();
                    });
                }
                None => drop(tx),
            }
            Err(sqlx::Error::Io(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "commit response lost",
            )))
        })
    }))
}

async fn drain(f: &Fixture) -> OrphanDrainReport {
    let deps = BlobCleanupDeps {
        pool: f.db.pool.clone(),
        store: f.store.clone(),
        quota_guard: Arc::new(NoQuota),
    };
    drain_orphan_keys(&deps, BlobCleanupConfig::DEFAULT)
        .await
        .unwrap()
}

async fn make_orphan_keys_due(f: &Fixture) {
    sqlx::query("UPDATE blob_orphan_keys SET next_attempt_at = now() - interval '1 second'")
        .execute(&f.db.pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_lost_answer_of_the_commit_keeps_the_stored_object() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let id = Uuid::now_v7();
    let land = Arc::new(Notify::new());
    let service = lost_answer_service(&f, Some(land.clone()));

    let lost = service
        .create_ready(
            &me,
            id,
            "a.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await;
    assert!(matches!(lost, Err(BlobError::Internal(_))), "{lost:?}");
    assert_eq!(f.store.keys().len(), 1, "the row may still land");

    // The row is not visible yet, so a drain that ran now must not take the key.
    assert_eq!(drain(&f).await.claimed, 0);
    land.notify_one();
    for _ in 0..500 {
        if blob_rows(&f, id).await == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(blob_rows(&f, id).await, 1);

    make_orphan_keys_due(&f).await;
    let report = drain(&f).await;
    assert_eq!((report.dropped_named, report.deleted), (1, 0), "{report:?}");
    assert_eq!(f.store.keys().len(), 1);
}

#[tokio::test]
async fn an_object_whose_row_was_rolled_back_is_deleted_by_the_drain() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let service = lost_answer_service(&f, None);

    let lost = service
        .create_ready(
            &me,
            Uuid::now_v7(),
            "a.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await;
    assert!(lost.is_err(), "{lost:?}");
    assert_eq!(f.store.keys().len(), 1);

    make_orphan_keys_due(&f).await;
    assert_eq!(drain(&f).await.deleted, 1);
    assert!(f.store.keys().is_empty());
}

async fn strict(service: &BlobService, me: &Caller, id: Uuid) -> Result<Blob, BlobError> {
    let bytes = bytes::Bytes::from_static(PNG);
    service
        .create_new_ready_with_quota(me, id, "mine.png", "image/png", bytes)
        .await
}

fn racing(f: &Fixture, org_id: Uuid, user_id: Uuid, id: Uuid) -> RaceRow {
    RaceRow {
        pool: f.db.pool.clone(),
        org_id,
        id,
        user_id,
        filename: "raced.png",
        bytes: PNG,
        pending: false,
    }
}

async fn queued_keys(f: &Fixture) -> Vec<String> {
    sqlx::query_scalar("SELECT storage_key FROM blob_orphan_keys ORDER BY storage_key")
        .fetch_all(&f.db.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_strict_write_needs_an_unused_id() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let id = Uuid::now_v7();
    strict(&f.service, &me, id).await.unwrap();
    let keys = f.store.keys();

    let again = strict(&f.service, &me, id).await;
    assert!(matches!(again, Err(BlobError::Conflict)), "{again:?}");
    assert_eq!(f.store.keys(), keys, "no new object is written");
    assert!(f.store.deletes().is_empty());

    // The lookup sees the caller's organization only, so the insert refuses this one.
    let other_org = f.create_org("Other").await;
    let other = f.create_user(other_org, "member").await;
    let elsewhere = strict(&f.service, &caller(other_org, other, false), id).await;
    assert!(
        matches!(elsewhere, Err(BlobError::Conflict)),
        "{elsewhere:?}"
    );
    assert_eq!(f.store.keys(), keys, "its own object is deleted");
    assert_eq!(f.store.deletes().len(), 1);
    f.finish().await;
}

#[tokio::test]
async fn a_strict_write_is_refused_at_the_insert() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let id = Uuid::now_v7();
    f.store.arm_put_race(racing(&f, org_id, user_id, id));

    let refused = strict(&f.service, &me, id).await;
    assert!(matches!(refused, Err(BlobError::Conflict)), "{refused:?}");
    assert_eq!(f.store.deletes().len(), 1, "its own object is deleted");
    assert!(f.store.keys().is_empty());
    assert!(queued_keys(&f).await.is_empty(), "the delete succeeded");
    assert_eq!(audit_count(&f, id).await, 0);
    assert_eq!(blob_rows(&f, id).await, 1);
    f.finish().await;
}

#[tokio::test]
async fn a_raced_row_that_is_not_ready_is_a_conflict() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let id = Uuid::now_v7();
    f.store.arm_put_race(RaceRow {
        pending: true,
        ..racing(&f, org_id, user_id, id)
    });

    let bytes = bytes::Bytes::from_static(PNG);
    let result = f
        .service
        .create_ready(&me, id, "mine.png", "image/png", bytes)
        .await;
    assert!(matches!(result, Err(BlobError::Conflict)), "{result:?}");
    assert!(f.store.keys().is_empty());
    f.finish().await;
}

#[tokio::test]
async fn an_object_whose_delete_fails_is_queued() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let id = Uuid::now_v7();
    f.store.arm_put_race(racing(&f, org_id, user_id, id));
    f.store.state.lock().unwrap().fail_delete = Some(StoreError::Upstream("s3 down".to_owned()));

    let refused = strict(&f.service, &me, id).await;
    assert!(matches!(refused, Err(BlobError::Conflict)), "{refused:?}");
    let keys = f.store.keys();
    assert_eq!(keys.len(), 1, "the object stayed");
    assert_eq!(queued_keys(&f).await, keys);

    f.store.state.lock().unwrap().fail_delete = None;
    make_orphan_keys_due(&f).await;
    assert_eq!(drain(&f).await.deleted, 1);
    assert!(f.store.keys().is_empty());
    f.finish().await;
}

#[tokio::test]
async fn an_object_whose_write_failed_is_queued() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    f.store.state.lock().unwrap().fail_put = Some(StoreError::Timeout);

    let failed = strict(&f.service, &me, Uuid::now_v7()).await;
    assert!(matches!(failed, Err(BlobError::Upstream(_))), "{failed:?}");
    let keys = f.store.keys();
    assert_eq!(keys.len(), 1, "the write arrived all the same");
    assert_eq!(queued_keys(&f).await, keys);

    make_orphan_keys_due(&f).await;
    assert_eq!(drain(&f).await.deleted, 1);
    assert!(f.store.keys().is_empty());
    f.finish().await;
}
