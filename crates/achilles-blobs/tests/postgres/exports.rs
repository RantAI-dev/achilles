//! Integration tests for ephemeral exports (`put_export` / `download_export`) and the daily
//! `exports/` GC sweep, against the fake store and, when `TEST_S3_*` is set, real S3.

use std::time::{SystemTime, UNIX_EPOCH};

use super::*;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

#[tokio::test]
async fn put_export_stores_octet_stream_attachment_no_row_and_download_signs_headers() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let payload = bytes::Bytes::from_static(b"a,b\n1,2\n");
    let exported = f
        .service
        .put_export(&me, "résumé (1).csv", payload.clone())
        .await
        .unwrap();

    let key = export_key(org_id, exported.export_id);
    let stored = f.store.object(&key).expect("export object stored");
    assert_eq!(stored.bytes, payload.as_ref());
    assert_eq!(
        stored.content_type.as_deref(),
        Some("application/octet-stream")
    );
    assert_eq!(
        stored.content_disposition.as_deref(),
        Some(content_disposition_for(ContentDisposition::Attachment, "résumé (1).csv").as_str())
    );
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE org_id = $1")
        .bind(org_id)
        .fetch_one(&f.db.pool)
        .await
        .unwrap();
    assert_eq!(rows, 0, "exports have no blobs row");

    let target = f
        .service
        .download_export(&me, exported.export_id, "résumé (1).csv")
        .await
        .unwrap();
    let (base, query) = parse_query_params(&target.url);
    assert!(
        base.ends_with(&format!("/exports/{org_id}/{}", exported.export_id)),
        "download URL names the caller's own prefix: {base}"
    );
    assert_eq!(
        query
            .get("response-content-disposition")
            .map(String::as_str),
        Some(content_disposition_for(ContentDisposition::Attachment, "résumé (1).csv").as_str())
    );
    assert_eq!(
        query.get("response-content-type").map(String::as_str),
        Some("application/octet-stream")
    );
    assert_eq!(
        query.get("response-cache-control").map(String::as_str),
        Some("private, no-store")
    );
    assert_eq!(query.get("X-Amz-Expires").map(String::as_str), Some("300"));

    // Another organization's caller only ever gets a URL for its own prefix.
    let other_org = f.create_org("Other").await;
    let other_user = f.create_user(other_org, "member").await;
    let other = caller(other_org, other_user, false);
    let foreign = f
        .service
        .download_export(&other, exported.export_id, "résumé (1).csv")
        .await
        .unwrap();
    let (foreign_base, _) = parse_query_params(&foreign.url);
    assert!(
        foreign_base.ends_with(&format!("/exports/{other_org}/{}", exported.export_id)),
        "foreign download URL names the foreign caller's prefix: {foreign_base}"
    );

    f.finish().await;
}

#[tokio::test]
async fn put_export_over_the_size_limit_is_too_large() {
    let f = Fixture::with_max_size_bytes(4).await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let err = f
        .service
        .put_export(&me, "big.csv", bytes::Bytes::from_static(b"12345"))
        .await
        .unwrap_err();
    assert!(matches!(err, BlobError::TooLarge), "{err:?}");
    assert!(f.store.keys().is_empty(), "nothing was stored");

    f.finish().await;
}

#[tokio::test]
async fn put_export_up_to_takes_the_callers_cap_above_the_configured_maximum() {
    let f = Fixture::with_max_size_bytes(4).await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let exported = f
        .service
        .put_export_up_to(&me, "big.xlsx", bytes::Bytes::from_static(b"12345678"), 8)
        .await
        .unwrap();
    assert_eq!(f.store.keys(), [export_key(org_id, exported.export_id)]);

    // The configured maximum still binds every other export.
    let err = f
        .service
        .put_export(&me, "big.csv", bytes::Bytes::from_static(b"12345"))
        .await
        .unwrap_err();
    assert!(matches!(err, BlobError::TooLarge), "{err:?}");
    assert_eq!(f.store.keys().len(), 1);

    f.finish().await;
}

