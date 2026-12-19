//! A lost commit response: the completion transaction is held uncommitted by the test
//! seam while its response is reported lost, then settles late (commits) or rolls back.
//! The re-read after the failed commit must wait for that settlement (locking read), so
//! a late-landing commit keeps its object and a rolled-back one loses only its own copy.

use std::io;
use std::sync::Arc;
use std::time::Duration;

use achilles_blobs::{BlobService, ObjectStore};
use achilles_core::s3_config::S3Config;
use tokio::sync::Notify;

use super::*;

fn seam_service(
    f: &Fixture,
    started: Arc<Notify>,
    release: Arc<Notify>,
    land: bool,
) -> Arc<BlobService> {
    let store: Arc<dyn ObjectStore> = f.store.clone();
    Arc::new(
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
            let started = started.clone();
            let release = release.clone();
            Box::pin(async move {
                started.notify_one();
                tokio::spawn(async move {
                    release.notified().await;
                    if land {
                        let _ = tx.commit().await;
                    } else {
                        drop(tx);
                    }
                });
                Err(sqlx::Error::Io(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "commit response lost",
                )))
            })
        })),
    )
}

#[tokio::test]
async fn commit_landing_late_keeps_the_copied_object_and_succeeds() {
    let f = Fixture::new().await;
    let org_id = f.create_org("LateCommit").await;
    let user_id = f.create_user(org_id, "owner").await;
    let me = caller(org_id, user_id, false);
    let data = b"late commit payload";
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let service = seam_service(&f, started.clone(), release.clone(), true);

    let created = service
        .create(&me, new_blob("late.txt", "text/plain", data))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, created.blob.id),
        data,
        "text/plain",
        "late.txt",
    );

    let me2 = caller(org_id, user_id, false);
    let handle = {
        let service = service.clone();
        let id = created.blob.id;
        tokio::spawn(async move { service.complete(&me2, id).await })
    };
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !handle.is_finished(),
        "the re-read must wait for the original transaction to settle"
    );
    release.notify_one();

    let blob = tokio::time::timeout(Duration::from_secs(10), handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(blob.status, BlobStatus::Ready);
    let (status, storage_key): (String, Option<String>) =
        sqlx::query_as("SELECT status, storage_key FROM blobs WHERE id = $1 AND org_id = $2")
            .bind(created.blob.id)
            .bind(org_id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(status, "ready");
    let key = storage_key.expect("the ready row names its final object");
    assert!(f.store.state.lock().unwrap().objects.contains_key(&key));
    f.finish().await;
}

#[tokio::test]
async fn commit_rolled_back_deletes_the_copied_object() {
    let f = Fixture::new().await;
    let org_id = f.create_org("RolledBack").await;
    let user_id = f.create_user(org_id, "owner").await;
    let me = caller(org_id, user_id, false);
    let data = b"rolled back payload";
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let service = seam_service(&f, started.clone(), release.clone(), false);

    let created = service
        .create(&me, new_blob("rolled.txt", "text/plain", data))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, created.blob.id),
        data,
        "text/plain",
        "rolled.txt",
    );

    let me2 = caller(org_id, user_id, false);
    let handle = {
        let service = service.clone();
        let id = created.blob.id;
        tokio::spawn(async move { service.complete(&me2, id).await })
    };
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !handle.is_finished(),
        "the re-read must wait for the original transaction to settle"
    );
    release.notify_one();

    let result = tokio::time::timeout(Duration::from_secs(10), handle)
        .await
        .unwrap()
        .unwrap();
    assert!(result.is_err(), "a rolled-back commit fails the complete");
    let prefix = format!("blobs/{org_id}/{}/", created.blob.id);
    let remaining: Vec<String> = f
        .store
        .state
        .lock()
        .unwrap()
        .objects
        .keys()
        .filter(|key| key.starts_with(&prefix))
        .cloned()
        .collect();
    assert!(
        remaining.is_empty(),
        "the copied final object is deleted: {remaining:?}"
    );
    let (status, storage_key): (String, Option<String>) =
        sqlx::query_as("SELECT status, storage_key FROM blobs WHERE id = $1 AND org_id = $2")
            .bind(created.blob.id)
            .bind(org_id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(status, "pending");
    assert_eq!(storage_key, None);
    f.finish().await;
}
