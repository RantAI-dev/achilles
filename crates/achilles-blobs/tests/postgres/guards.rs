//! W4-12 slice 2 proofs: the quota guard and scan hook run on the caller's connection inside the
//! caller's transaction at the mandated points, a full quota leaves nothing behind, the reclaim
//! savepoint rolls a release back when a reference remains, and `lock_ready_blob` holds its
//! `FOR SHARE` lock against a concurrent delete.

use achilles_blobs::{
    BLOB_DELETE_OBJECT_JOB, BLOB_RECLAIM_JOB, BlobDeleteObjectHandler, BlobQuotaGuard,
    BlobReclaimHandler, BlobScanHook, NoQuota, NoScan, lock_ready_blob,
    register_job_handlers_with_quota_guard,
};
use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, ScheduledJobHandler, run_due_jobs_for_org,
};

use super::*;

const PDF: &[u8] = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01";

#[derive(Clone, Debug, PartialEq, Eq)]
struct GuardCall {
    kind: &'static str,
    exists: bool,
    observed_status: Option<String>,
    size_bytes: Option<i64>,
    ttl_secs: Option<u64>,
}

/// Records every call and, inside the call, the blob row state visible through the caller's
/// connection, proving the guard runs before the row changes and in the same transaction.
#[derive(Clone, Default)]
struct RecordingGuard {
    calls: Arc<Mutex<Vec<GuardCall>>>,
    fail_reserve_limit: bool,
    fail_extend: bool,
    write_release_marker: bool,
}

impl RecordingGuard {
    fn calls(&self) -> Vec<GuardCall> {
        self.calls.lock().unwrap().clone()
    }

    fn of_kind(&self, kind: &str) -> Vec<GuardCall> {
        self.calls()
            .into_iter()
            .filter(|call| call.kind == kind)
            .collect()
    }
}

async fn observed_status(
    conn: &mut sqlx::PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> (bool, Option<String>) {
    let status: Option<String> =
        sqlx::query_scalar("SELECT status FROM blobs WHERE org_id = $1 AND id = $2")
            .bind(org_id)
            .bind(blob_id)
            .fetch_optional(&mut *conn)
            .await
            .unwrap_or_default();
    (status.is_some(), status)
}

impl BlobQuotaGuard for RecordingGuard {
    fn reserve<'a>(
        &'a self,
        conn: &'a mut sqlx::PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
        size_bytes: i64,
        ttl: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            let (exists, status) = observed_status(conn, org_id, blob_id).await;
            self.calls.lock().unwrap().push(GuardCall {
                kind: "reserve",
                exists,
                observed_status: status,
                size_bytes: Some(size_bytes),
                ttl_secs: Some(ttl.as_secs()),
            });
            if self.fail_reserve_limit {
                Err(BlobError::StorageLimitReached)
            } else {
                Ok(())
            }
        })
    }

    fn release<'a>(
        &'a self,
        conn: &'a mut sqlx::PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            let (exists, status) = observed_status(conn, org_id, blob_id).await;
            self.calls.lock().unwrap().push(GuardCall {
                kind: "release",
                exists,
                observed_status: status,
                size_bytes: None,
                ttl_secs: None,
            });
            if self.write_release_marker {
                sqlx::query("INSERT INTO quota_guard_markers (org_id, blob_id) VALUES ($1, $2)")
                    .bind(org_id)
                    .bind(blob_id)
                    .execute(&mut *conn)
                    .await?;
            }
            Ok(())
        })
    }

    fn extend<'a>(
        &'a self,
        conn: &'a mut sqlx::PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            let (exists, status) = observed_status(conn, org_id, blob_id).await;
            self.calls.lock().unwrap().push(GuardCall {
                kind: "extend",
                exists,
                observed_status: status,
                size_bytes: None,
                ttl_secs: None,
            });
            if self.fail_extend {
                Err(BlobError::Internal("quota extend failed".to_owned()))
            } else {
                Ok(())
            }
        })
    }
}

type ScanCall = (Uuid, Uuid, String, Option<String>);

#[derive(Clone, Default)]
struct RecordingScan {
    calls: Arc<Mutex<Vec<ScanCall>>>,
    fail: bool,
}