#[tokio::test]
async fn put_export_up_to_refuses_one_byte_over_the_callers_cap() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    let err = f
        .service
        .put_export_up_to(&me, "big.csv", bytes::Bytes::from_static(b"123456789"), 8)
        .await
        .unwrap_err();
    assert!(matches!(err, BlobError::TooLarge), "{err:?}");
    assert!(f.store.keys().is_empty(), "nothing was stored");

    f.finish().await;
}

/// Records where each written buffer lives, without copying it, and holds each write for
/// `delay`.
#[derive(Default)]
struct WriteProbeStore {
    delay: Duration,
    written: Mutex<Vec<(usize, usize)>>,
}

impl ObjectStore for WriteProbeStore {
    fn head<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async { Ok(None) })
    }

    fn copy<'a>(&'a self, _from: &'a str, _to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }

    fn read_verified<'a>(
        &'a self,
        _key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }

    fn delete<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }

    fn put_with_content_disposition<'a>(
        &'a self,
        _key: &'a str,
        bytes: bytes::Bytes,
        _content_type: &'a str,
        _content_disposition: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.written
                .lock()
                .unwrap()
                .push((bytes.as_ptr() as usize, bytes.len()));
            tokio::time::sleep(self.delay).await;
            Ok(())
        })
    }
}

fn probe_service(f: &Fixture, store: Arc<WriteProbeStore>, timeout: Duration) -> BlobService {
    let config = S3Config {
        endpoint: "http://s3.internal:8333".to_owned(),
        public_endpoint: "https://blobs.example.test".to_owned(),
        bucket: "achilles-test".to_owned(),
        region: "us-east-1".to_owned(),
        access_key_id: "test-key".to_owned(),
        secret_access_key: "test-secret".to_owned(),
        timeout,
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    };
    BlobService::new(f.db.pool.clone(), f.perm.clone(), store, config)
}

#[tokio::test]
async fn put_export_up_to_hands_the_store_the_callers_buffer() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let store = Arc::new(WriteProbeStore::default());
    let service = probe_service(&f, store.clone(), Duration::from_secs(30));

    let payload = bytes::Bytes::from(vec![7_u8; 4096]);
    let sent = (payload.as_ptr() as usize, payload.len());
    service
        .put_export_up_to(&me, "deck.pptx", payload, 8192)
        .await
        .unwrap();
    assert_eq!(
        *store.written.lock().unwrap(),
        [sent],
        "the bytes were copied"
    );

    f.finish().await;
}

#[tokio::test]
async fn put_export_up_to_waits_longer_for_a_large_file_than_the_configured_timeout() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);
    let store = Arc::new(WriteProbeStore {
        delay: Duration::from_millis(700),
        ..WriteProbeStore::default()
    });
    let service = probe_service(&f, store, Duration::from_millis(200));
    let cap = 8 * 1_048_576;

    // 2 MiB is allowed two seconds, whatever the configured timeout.
    let large = bytes::Bytes::from(vec![0_u8; 2 * 1_048_576]);
    service
        .put_export_up_to(&me, "large.xlsx", large, cap)
        .await
        .unwrap();

    let err = service
        .put_export_up_to(&me, "small.xlsx", bytes::Bytes::from_static(b"x"), cap)
        .await
        .unwrap_err();
    assert!(matches!(err, BlobError::Timeout), "{err:?}");

    f.finish().await;
}

#[tokio::test]
async fn the_twenty_first_export_put_in_a_window_is_rate_limited() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id, false);

    for _ in 0..EXPORT_PUT_LIMIT {
        f.service
            .put_export(&me, "report.csv", bytes::Bytes::from_static(b"x"))
            .await
            .unwrap();
    }
    let err = f
        .service
        .put_export(&me, "report.csv", bytes::Bytes::from_static(b"x"))
        .await
        .unwrap_err();
    assert!(
        matches!(
            err,
            BlobError::RateLimited {
                retry_after_seconds: 1..=600
            }
        ),
        "{err:?}"
    );

    // A different user in the same org has its own allowance.
    let other_user = f.create_user(org_id, "member").await;
    let other = caller(org_id, other_user, false);
    f.service
        .put_export(&other, "report.csv", bytes::Bytes::from_static(b"x"))
        .await
        .unwrap();

    f.finish().await;
}

struct AdversarialExportListStore {
    inner: Arc<FakeStore>,
    extra_old_key: String,
}

