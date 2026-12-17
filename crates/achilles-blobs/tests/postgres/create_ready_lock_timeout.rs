//! W4-2c review finding 2: `create_ready_inner` must open a request transaction, so the quota
//! guard's wait for the org's `workspace_org_storage` row ends at the 5 s `lock_timeout` instead
//! of hanging. The guard here takes that row `FOR UPDATE` the way `PgBlobQuotaGuard::reserve`
//! does, while another connection holds the row.

use std::sync::Arc;

use achilles_blobs::{BlobQuotaGuard, BlobService};

use super::*;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01";

/// Resembles `PgBlobQuotaGuard::reserve`: create the ledger row if absent, then lock it.
struct LockingQuotaGuard;

impl BlobQuotaGuard for LockingQuotaGuard {
    fn reserve<'a>(
        &'a self,
        conn: &'a mut sqlx::PgConnection,
        org_id: Uuid,
        _blob_id: Uuid,
        _size_bytes: i64,
        _ttl: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO workspace_org_storage (org_id) VALUES ($1) \
                 ON CONFLICT (org_id) DO NOTHING",
            )
            .bind(org_id)
            .execute(&mut *conn)
            .await?;
            sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
                .bind(org_id)
                .fetch_one(&mut *conn)
                .await?;
            Ok(())
        })
    }

    fn release<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn extend<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }
}

fn service_with_locking_guard(f: &Fixture) -> BlobService {
    BlobService::new(
        f.db.pool.clone(),
        f.perm.clone(),
        f.store.clone(),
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
    .with_quota_guard(Arc::new(LockingQuotaGuard))
}

#[tokio::test]
async fn create_ready_with_quota_times_out_when_the_org_row_stays_locked() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let service = service_with_locking_guard(&f);
    let id = Uuid::now_v7();

    // Another connection holds the org's ledger row FOR UPDATE for the whole call.
    sqlx::query("INSERT INTO workspace_org_storage (org_id) VALUES ($1)")
        .bind(org_id)
        .execute(&f.db.pool)
        .await
        .unwrap();
    let mut holder = f.db.pool.begin().await.unwrap();
    sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(org_id)
        .fetch_one(&mut *holder)
        .await
        .unwrap();

    let started = Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(15),
        service.create_ready_with_quota(
            &me,
            id,
            "pixel.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        ),
    )
    .await;
    let elapsed = started.elapsed();
    holder.rollback().await.unwrap();

    match result {
        Ok(Ok(blob)) => panic!("expected a lock timeout, got a stored blob: {blob:?}"),
        Ok(Err(BlobError::Internal(cause))) => {
            assert!(
                cause.contains("lock timeout"),
                "the 5 s lock_timeout must end the wait, got: {cause}"
            );
        }
        Ok(Err(other)) => panic!("expected a lock timeout, got: {other:?}"),
        Err(_elapsed) => {
            panic!(
                "create_ready_with_quota hung past 15 s on the locked org row \
                 (no lock_timeout on its transaction)"
            )
        }
    }
    assert!(elapsed < Duration::from_secs(15), "took {elapsed:?}");
    let blobs: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
        .bind(id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(blobs, 0, "the ready insert rolled back with the timeout");
    assert!(
        f.store.keys().is_empty(),
        "no S3 object remains: {:?}",
        f.store.keys()
    );
    f.finish().await;
}