impl BlobScanHook for RecordingScan {
    fn scan<'a>(
        &'a self,
        org_id: Uuid,
        blob_id: Uuid,
        storage_key: &'a str,
        detected_type: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push((
                org_id,
                blob_id,
                storage_key.to_owned(),
                detected_type.map(ToOwned::to_owned),
            ));
            if self.fail {
                Err(BlobError::Upstream("scan failed".to_owned()))
            } else {
                Ok(())
            }
        })
    }
}

fn service_with(
    f: &Fixture,
    guard: Arc<dyn BlobQuotaGuard>,
    scan: Arc<dyn BlobScanHook>,
) -> BlobService {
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
    .with_quota_guard(guard)
    .with_scan_hook(scan)
}

async fn blob_count(f: &Fixture, id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
        .bind(id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap()
}

async fn tuple_count(f: &Fixture, id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples \
         WHERE object_type = 'blob' AND object_id = $1",
    )
    .bind(id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap()
}

async fn audit_count(f: &Fixture, id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE object_id = $1")
        .bind(id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap()
}

async fn insert_blob_row(f: &Fixture, org_id: Uuid, user_id: Uuid, status: &str) -> Uuid {
    let id = Uuid::now_v7();
    let storage_key: Option<String> = if status == "ready" {
        Some(format!("blobs/{org_id}/{id}/attempt"))
    } else {
        None
    };
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, \
          storage_key, detected_type, uploaded_at, expires_at) \
         VALUES ($1, $2, $3, 4, 'image/png', 'x.png', $4, $5, $6, 'image/png', \
          CASE WHEN $5 = 'ready' THEN now() END, now() + interval '1 day')",
    )
    .bind(id)
    .bind(org_id)
    .bind(vec![7_u8; 32])
    .bind(user_id)
    .bind(status)
    .bind(storage_key)
    .execute(&f.db.pool)
    .await
    .unwrap();
    id
}

#[tokio::test]
async fn cancel_releases_the_reservation_while_the_row_still_exists() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let guard = RecordingGuard::default();
    let service = service_with(&f, Arc::new(guard.clone()), Arc::new(NoScan));

    let created = service
        .create(&me, new_blob("notes.txt", "text/plain", b"hello"))
        .await
        .unwrap();
    assert!(
        guard.of_kind("reserve").is_empty(),
        "plain create does not reserve"
    );

    service.cancel(&me, created.blob.id).await.unwrap();

    let releases = guard.of_kind("release");
    assert_eq!(releases.len(), 1, "{:?}", guard.calls());
    assert!(
        releases[0].exists,
        "release ran while the row still existed"
    );
    assert_eq!(releases[0].observed_status.as_deref(), Some("pending"));
    assert_eq!(blob_count(&f, created.blob.id).await, 0, "row gone after");
    f.finish().await;
}

#[tokio::test]
async fn complete_extends_the_reservation_while_the_blob_is_still_pending() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let guard = RecordingGuard::default();
    let scan = RecordingScan::default();
    let service = service_with(&f, Arc::new(guard.clone()), Arc::new(scan.clone()));

    let created = service
        .create(&me, new_blob("report.pdf", "application/pdf", PDF))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, created.blob.id),
        PDF,
        "application/pdf",
        "report.pdf",
    );
    let ready = service.complete(&me, created.blob.id).await.unwrap();
    assert_eq!(ready.status, BlobStatus::Ready);

    let extends = guard.of_kind("extend");
    assert_eq!(extends.len(), 1, "{:?}", guard.calls());
    assert!(extends[0].exists);
    assert_eq!(
        extends[0].observed_status.as_deref(),
        Some("pending"),
        "extend ran before the UPDATE to ready"
    );
    let scan_calls = scan.calls.lock().unwrap().clone();
    assert_eq!(scan_calls.len(), 1);
    assert_eq!(scan_calls[0].0, org_id);
    assert_eq!(scan_calls[0].1, created.blob.id);
    assert!(scan_calls[0].2.starts_with("blobs/"), "{}", scan_calls[0].2);
    assert_eq!(scan_calls[0].3.as_deref(), Some("application/pdf"));
    f.finish().await;
}