impl ObjectStore for AdversarialExportListStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        self.inner.head(key)
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.copy(from, to)
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        self.inner.read_verified(key, max_bytes)
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.delete(key)
    }

    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: bytes::Bytes,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        ObjectStore::put(&*self.inner, key, bytes, content_type)
    }

    fn put_with_content_disposition<'a>(
        &'a self,
        key: &'a str,
        bytes: bytes::Bytes,
        content_type: &'a str,
        content_disposition: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        ObjectStore::put_with_content_disposition(
            &*self.inner,
            key,
            bytes,
            content_type,
            content_disposition,
        )
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        continuation_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
        Box::pin(async move {
            let mut page = self.inner.list_prefix(prefix, continuation_token).await?;
            // A hostile or buggy store hands back an old key outside `exports/`; the sweep
            // must never delete it.
            page.objects.push(ListedObject {
                key: self.extra_old_key.clone(),
                last_modified_ms: 0,
                size: 1,
            });
            Ok(page)
        })
    }
}

#[tokio::test]
async fn export_gc_deletes_old_exports_keeps_fresh_and_never_touches_other_prefixes() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let now = now_ms();
    let hour_ms = 3_600_000_i64;

    let old_key = export_key(org_id, Uuid::now_v7());
    f.store
        .put(&old_key, b"old", "application/octet-stream", "old.csv");
    f.store.set_last_modified_ms(&old_key, now - 25 * hour_ms);

    let fresh_key = export_key(org_id, Uuid::now_v7());
    f.store.put(
        &fresh_key,
        b"fresh",
        "application/octet-stream",
        "fresh.csv",
    );
    f.store.set_last_modified_ms(&fresh_key, now - hour_ms);

    let other_key = format!("blobs/{org_id}/keep-me");
    f.store
        .put(&other_key, b"keep", "application/octet-stream", "keep.csv");
    f.store.set_last_modified_ms(&other_key, now - 25 * hour_ms);

    let adversarial_key = format!("secrets/{org_id}/keep-me-too");
    let store: Arc<dyn ObjectStore> = Arc::new(AdversarialExportListStore {
        inner: f.store.clone(),
        extra_old_key: adversarial_key,
    });
    let deps = ExportGcDeps { store };
    let report = run_export_gc_once(&deps).await.unwrap();
    assert_eq!(report.objects_deleted, 1, "{report:?}");
    assert_eq!(report.objects_scanned, 3, "{report:?}");
    assert_eq!(report.pages_scanned, 1, "{report:?}");

    let mut expected = vec![fresh_key, other_key];
    expected.sort();
    assert_eq!(f.store.keys(), expected);
    assert!(
        !f.store
            .deletes()
            .contains(&format!("secrets/{org_id}/keep-me-too")),
        "a non-exports/ key handed back by the listing must never be deleted"
    );

    f.finish().await;
}