#[tokio::test]
async fn a_scan_error_fails_complete_and_leaves_no_final_object() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let scan = RecordingScan {
        fail: true,
        ..RecordingScan::default()
    };
    let service = service_with(&f, Arc::new(NoQuota), Arc::new(scan));

    let created = service
        .create(&me, new_blob("report.pdf", "application/pdf", PDF))
        .await
        .unwrap();
    f.store.put(
        &staging_key(org_id, created.blob.id),
        PDF,
        "application/pdf",
        "report.pdf",
    );
    let result = service.complete(&me, created.blob.id).await;
    assert!(matches!(&result, Err(BlobError::Upstream(_))), "{result:?}");

    let blob = f.service.get(&me, created.blob.id).await.unwrap();
    assert_eq!(blob.status, BlobStatus::Pending, "blob stays pending");
    let keys = f.store.keys();
    assert!(
        keys.iter().all(|key| !key.starts_with("blobs/")),
        "no final object remains: {keys:?}"
    );
    assert!(
        f.store
            .deletes()
            .iter()
            .any(|key| key.starts_with("blobs/")),
        "the final key was deleted best-effort"
    );
    f.finish().await;
}

#[tokio::test]
async fn create_with_quota_reserves_after_insert_with_the_upload_ttl() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let guard = RecordingGuard::default();
    let service = service_with(&f, Arc::new(guard.clone()), Arc::new(NoScan));
    let data = b"<html><body>hello</body></html>";

    let created = service
        .create_with_quota(&me, new_blob("report.html", "text/html", data))
        .await
        .unwrap();
    assert_eq!(created.blob.content_type, "text/html");
    let signed_type = created
        .upload
        .headers
        .iter()
        .find(|(name, _)| name == "Content-Type")
        .map(|(_, value)| value.as_str());
    assert_eq!(signed_type, Some("application/octet-stream"));

    let reserves = guard.of_kind("reserve");
    assert_eq!(reserves.len(), 1, "{:?}", guard.calls());
    assert!(reserves[0].exists, "reserve ran after the insert");
    assert_eq!(reserves[0].observed_status.as_deref(), Some("pending"));
    assert_eq!(
        reserves[0].size_bytes,
        Some(i64::try_from(data.len()).unwrap())
    );
    assert_eq!(reserves[0].ttl_secs, Some(900), "TTL is the upload TTL");
    f.finish().await;
}

#[tokio::test]
async fn create_with_quota_full_leaves_no_row_tuples_or_audit() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let guard = RecordingGuard {
        fail_reserve_limit: true,
        ..RecordingGuard::default()
    };
    let service = service_with(&f, Arc::new(guard), Arc::new(NoScan));

    let result = service
        .create_with_quota(&me, new_blob("notes.txt", "text/plain", b"hello"))
        .await;
    let err = match result {
        Err(err) => err,
        Ok(created) => panic!("expected the storage limit error, got {created:?}"),
    };
    assert!(matches!(err, BlobError::StorageLimitReached));
    let api = ApiError::from(err);
    assert_eq!(api.code(), ErrorCode::WorkspaceStorageLimitReached);
    assert_eq!(api.code().as_str(), "workspace_storage_limit_reached");
    assert_eq!(api.status(), 409);

    let blobs: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE org_id = $1")
        .bind(org_id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(blobs, 0, "the insert rolled back with the reserve error");
    let tuples: i64 =
        sqlx::query_scalar("SELECT count(*) FROM permission_tuples WHERE org_id = $1")
            .bind(org_id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(tuples, 0);
    let audits: i64 = sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE org_id = $1")
        .bind(org_id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(audits, 0);
    f.finish().await;
}

#[tokio::test]
async fn create_ready_with_quota_reserves_for_one_hour_after_the_ready_insert() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let guard = RecordingGuard::default();
    let service = service_with(&f, Arc::new(guard.clone()), Arc::new(NoScan));
    let id = Uuid::now_v7();

    let blob = service
        .create_ready_with_quota(
            &me,
            id,
            "pixel.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await
        .unwrap();
    assert_eq!(blob.status, BlobStatus::Ready);
    assert_eq!(f.store.keys().len(), 1, "the object was stored");

    let reserves = guard.of_kind("reserve");
    assert_eq!(reserves.len(), 1, "{:?}", guard.calls());
    assert!(reserves[0].exists);
    assert_eq!(reserves[0].observed_status.as_deref(), Some("ready"));
    assert_eq!(
        reserves[0].ttl_secs,
        Some(3600),
        "ready reserves live one hour"
    );
    f.finish().await;
}

#[tokio::test]
async fn create_ready_with_quota_full_leaves_no_row_tuples_audit_or_object() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let guard = RecordingGuard {
        fail_reserve_limit: true,
        ..RecordingGuard::default()
    };
    let service = service_with(&f, Arc::new(guard), Arc::new(NoScan));
    let id = Uuid::now_v7();

    let result = service
        .create_ready_with_quota(
            &me,
            id,
            "pixel.png",
            "image/png",
            bytes::Bytes::from_static(PNG),
        )
        .await;
    assert!(
        matches!(&result, Err(BlobError::StorageLimitReached)),
        "{result:?}"
    );
    assert_eq!(blob_count(&f, id).await, 0, "the ready insert rolled back");
    assert_eq!(tuple_count(&f, id).await, 0);
    assert_eq!(audit_count(&f, id).await, 0);
    assert!(
        f.store.keys().is_empty(),
        "no S3 object remains: {:?}",
        f.store.keys()
    );
    assert_eq!(f.store.deletes().len(), 1, "the uploaded key was deleted");
    f.finish().await;
}

async fn run_reclaim(f: &Fixture, handler: &BlobReclaimHandler, org_id: Uuid, blob_id: Uuid) {
    let job = DueJob {
        id: Uuid::now_v7(),
        org_id,
        kind: BLOB_RECLAIM_JOB.to_owned(),
        dedupe_key: None,
        payload: serde_json::json!({ "blobId": blob_id }),
        run_at_ms: 0,
        attempts: 0,
    };
    let ctx = JobContext { now_ms: 0 };
    let mut tx = f.db.pool.begin().await.unwrap();
    handler.run(&mut tx, &job, &ctx).await.unwrap();
    tx.commit().await.unwrap();
}

async fn marker_count(f: &Fixture, blob_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM quota_guard_markers WHERE blob_id = $1")
        .bind(blob_id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn reclaim_releases_and_the_release_rolls_back_when_a_reference_remains() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    sqlx::raw_sql(
        "CREATE TABLE quota_guard_markers (org_id uuid NOT NULL, blob_id uuid NOT NULL); \
         CREATE TABLE quota_guard_refs \
           (blob_id uuid PRIMARY KEY REFERENCES blobs (id) ON DELETE NO ACTION)",
    )
    .execute(&f.db.pool)
    .await
    .unwrap();
    let blob_id = insert_blob_row(&f, org_id, user_id, "ready").await;
    let key = format!("blobs/{org_id}/{blob_id}/attempt");
    f.store.put(&key, b"bytes", "image/png", "x.png");
    sqlx::query("INSERT INTO quota_guard_refs (blob_id) VALUES ($1)")
        .bind(blob_id)
        .execute(&f.db.pool)
        .await
        .unwrap();

    let guard = RecordingGuard {
        write_release_marker: true,
        ..RecordingGuard::default()
    };
    let handler = BlobReclaimHandler::new().with_quota_guard(Arc::new(guard.clone()));
    run_reclaim(&f, &handler, org_id, blob_id).await;

    let releases = guard.of_kind("release");
    assert_eq!(releases.len(), 1, "{:?}", guard.calls());
    assert!(
        releases[0].exists,
        "release ran while the row still existed"
    );
    assert_eq!(releases[0].observed_status.as_deref(), Some("ready"));
    assert_eq!(blob_count(&f, blob_id).await, 1, "the referenced row stays");
    assert_eq!(
        f.store.keys(),
        vec![key.clone()],
        "the object is not deleted"
    );
    assert_eq!(
        marker_count(&f, blob_id).await,
        0,
        "the 23503 rollback to the savepoint undid the release marker"
    );
    f.finish().await;
}

#[tokio::test]
async fn reclaim_releases_and_deletes_an_unreferenced_blob() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    sqlx::raw_sql("CREATE TABLE quota_guard_markers (org_id uuid NOT NULL, blob_id uuid NOT NULL)")
        .execute(&f.db.pool)
        .await
        .unwrap();
    let blob_id = insert_blob_row(&f, org_id, user_id, "ready").await;
    let key = format!("blobs/{org_id}/{blob_id}/attempt");
    f.store.put(&key, b"bytes", "image/png", "x.png");

    let guard = RecordingGuard {
        write_release_marker: true,
        ..RecordingGuard::default()
    };
    let handler = BlobReclaimHandler::new().with_quota_guard(Arc::new(guard.clone()));
    run_reclaim(&f, &handler, org_id, blob_id).await;

    assert_eq!(guard.of_kind("release").len(), 1, "{:?}", guard.calls());
    assert_eq!(blob_count(&f, blob_id).await, 0, "the row is deleted");
    assert_eq!(
        f.store.keys(),
        vec![key.clone()],
        "the object stays until the post-commit delete runs"
    );
    let delete_registry = JobRegistry::new()
        .register(Arc::new(BlobDeleteObjectHandler::new(f.store.clone())))
        .unwrap();
    run_due_jobs_for_org(
        &f.db.pool,
        &delete_registry,
        org_id,
        Some(BLOB_DELETE_OBJECT_JOB),
        0,
        10,
    )
    .await
    .unwrap();
    assert!(f.store.keys().is_empty(), "the object is deleted");
    assert_eq!(
        marker_count(&f, blob_id).await,
        1,
        "the release committed with the delete"
    );
    f.finish().await;
}

#[tokio::test]
async fn lock_ready_blob_outcomes_for_missing_other_org_pending_and_ready() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let other_org = f.create_org("Other").await;
    let user_id = f.create_user(org_id, "member").await;
    let ready_id = insert_blob_row(&f, org_id, user_id, "ready").await;
    let pending_id = insert_blob_row(&f, org_id, user_id, "pending").await;

    let mut tx = f.db.pool.begin().await.unwrap();
    let missing = lock_ready_blob(&mut tx, org_id, Uuid::now_v7()).await;
    assert!(matches!(missing, Err(BlobError::NotFound)), "{missing:?}");
    let other = lock_ready_blob(&mut tx, other_org, ready_id).await;
    assert!(matches!(other, Err(BlobError::NotFound)), "{other:?}");
    let pending = lock_ready_blob(&mut tx, org_id, pending_id).await;
    assert!(matches!(pending, Err(BlobError::Conflict)), "{pending:?}");
    let ready = lock_ready_blob(&mut tx, org_id, ready_id).await.unwrap();
    assert_eq!(ready.id, ready_id);
    assert_eq!(ready.size_bytes, 4);
    assert_eq!(ready.content_type, "image/png");
    assert_eq!(ready.detected_type.as_deref(), Some("image/png"));
    assert_eq!(ready.filename, "x.png");
    tx.commit().await.unwrap();
    f.finish().await;
}