#[tokio::test]
async fn export_gc_loop_deletes_old_exports_until_shutdown() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let key = export_key(org_id, Uuid::now_v7());
    f.store
        .put(&key, b"old", "application/octet-stream", "old.csv");
    f.store
        .set_last_modified_ms(&key, now_ms() - 25 * 3_600_000);

    let store: Arc<dyn ObjectStore> = f.store.clone();
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let handle = tokio::spawn(run_export_gc_loop(
        ExportGcDeps { store },
        Duration::from_secs(60),
        shutdown_rx,
    ));
    tokio::time::timeout(Duration::from_secs(10), async {
        while f.store.object(&key).is_some() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the loop's first pass deletes the old export");
    let _ = shutdown_tx.send(true);
    tokio::time::timeout(Duration::from_secs(10), handle)
        .await
        .expect("the loop stops on shutdown")
        .unwrap();

    f.finish().await;
}

/// Same `TEST_S3_*` gate as `server_object_round_trips_through_real_seaweedfs_s3`: skip
/// locally when unset, but never skip silently in CI.
fn real_s3_config(max_size_bytes: u64) -> Option<S3Config> {
    let missing: Vec<&str> = [
        "TEST_S3_ENDPOINT",
        "TEST_S3_BUCKET",
        "TEST_S3_ACCESS_KEY_ID",
        "TEST_S3_SECRET_ACCESS_KEY",
    ]
    .iter()
    .copied()
    .filter(|name| std::env::var(name).map_or(true, |v| v.is_empty()))
    .collect();
    if !missing.is_empty() {
        let ci = std::env::var("CI").is_ok_and(|v| !v.is_empty() && v != "false");
        if ci {
            panic!(
                "{} must be set for the export S3 tests; run scripts/check.sh --part contract",
                missing.join(", ")
            );
        }
        eprintln!("skipping export S3 test: missing {}", missing.join(", "));
        return None;
    }
    let env_var = |name: &str| std::env::var(name).expect("checked present above");
    let endpoint = env_var("TEST_S3_ENDPOINT");
    Some(S3Config {
        endpoint: endpoint.clone(),
        public_endpoint: endpoint,
        bucket: env_var("TEST_S3_BUCKET"),
        region: "us-east-1".to_owned(),
        access_key_id: env_var("TEST_S3_ACCESS_KEY_ID"),
        secret_access_key: env_var("TEST_S3_SECRET_ACCESS_KEY"),
        timeout: Duration::from_secs(30),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes,
    })
}

fn real_s3_service(db: &TestDb, cfg: S3Config) -> (Arc<BlobService>, Arc<S3ObjectStore>) {
    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let store = Arc::new(S3ObjectStore::new(&cfg).unwrap());
    let service = BlobService::new(db.pool.clone(), perm, store.clone(), cfg);
    (Arc::new(service), store)
}

async fn insert_org_user(db: &TestDb, org_name: &str) -> (Uuid, Uuid) {
    let org_id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org_id)
        .bind(org_name)
        .execute(&db.pool)
        .await
        .unwrap();
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) VALUES ($1, 'User', '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(user_id)
        .bind("member")
        .execute(&db.pool)
        .await
        .unwrap();
    (org_id, user_id)
}

fn header_value<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