#[tokio::test]
async fn lock_ready_blob_share_lock_waits_a_concurrent_delete() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let blob_id = insert_blob_row(&f, org_id, user_id, "ready").await;

    let mut holder = f.db.pool.begin().await.unwrap();
    let locked = lock_ready_blob(&mut holder, org_id, blob_id).await.unwrap();
    assert_eq!(locked.id, blob_id);

    let pool = f.db.pool.clone();
    let deleter = tokio::spawn(async move {
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("DELETE FROM blobs WHERE id = $1")
            .bind(blob_id)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !deleter.is_finished(),
        "the delete waits while the FOR SHARE lock is held"
    );
    holder.commit().await.unwrap();
    deleter.await.unwrap();
    assert_eq!(
        blob_count(&f, blob_id).await,
        0,
        "delete lands after commit"
    );
    f.finish().await;
}

/// A quota guard whose release fails with an error that aborts the transaction.
struct AbortingRelease;

impl BlobQuotaGuard for AbortingRelease {
    fn reserve<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
        _size_bytes: i64,
        _ttl: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn release<'a>(
        &'a self,
        conn: &'a mut sqlx::PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            // Division by zero aborts the transaction until its savepoint is rolled back.
            sqlx::query("SELECT 1/0").execute(&mut *conn).await?;
            Ok(())
        })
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

fn reclaim_job(org_id: Uuid, blob_id: Uuid) -> DueJob {
    DueJob {
        id: Uuid::now_v7(),
        org_id,
        kind: BLOB_RECLAIM_JOB.to_owned(),
        dedupe_key: None,
        payload: serde_json::json!({ "blobId": blob_id }),
        run_at_ms: 0,
        attempts: 0,
    }
}

#[tokio::test]
async fn complete_removes_the_final_object_when_the_quota_extend_fails() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let guard = RecordingGuard {
        fail_extend: true,
        ..RecordingGuard::default()
    };
    let service = service_with(&f, Arc::new(guard.clone()), Arc::new(NoScan));

    let created = service
        .create(&me, new_blob("notes.txt", "text/plain", b"hello"))
        .await
        .unwrap();
    let id = created.blob.id;
    f.store.put(
        &staging_key(org_id, id),
        b"hello",
        "text/plain",
        "notes.txt",
    );

    let result = service.complete(&me, id).await;
    assert!(matches!(&result, Err(BlobError::Internal(_))), "{result:?}");
    assert_eq!(guard.of_kind("extend").len(), 1, "{:?}", guard.calls());

    let status: String = sqlx::query_scalar("SELECT status FROM blobs WHERE id = $1")
        .bind(id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(
        status, "pending",
        "the rolled back transaction leaves it pending"
    );
    let final_prefix = format!("blobs/{org_id}/{id}/");
    let deleted = f.store.deletes();
    assert_eq!(
        deleted
            .iter()
            .filter(|key| key.starts_with(&final_prefix))
            .count(),
        1,
        "the final object was copied and then deleted: {deleted:?}"
    );
    let left: Vec<String> = f
        .store
        .keys()
        .into_iter()
        .filter(|key| key.starts_with(&final_prefix))
        .collect();
    assert!(left.is_empty(), "no final object remains: {left:?}");
    f.finish().await;
}

#[tokio::test]
async fn reclaim_release_failure_retries_and_keeps_the_row_and_object() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let blob_id = insert_blob_row(&f, org_id, user_id, "ready").await;
    let key = format!("blobs/{org_id}/{blob_id}/attempt");
    f.store.put(&key, b"bytes", "image/png", "x.png");
    let handler = BlobReclaimHandler::new().with_quota_guard(Arc::new(AbortingRelease));
    let job = reclaim_job(org_id, blob_id);

    let mut tx = f.db.pool.begin().await.unwrap();
    let outcome = handler.run(&mut tx, &job, &JobContext { now_ms: 0 }).await;
    assert!(matches!(outcome, Err(JobError::Retry(_))), "{outcome:?}");
    // The savepoint rollback must leave the transaction usable, so the caller can still commit.
    let visible: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1")
        .bind(blob_id)
        .fetch_one(&mut *tx)
        .await
        .expect("the transaction is usable after the savepoint rollback");
    assert_eq!(visible, 1, "the row is still visible in the transaction");
    tx.commit().await.unwrap();

    assert_eq!(blob_count(&f, blob_id).await, 1, "the row stays");
    assert_eq!(f.store.keys(), vec![key], "the object stays");
    assert!(
        f.store.deletes().is_empty(),
        "nothing is deleted: {:?}",
        f.store.deletes()
    );
    f.finish().await;
}

#[tokio::test]
async fn a_handler_registered_with_a_quota_guard_releases_through_it() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let blob_id = insert_blob_row(&f, org_id, user_id, "ready").await;
    let key = format!("blobs/{org_id}/{blob_id}/attempt");
    f.store.put(&key, b"bytes", "image/png", "x.png");

    let guard = RecordingGuard::default();
    let registry = register_job_handlers_with_quota_guard(
        JobRegistry::new(),
        f.store.clone(),
        Arc::new(guard.clone()),
    )
    .unwrap();
    let handler = registry
        .handler(BLOB_RECLAIM_JOB)
        .expect("the reclaim handler is registered");
    let job = reclaim_job(org_id, blob_id);

    let mut tx = f.db.pool.begin().await.unwrap();
    handler
        .run(&mut tx, &job, &JobContext { now_ms: 0 })
        .await
        .unwrap();
    tx.commit().await.unwrap();

    assert_eq!(guard.of_kind("release").len(), 1, "{:?}", guard.calls());
    assert_eq!(
        blob_count(&f, blob_id).await,
        0,
        "the unreferenced row is deleted"
    );
    f.finish().await;
}