async fn http_request(url: &str, method: &str) -> (u16, Vec<(String, String)>, Vec<u8>) {
    let rest = url
        .strip_prefix("http://")
        .expect("presigned URL must use http in this test");
    let (host, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let mut stream = TcpStream::connect(host)
        .await
        .expect("connect to the S3 endpoint");
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\nAccept: */*\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();
    let mut raw = Vec::new();
    tokio::time::timeout(Duration::from_secs(30), stream.read_to_end(&mut raw))
        .await
        .expect("S3 response must complete")
        .unwrap();
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("HTTP response headers");
    let head = std::str::from_utf8(&raw[..header_end]).expect("HTTP response head is ASCII");
    let mut lines = head.split("\r\n");
    let status: u16 = lines
        .next()
        .expect("status line")
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse()
        .expect("status code parses");
    let mut headers = Vec::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_owned(), value.trim().to_owned()));
        }
    }
    let body = raw[header_end + 4..].to_vec();
    (status, headers, body)
}

#[tokio::test]
async fn export_round_trips_through_real_s3() {
    let Some(cfg) = real_s3_config(26_214_400) else {
        return;
    };
    let db = TestDb::new().await;
    let (org_id, user_id) = insert_org_user(&db, "Export Org").await;
    let me = caller(org_id, user_id, false);
    let (service, store) = real_s3_service(&db, cfg.clone());
    let payload = bytes::Bytes::from_static(b"export,bytes,here\n");

    let exported = service
        .put_export(&me, "report.csv", payload.clone())
        .await
        .unwrap();
    let key = export_key(org_id, exported.export_id);

    // The stored object itself carries the octet-stream type and attachment disposition.
    let verified = store.read_verified(&key, 1024).await.unwrap();
    assert_eq!(
        verified.content_type.as_deref(),
        Some("application/octet-stream")
    );
    assert_eq!(
        verified.content_disposition.as_deref(),
        Some(content_disposition_for(ContentDisposition::Attachment, "report.csv").as_str())
    );

    // A presigned HEAD names the same stored headers.
    let creds = achilles_blobs::sigv4::Credentials {
        access_key_id: cfg.access_key_id.clone(),
        secret_access_key: cfg.secret_access_key.clone(),
        region: cfg.region.clone(),
    };
    let head_path = format!("/{}/{key}", cfg.bucket);
    let head_url = achilles_blobs::sigv4::presign_url(
        &creds,
        &achilles_blobs::sigv4::Request {
            method: "HEAD",
            endpoint: &cfg.public_endpoint,
            path: &head_path,
            query: &[],
            headers: &[],
        },
        Duration::from_secs(300),
        SystemTime::now(),
    );
    let (head_status, head_headers, _) = http_request(&head_url, "HEAD").await;
    assert_eq!(head_status, 200, "presigned HEAD");
    assert_eq!(
        header_value(&head_headers, "content-type"),
        Some("application/octet-stream")
    );
    assert_eq!(
        header_value(&head_headers, "content-disposition"),
        Some(content_disposition_for(ContentDisposition::Attachment, "report.csv").as_str())
    );

    // The download URL signs the response overrides, and fetching it returns the bytes.
    let target = service
        .download_export(&me, exported.export_id, "report.csv")
        .await
        .unwrap();
    let (base, query) = parse_query_params(&target.url);
    assert!(base.ends_with(&format!("/{key}")), "{base}");
    assert_eq!(
        query
            .get("response-content-disposition")
            .map(String::as_str),
        Some(content_disposition_for(ContentDisposition::Attachment, "report.csv").as_str())
    );
    assert_eq!(
        query.get("response-content-type").map(String::as_str),
        Some("application/octet-stream")
    );
    assert_eq!(
        query.get("response-cache-control").map(String::as_str),
        Some("private, no-store")
    );
    assert_eq!(query.get("X-Amz-Expires").map(String::as_str), Some("300"));
    let (status, _, body) = http_request(&target.url, "GET").await;
    assert_eq!(status, 200, "GET of the export URL");
    assert_eq!(body, payload.as_ref());

    // Another organization's caller signs only its own prefix, which S3 answers 404.
    let (other_org, other_user) = insert_org_user(&db, "Other Org").await;
    let other = caller(other_org, other_user, false);
    let foreign = service
        .download_export(&other, exported.export_id, "report.csv")
        .await
        .unwrap();
    let (foreign_base, _) = parse_query_params(&foreign.url);
    assert!(
        foreign_base.ends_with(&format!("/{}", export_key(other_org, exported.export_id))),
        "{foreign_base}"
    );
    let (foreign_status, _, _) = http_request(&foreign.url, "GET").await;
    assert_eq!(foreign_status, 404, "another org's export prefix is empty");

    store.delete(&key).await.unwrap();
    store
        .delete(&export_key(other_org, exported.export_id))
        .await
        .unwrap();
    db.finish().await;
}

#[tokio::test]
async fn export_limits_apply_on_real_s3() {
    let Some(cfg) = real_s3_config(26_214_400) else {
        return;
    };
    let db = TestDb::new().await;
    let (org_id, user_id) = insert_org_user(&db, "Limits Org").await;
    let me = caller(org_id, user_id, false);
    let (service, store) = real_s3_service(&db, cfg.clone());

    // Over-size is TooLarge, checked against a service with a tiny cap.
    let tiny = BlobService::new(
        db.pool.clone(),
        Arc::new(PgPermissionService::new(db.pool.clone())),
        store.clone(),
        S3Config {
            max_size_bytes: 4,
            ..cfg.clone()
        },
    );
    let too_large = tiny
        .put_export(&me, "big.csv", bytes::Bytes::from_static(b"12345"))
        .await
        .unwrap_err();
    assert!(matches!(too_large, BlobError::TooLarge), "{too_large:?}");

    // The 21st put in the window is RateLimited.
    let mut keys = Vec::new();
    for _ in 0..EXPORT_PUT_LIMIT {
        let exported = service
            .put_export(&me, "report.csv", bytes::Bytes::from_static(b"x"))
            .await
            .unwrap();
        keys.push(export_key(org_id, exported.export_id));
    }
    let limited = service
        .put_export(&me, "report.csv", bytes::Bytes::from_static(b"x"))
        .await
        .unwrap_err();
    assert!(
        matches!(
            limited,
            BlobError::RateLimited {
                retry_after_seconds: 1..=600
            }
        ),
        "{limited:?}"
    );
    for key in keys {
        store.delete(&key).await.unwrap();
    }

    db.finish().await;
}