/// Answers "no reservation" to a job's first read and "reserved" to every later one, as when a
/// reservation commits while the job waits for the blob row. Records what the job then calls.
#[derive(Clone, Default)]
struct ReservedLate {
    reads: Arc<Mutex<u32>>,
    calls: Arc<Mutex<Vec<&'static str>>>,
}

impl BlobQuotaGuard for ReservedLate {
    fn reserve<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
        _size_bytes: i64,
        _ttl: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn release<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push("release");
            Ok(())
        })
    }

    fn extend<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn drop_registrations<'a>(
        &'a self,
        conn: &'a mut sqlx::PgConnection,
        _org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            sqlx::query("DELETE FROM quota_guard_registrations WHERE blob_id = $1")
                .bind(blob_id)
                .execute(&mut *conn)
                .await?;
            self.calls.lock().unwrap().push("drop_registrations");
            Ok(())
        })
    }

    fn has_reservation<'a>(
        &'a self,
        _conn: &'a mut sqlx::PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BoxFuture<'a, Result<bool, BlobError>> {
        Box::pin(async move {
            let mut reads = self.reads.lock().unwrap();
            *reads += 1;
            Ok(*reads > 1)
        })
    }
}

#[tokio::test]
async fn reclaim_stops_at_a_reservation_that_appears_before_the_row_lock() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    sqlx::raw_sql(
        "CREATE TABLE quota_guard_registrations \
           (blob_id uuid NOT NULL REFERENCES blobs (id) ON DELETE NO ACTION)",
    )
    .execute(&f.db.pool)
    .await
    .unwrap();
    let blob_id = insert_blob_row(&f, org_id, user_id, "ready").await;
    let key = format!("blobs/{org_id}/{blob_id}/attempt");
    f.store.put(&key, b"bytes", "image/png", "x.png");
    sqlx::query("INSERT INTO quota_guard_registrations (blob_id) VALUES ($1)")
        .bind(blob_id)
        .execute(&f.db.pool)
        .await
        .unwrap();

    let guard = ReservedLate::default();
    let handler = BlobReclaimHandler::new().with_quota_guard(Arc::new(guard.clone()));
    run_reclaim(&f, &handler, org_id, blob_id).await;

    assert_eq!(*guard.calls.lock().unwrap(), Vec::<&str>::new());
    assert_eq!(*guard.reads.lock().unwrap(), 2);
    assert_eq!(blob_count(&f, blob_id).await, 1, "the row stays");
    let registrations: i64 =
        sqlx::query_scalar("SELECT count(*) FROM quota_guard_registrations WHERE blob_id = $1")
            .bind(blob_id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert_eq!(registrations, 1, "the registration stays");
    f.finish().await;
}

#[tokio::test]
async fn probing_a_raster_tells_a_missing_object_a_failing_store_and_a_slow_one_apart() {
    let mock = MockS3::start(vec![
        s3_raw("404 Not Found", &[], b""),
        s3_raw("500 Internal Server Error", &[], b""),
        MockS3Action::Hang,
    ])
    .await;
    let f = real_s3_fixture(mock.endpoint(), Duration::from_millis(500)).await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let blob_id = insert_blob_row(&f, org_id, user_id, "ready").await;

    let missing = f.service.probe_raster(org_id, blob_id).await;
    assert!(matches!(missing, Err(BlobError::NotFound)), "{missing:?}");
    let failing = f.service.probe_raster(org_id, blob_id).await;
    assert!(
        matches!(failing, Err(BlobError::Upstream(_))),
        "{failing:?}"
    );
    let slow = f.service.probe_raster(org_id, blob_id).await;
    assert!(matches!(slow, Err(BlobError::Timeout)), "{slow:?}");
    assert_eq!(mock.requests().len(), 3);
    f.finish().await;
}
