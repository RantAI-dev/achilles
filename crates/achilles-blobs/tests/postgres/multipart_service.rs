//! Uploads in parts as a service: start, part URLs, status, abort and the expiry pass, against
//! PostgreSQL and the in-process store that follows R2's rules. The quota arithmetic with the
//! real guard is proven in `achilles-workspace/tests/multipart_upload_pg.rs`.

use achilles_blobs::multipart::PART_SIZE;
use achilles_blobs::{
    BlobCleanupConfig, BlobCleanupDeps, BlobQuotaGuard, MultipartExpiryReport, MultipartState,
    MultipartUpload, NewMultipartUpload, S3ObjectStore, drain_orphan_keys,
    run_multipart_expiry_once,
};
use achilles_core::s3_config::LargeFileConfig;
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;

use super::orphan_keys::wait_for_lock_waiters;
use super::pending_cleanup::LedgerGuard;
use super::r2_mock::{Options, R2Mock, send};
use super::*;

const DEFAULT: BlobCleanupConfig = BlobCleanupConfig::DEFAULT;

/// Holds the next caller of `lock_org_storage`: a transaction that ends an upload stops there,
/// with the organization and the upload row locked.
#[derive(Default)]
struct GateGuard {
    ledger: Arc<LedgerGuard>,
    gate: Mutex<Option<(Arc<Notify>, Arc<Notify>)>>,
}

impl GateGuard {
    /// The first notify says a transaction is inside, the second lets it go on.
    fn hold_next(&self) -> (Arc<Notify>, Arc<Notify>) {
        let gate = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        *self.gate.lock().unwrap() = Some(gate.clone());
        gate
    }
}

impl BlobQuotaGuard for GateGuard {
    fn reserve<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
        size_bytes: i64,
        ttl: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        self.ledger.reserve(conn, org_id, blob_id, size_bytes, ttl)
    }

    fn release<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        self.ledger.release(conn, org_id, blob_id)
    }

    fn extend<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        self.ledger.extend(conn, org_id, blob_id)
    }

    fn lock_org_storage<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            let gate = self.gate.lock().unwrap().take();
            if let Some((entered, release)) = gate {
                entered.notify_one();
                release.notified().await;
            }
            self.ledger.lock_org_storage(conn, org_id).await
        })
    }
}

/// One org with one member, the R2 mock, and a service that reserves through [`GateGuard`].
struct Stage {
    f: Fixture,
    mock: R2Mock,
    guard: Arc<GateGuard>,
    service: Arc<BlobService>,
    org: Uuid,
    me: Caller,
}

impl Stage {
    async fn new() -> Self {
        Self::with(|config| config, |service| service).await
    }

    async fn with(
        config: impl FnOnce(S3Config) -> S3Config,
        build: impl FnOnce(BlobService) -> BlobService,
    ) -> Self {
        let f = Fixture::new().await;
        let org = f.create_org("Org").await;
        let user = f.create_user(org, "member").await;
        let mock = R2Mock::start(Options::default()).await;
        let config = config(mock.config());
        let guard = Arc::new(GateGuard::default());
        let store = Arc::new(S3ObjectStore::new(&config).unwrap());
        let service = BlobService::new(f.db.pool.clone(), f.perm.clone(), store, config)
            .with_quota_guard(guard.clone());
        Self {
            service: Arc::new(build(service)),
            f,
            mock,
            guard,
            org,
            me: caller(org, user, false),
        }
    }

    fn pool(&self) -> &PgPool {
        &self.f.db.pool
    }

    fn deps(&self) -> BlobCleanupDeps {
        BlobCleanupDeps {
            pool: self.pool().clone(),
            store: Arc::new(S3ObjectStore::new(&self.mock.config()).unwrap()),
            quota_guard: self.guard.clone(),
        }
    }

    async fn start(&self, size: i64) -> Result<MultipartUpload, BlobError> {
        self.service.start_multipart(&self.me, file(size)).await
    }

    async fn started(&self) -> MultipartUpload {
        self.start(100).await.unwrap()
    }

    async fn expiry(&self) -> MultipartExpiryReport {
        run_multipart_expiry_once(&self.deps(), DEFAULT)
            .await
            .unwrap()
    }

    async fn run(&self, sql: &'static str, id: Uuid) {
        sqlx::query(sql)
            .bind(id)
            .execute(self.pool())
            .await
            .unwrap();
    }

    /// Moves the deadline of an upload into the past.
    async fn expire(&self, id: Uuid) {
        self.run(
            "WITH b AS (UPDATE blobs SET expires_at = now() - interval '1 minute' WHERE id = $1) \
             UPDATE blob_multipart_uploads SET expires_at = now() - interval '1 minute' \
             WHERE blob_id = $1",
            id,
        )
        .await;
    }

    async fn count(&self, sql: &'static str) -> i64 {
        sqlx::query_scalar(sql)
            .bind(self.org)
            .fetch_one(self.pool())
            .await
            .unwrap()
    }

    async fn blobs(&self) -> i64 {
        self.count("SELECT count(*) FROM blobs WHERE org_id = $1")
            .await
    }

    async fn uploads(&self) -> i64 {
        self.count("SELECT count(*) FROM blob_multipart_uploads WHERE org_id = $1")
            .await
    }

    async fn reservations(&self) -> i64 {
        self.count("SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1")
            .await
    }

    async fn reserved_bytes(&self) -> i64 {
        self.count(
            "SELECT COALESCE((SELECT reserved_bytes FROM workspace_org_storage \
             WHERE org_id = $1), 0)",
        )
        .await
    }

    async fn tuples(&self) -> i64 {
        self.count(
            "SELECT count(*) FROM permission_tuples WHERE org_id = $1 AND object_type = 'blob'",
        )
        .await
    }

    async fn audits(&self, action: &str) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = $2")
            .bind(self.org)
            .bind(action)
            .fetch_one(self.pool())
            .await
            .unwrap()
    }

    /// Nothing of an upload is left but its audit rows.
    async fn assert_nothing_left(&self) {
        assert_eq!(
            (
                self.blobs().await,
                self.uploads().await,
                self.reservations().await,
                self.reserved_bytes().await,
                self.tuples().await,
            ),
            (0, 0, 0, 0, 0),
            "blobs, uploads, reservations, reserved bytes, tuples"
        );
    }

    async fn blob_status(&self, id: Uuid) -> Option<String> {
        sqlx::query_scalar("SELECT status FROM blobs WHERE id = $1")
            .bind(id)
            .fetch_optional(self.pool())
            .await
            .unwrap()
    }

    async fn upload_ids(&self, id: Uuid) -> (String, String) {
        sqlx::query_as(
            "SELECT storage_key, upload_id FROM blob_multipart_uploads WHERE blob_id = $1",
        )
        .bind(id)
        .fetch_one(self.pool())
        .await
        .unwrap()
    }

    /// The queued keys with their upload id and how many seconds from now they are due.
    async fn queued(&self) -> Vec<(String, Option<String>, i64)> {
        sqlx::query_as(
            "SELECT storage_key, upload_id, \
             extract(epoch FROM next_attempt_at - now())::bigint FROM blob_orphan_keys \
             ORDER BY storage_key",
        )
        .fetch_all(self.pool())
        .await
        .unwrap()
    }
}

fn file(size_bytes: i64) -> NewMultipartUpload {
    NewMultipartUpload {
        filename: "  Quarterly review.mp4 ".to_owned(),
        content_type: "Video/MP4".to_owned(),
        size_bytes,
    }
}

fn query_param(url: &str, name: &str) -> String {
    let (_, query) = url.split_once('?').unwrap();
    query
        .split('&')
        .find_map(|pair| pair.strip_prefix(&format!("{name}=")))
        .unwrap()
        .to_owned()
}

fn is_queued_for_16_minutes(due_in: i64) -> bool {
    (14 * 60..=16 * 60).contains(&due_in)
}

#[tokio::test]
async fn start_writes_the_blob_the_reservation_and_the_upload() {
    let s = Stage::new().await;
    let size = i64::try_from(PART_SIZE).unwrap() + 5;

    let upload = s.start(size).await.unwrap();

    assert_eq!(upload.filename, "Quarterly review.mp4");
    assert_eq!(upload.content_type, "video/mp4");
    assert_eq!(upload.size_bytes, size);
    assert_eq!(upload.state, MultipartState::Open);
    assert_eq!(upload.part_size_bytes, i64::try_from(PART_SIZE).unwrap());
    assert_eq!(upload.part_count, 2);
    assert!(upload.uploaded_parts.is_empty());
    assert!(upload.expires_at > upload.created_at);
    let id = upload.blob_id;
    let (status, kind, sha_is_null, hours): (String, String, bool, i64) = sqlx::query_as(
        "SELECT status, upload_kind, sha256 IS NULL, \
         round(extract(epoch FROM expires_at - created_at) / 3600)::bigint \
         FROM blobs WHERE id = $1",
    )
    .bind(id)
    .fetch_one(s.pool())
    .await
    .unwrap();
    assert_eq!(
        (status.as_str(), kind.as_str(), sha_is_null, hours),
        ("pending", "multipart", true, 24)
    );
    assert_eq!(s.reserved_bytes().await, size);
    assert_eq!(s.tuples().await, 2);
    assert_eq!(s.audits("blob.created").await, 1);
    let (key, upload_id) = s.upload_ids(id).await;
    assert!(key.starts_with(&format!("blobs/{}/{id}/", s.org)), "{key}");
    assert_eq!(s.mock.unfinished(), [upload_id]);
    let create = &s.mock.requests()[0];
    assert!(create.starts_with("POST /"), "{create}");
    assert!(
        create.contains("content-type: application/octet-stream")
            || create.contains("content-type: video/mp4"),
        "{create}"
    );
    assert!(
        create.contains("content-disposition: attachment"),
        "{create}"
    );
    s.f.finish().await;
}

#[tokio::test]
async fn start_checks_the_name_the_type_and_the_size() {
    let s = Stage::with(
        |config| config,
        |service| {
            service.with_large_files(LargeFileConfig {
                multipart_max_size_bytes: 10,
                media_download_ttl: None,
            })
        },
    )
    .await;

    let bad = NewMultipartUpload {
        filename: "a/b".to_owned(),
        content_type: "nonsense".to_owned(),
        size_bytes: 0,
    };
    let Err(BlobError::Invalid(errors)) = s.service.start_multipart(&s.me, bad).await else {
        panic!("a bad input is Invalid");
    };
    let fields: Vec<&str> = errors.iter().map(|error| error.field.as_str()).collect();
    assert_eq!(fields, ["/filename", "/contentType", "/sizeBytes"]);
    assert!(matches!(s.start(11).await, Err(BlobError::TooLarge)));
    s.assert_nothing_left().await;
    assert!(s.mock.requests().is_empty());

    assert_eq!(s.start(10).await.unwrap().part_count, 1);
    assert_eq!(s.start(1).await.unwrap().part_count, 1);
    s.f.finish().await;
}

#[tokio::test]
async fn a_failed_create_releases_the_reservation() {
    let s = Stage::new().await;
    s.mock.answer_next(
        500,
        "<Error><Code>InternalError</Code><Message>mock</Message></Error>",
    );

    let refused = s.start(100).await;

    assert!(
        matches!(refused, Err(BlobError::Upstream(_))),
        "{refused:?}"
    );
    s.assert_nothing_left().await;
    assert_eq!(s.audits("blob.deleted").await, 1);
    s.f.finish().await;
}

#[tokio::test]
async fn a_create_that_never_answers_releases_the_reservation() {
    let s = Stage::with(
        |mut config| {
            config.timeout = Duration::from_millis(300);
            config
        },
        |service| service,
    )
    .await;
    s.mock.delay_answers(Duration::from_secs(5));

    let refused = s.start(100).await;

    assert!(
        matches!(refused, Err(BlobError::Upstream(_))),
        "{refused:?}"
    );
    s.assert_nothing_left().await;
    s.f.finish().await;
}

#[tokio::test]
async fn a_database_error_after_create_leaves_nothing() {
    let s = Stage::new().await;
    for sql in [
        "CREATE FUNCTION refuse_upload_row() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN RAISE EXCEPTION 'no upload rows today'; END $$",
        "CREATE TRIGGER refuse_upload_row BEFORE INSERT ON blob_multipart_uploads \
         FOR EACH ROW EXECUTE FUNCTION refuse_upload_row()",
    ] {
        sqlx::query(sql).execute(s.pool()).await.unwrap();
    }

    let refused = s.start(100).await;

    assert!(
        matches!(refused, Err(BlobError::Internal(_))),
        "{refused:?}"
    );
    s.assert_nothing_left().await;
    assert!(s.mock.unfinished().is_empty(), "the S3 upload was aborted");
    let queued = s.queued().await;
    assert_eq!(queued.len(), 1, "{queued:?}");
    let (key, upload_id, due_in) = &queued[0];
    assert!(key.starts_with(&format!("blobs/{}/", s.org)), "{key}");
    assert!(upload_id.is_some());
    assert!(is_queued_for_16_minutes(*due_in), "{due_in}");
    s.f.finish().await;
}

#[tokio::test]
async fn a_rolled_back_second_commit_leaves_nothing() {
    let s = Stage::with(
        |config| config,
        |service| {
            service.with_commit_seam_for_test(Arc::new(|tx| {
                Box::pin(async move {
                    tx.rollback().await?;
                    Err(sqlx::Error::PoolClosed)
                })
            }))
        },
    )
    .await;

    assert!(matches!(s.start(100).await, Err(BlobError::Internal(_))));

    s.assert_nothing_left().await;
    assert!(s.mock.unfinished().is_empty());
    s.f.finish().await;
}

#[tokio::test]
async fn a_lost_commit_answer_keeps_the_upload() {
    for settles_late in [false, true] {
        let s = Stage::with(
            |config| config,
            |service| {
                service.with_commit_seam_for_test(Arc::new(move |tx| {
                    Box::pin(async move {
                        if settles_late {
                            // The answer is lost while the commit is still on its way.
                            tokio::spawn(async move {
                                tokio::time::sleep(Duration::from_millis(300)).await;
                                tx.commit().await.unwrap();
                            });
                        } else {
                            tx.commit().await?;
                        }
                        Err(sqlx::Error::PoolClosed)
                    })
                }))
            },
        )
        .await;

        let upload = s.start(100).await.expect("the upload is there");

        assert_eq!(upload.state, MultipartState::Open, "late: {settles_late}");
        assert_eq!(s.uploads().await, 1);
        assert_eq!(s.blobs().await, 1);
        assert_eq!(s.reservations().await, 1);
        let (_, upload_id) = s.upload_ids(upload.blob_id).await;
        assert_eq!(s.mock.unfinished(), [upload_id]);
        assert!(s.queued().await.is_empty());
        s.f.finish().await;
    }
}

#[tokio::test]
async fn a_crash_between_the_two_transactions_is_cleaned() {
    let s = Stage::new().await;
    s.mock.delay_answers(Duration::from_secs(30));
    let (service, me) = (s.service.clone(), s.me.clone());
    let start = tokio::spawn(async move { service.start_multipart(&me, file(100)).await });
    tokio::time::timeout(Duration::from_secs(10), async {
        while s.mock.requests().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("S3 was asked to create the upload");
    // The process dies while S3 is answering: nothing after the first transaction runs.
    start.abort();
    assert!(start.await.unwrap_err().is_cancelled());
    assert_eq!(
        (s.blobs().await, s.uploads().await, s.reservations().await),
        (1, 0, 1)
    );

    let young = s.expiry().await;
    assert_eq!(
        young,
        MultipartExpiryReport::default(),
        "younger than an hour"
    );
    assert_eq!(s.blobs().await, 1);

    sqlx::query("UPDATE blobs SET created_at = now() - interval '61 minutes' WHERE org_id = $1")
        .bind(s.org)
        .execute(s.pool())
        .await
        .unwrap();
    let report = s.expiry().await;

    assert_eq!(report.unstarted_removed, 1, "{report:?}");
    s.assert_nothing_left().await;
    assert_eq!(s.audits("blob.deleted").await, 1);
    s.f.finish().await;
}

#[tokio::test]
async fn twenty_five_starts_at_once_give_twenty() {
    let s = Stage::new().await;
    let barrier = Arc::new(Barrier::new(25));
    let starts: Vec<_> = (0..25)
        .map(|_| {
            let (service, me) = (s.service.clone(), s.me.clone());
            let barrier = barrier.clone();
            tokio::spawn(async move {
                barrier.wait().await;
                service.start_multipart(&me, file(10)).await
            })
        })
        .collect();

    let mut started = 0;
    let mut refused = 0;
    for start in starts {
        match start.await.unwrap() {
            Ok(_) => started += 1,
            Err(BlobError::TooManyUploads) => refused += 1,
            Err(other) => panic!("unexpected {other:?}"),
        }
    }

    assert_eq!((started, refused), (20, 5));
    assert_eq!(s.blobs().await, 20);
    assert_eq!(s.reservations().await, 20);
    assert_eq!(s.reserved_bytes().await, 200);
    s.f.finish().await;
}

#[tokio::test]
async fn expired_uploads_do_not_count() {
    let s = Stage::new().await;
    let mut ids = Vec::new();
    for _ in 0..20 {
        ids.push(s.started().await.blob_id);
    }
    assert!(matches!(s.start(100).await, Err(BlobError::TooManyUploads)));
    // Another person and an aborted upload are not counted either.
    let colleague = caller(s.org, s.f.create_user(s.org, "member").await, false);
    s.service
        .start_multipart(&colleague, file(100))
        .await
        .unwrap();

    s.service.abort_multipart(&s.me, ids[0]).await.unwrap();
    s.started().await;
    assert!(matches!(s.start(100).await, Err(BlobError::TooManyUploads)));

    s.expire(ids[1]).await;
    s.started().await;
    assert!(matches!(s.start(100).await, Err(BlobError::TooManyUploads)));
    s.f.finish().await;
}

#[tokio::test]
async fn another_person_gets_not_found() {
    let s = Stage::new().await;
    let upload = s.started().await;
    let single = s
        .service
        .create(&s.me, new_blob("a.txt", "text/plain", b"single"))
        .await
        .unwrap()
        .blob
        .id;
    let colleague = caller(s.org, s.f.create_user(s.org, "member").await, false);
    let other_org = s.f.create_org("Other").await;
    let stranger = caller(other_org, s.f.create_user(other_org, "member").await, false);
    let asked = [
        (&colleague, upload.blob_id),
        (&stranger, upload.blob_id),
        (&s.me, Uuid::now_v7()),
        (&s.me, Uuid::nil()),
        (&s.me, single),
    ];
    let before = s.mock.requests().len();

    for (who, id) in asked {
        let urls = s.service.multipart_part_urls(who, id, &[1]).await;
        assert!(matches!(urls, Err(BlobError::NotFound)), "urls {urls:?}");
        // Not found comes before any judgement of the input.
        let urls = s.service.multipart_part_urls(who, id, &[]).await;
        assert!(matches!(urls, Err(BlobError::NotFound)), "urls {urls:?}");
        let status = s.service.multipart_status(who, id).await;
        assert!(matches!(status, Err(BlobError::NotFound)), "{status:?}");
        let abort = s.service.abort_multipart(who, id).await;
        assert!(matches!(abort, Err(BlobError::NotFound)), "{abort:?}");
    }

    assert_eq!(s.mock.requests().len(), before, "S3 was not asked");
    assert_eq!(
        s.blob_status(upload.blob_id).await.as_deref(),
        Some("pending")
    );
    assert_eq!(s.reservations().await, 1);
    s.f.finish().await;
}

#[tokio::test]
async fn part_urls_never_outlive_the_upload() {
    let s = Stage::new().await;
    let size = i64::try_from(PART_SIZE).unwrap() + 5;
    let upload = s.start(size).await.unwrap();
    let id = upload.blob_id;

    let urls = s
        .service
        .multipart_part_urls(&s.me, id, &[2, 1])
        .await
        .unwrap();
    let numbers: Vec<u32> = urls.parts.iter().map(|part| part.part_number).collect();
    assert_eq!(numbers, [2, 1], "in the asked order");
    assert_eq!(urls.parts[0].size_bytes, 5);
    assert_eq!(urls.parts[1].size_bytes, PART_SIZE);
    assert_eq!(query_param(&urls.parts[0].url, "X-Amz-Expires"), "900");
    assert!(urls.expires_at < upload.expires_at);
    let sent = send("PUT", &urls.parts[0].url, &[], b"12345").await;
    assert_eq!(sent.status, 200, "{}", sent.text());

    for numbers in [vec![], vec![0], vec![3], vec![1, 1], (1..=101).collect()] {
        let refused = s.service.multipart_part_urls(&s.me, id, &numbers).await;
        assert!(
            matches!(refused, Err(BlobError::Invalid(_))),
            "{numbers:?}: {refused:?}"
        );
    }

    s.run(
        "UPDATE blob_multipart_uploads SET expires_at = now() + interval '90 seconds' \
         WHERE blob_id = $1",
        id,
    )
    .await;
    let near = s
        .service
        .multipart_part_urls(&s.me, id, &[1])
        .await
        .unwrap();
    let ttl: u64 = query_param(&near.parts[0].url, "X-Amz-Expires")
        .parse()
        .unwrap();
    assert!((80..=90).contains(&ttl), "{ttl}");
    let upload = s.service.multipart_status(&s.me, id).await.unwrap();
    assert!(
        near.expires_at <= upload.expires_at,
        "{} > {}",
        near.expires_at,
        upload.expires_at
    );

    s.expire(id).await;
    let late = s.service.multipart_part_urls(&s.me, id, &[1]).await;
    assert!(matches!(late, Err(BlobError::Conflict)), "{late:?}");
    s.service.abort_multipart(&s.me, id).await.unwrap();
    let ended = s.service.multipart_part_urls(&s.me, id, &[1]).await;
    assert!(matches!(ended, Err(BlobError::Conflict)), "{ended:?}");
    s.f.finish().await;
}

#[tokio::test]
async fn status_lists_what_s3_has() {
    let s = Stage::new().await;
    let size = i64::try_from(PART_SIZE).unwrap() + 5;
    let id = s.start(size).await.unwrap().blob_id;
    let empty = s.service.multipart_status(&s.me, id).await.unwrap();
    assert!(empty.uploaded_parts.is_empty());

    let urls = s
        .service
        .multipart_part_urls(&s.me, id, &[2])
        .await
        .unwrap();
    let sent = send("PUT", &urls.parts[0].url, &[], b"12345").await;
    let etag = sent.header("etag").unwrap().to_owned();

    let status = s.service.multipart_status(&s.me, id).await.unwrap();
    assert_eq!(status.state, MultipartState::Open);
    let parts: Vec<(u32, u64, &str)> = status
        .uploaded_parts
        .iter()
        .map(|part| (part.part_number, part.size_bytes, part.etag.as_str()))
        .collect();
    assert_eq!(parts, [(2, 5, etag.as_str())]);

    // S3 no longer knows the upload while the row still says open.
    let (key, upload_id) = s.upload_ids(id).await;
    let store = S3ObjectStore::new(&s.mock.config()).unwrap();
    store.abort_multipart(&key, &upload_id).await.unwrap();
    let unknown = s.service.multipart_status(&s.me, id).await.unwrap();
    assert_eq!(unknown.state, MultipartState::Open);
    assert!(unknown.uploaded_parts.is_empty());

    s.mock.unavailable_for(1);
    let down = s.service.multipart_status(&s.me, id).await;
    assert!(matches!(down, Err(BlobError::Upstream(_))), "{down:?}");

    s.service.abort_multipart(&s.me, id).await.unwrap();
    let before = s.mock.requests().len();
    let ended = s.service.multipart_status(&s.me, id).await.unwrap();
    assert_eq!(ended.state, MultipartState::Aborted);
    assert!(ended.uploaded_parts.is_empty());
    assert_eq!(
        s.mock.requests().len(),
        before,
        "only an open upload is listed"
    );
    s.f.finish().await;
}

#[tokio::test]
async fn an_abort_keeps_its_queue_row() {
    let s = Stage::new().await;
    let id = s.started().await.blob_id;
    let (key, upload_id) = s.upload_ids(id).await;

    s.service.abort_multipart(&s.me, id).await.unwrap();

    assert!(s.mock.unfinished().is_empty(), "aborted at once");
    assert_eq!(s.blob_status(id).await.as_deref(), Some("failed"));
    assert_eq!(s.reservations().await, 0);
    assert_eq!(s.reserved_bytes().await, 0);
    assert_eq!(s.audits("blob.multipart_aborted").await, 1);
    let queued = s.queued().await;
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].0, key);
    assert_eq!(queued[0].1.as_deref(), Some(upload_id.as_str()));
    assert!(is_queued_for_16_minutes(queued[0].2), "{queued:?}");
    let drained = drain_orphan_keys(&s.deps(), DEFAULT).await.unwrap();
    assert_eq!(drained.claimed, 0, "a part URL may still be in use");

    // Once more is the same success and writes nothing.
    s.service.abort_multipart(&s.me, id).await.unwrap();
    assert_eq!(s.audits("blob.multipart_aborted").await, 1);
    assert_eq!(s.queued().await.len(), 1);
    s.f.finish().await;
}

#[tokio::test]
async fn abort_refuses_every_state_after_open() {
    let s = Stage::new().await;
    let id = s.started().await.blob_id;
    for state in ["completing", "verifying", "ready", "failed"] {
        sqlx::query(
            "UPDATE blob_multipart_uploads SET state = $2, next_verify_at = now() \
             WHERE blob_id = $1",
        )
        .bind(id)
        .bind(state)
        .execute(s.pool())
        .await
        .unwrap();
        let refused = s.service.abort_multipart(&s.me, id).await;
        assert!(
            matches!(refused, Err(BlobError::Conflict)),
            "{state}: {refused:?}"
        );
    }
    assert_eq!(s.blob_status(id).await.as_deref(), Some("pending"));
    assert_eq!(s.reservations().await, 1);
    assert!(s.queued().await.is_empty());
    s.f.finish().await;
}

#[tokio::test]
async fn expiry_aborts_only_expired_open_uploads() {
    let s = Stage::new().await;
    let expired = s.started().await.blob_id;
    let running = s.started().await.blob_id;
    let checking = s.started().await.blob_id;
    s.expire(expired).await;
    s.expire(checking).await;
    s.run(
        "UPDATE blob_multipart_uploads SET state = 'verifying', next_verify_at = now() \
         WHERE blob_id = $1",
        checking,
    )
    .await;

    let report = s.expiry().await;

    assert_eq!(report.expired, 1, "{report:?}");
    assert_eq!(report.failed, 0);
    assert_eq!(s.blob_status(expired).await.as_deref(), Some("failed"));
    assert_eq!(s.blob_status(running).await.as_deref(), Some("pending"));
    assert_eq!(s.blob_status(checking).await.as_deref(), Some("pending"));
    assert_eq!(s.reservations().await, 2);
    assert_eq!(s.mock.unfinished().len(), 2);
    let (actor, reason): (String, String) = sqlx::query_as(
        "SELECT actor_type, metadata->>'reason' FROM audit_logs \
         WHERE org_id = $1 AND action = 'blob.multipart_aborted'",
    )
    .bind(s.org)
    .fetch_one(s.pool())
    .await
    .unwrap();
    assert_eq!(
        (actor.as_str(), reason.as_str()),
        ("system", "upload_expired")
    );
    s.f.finish().await;
}

#[tokio::test]
async fn one_failing_upload_does_not_stop_the_expiry_of_the_others() {
    let s = Stage::new().await;
    let mut ids = Vec::new();
    for _ in 0..3 {
        let id = s.started().await.blob_id;
        s.expire(id).await;
        ids.push(id);
    }
    *s.guard.ledger.fail_release_of.lock().unwrap() = Some(ids[0]);
    let one_at_a_time = BlobCleanupConfig {
        pending_batch_limit: 1,
        ..DEFAULT
    };

    let report = run_multipart_expiry_once(&s.deps(), one_at_a_time)
        .await
        .unwrap();

    assert_eq!((report.expired, report.failed), (2, 1), "{report:?}");
    assert_eq!(s.blob_status(ids[0]).await.as_deref(), Some("pending"));
    s.f.finish().await;
}

#[tokio::test]
async fn abort_races_expiry_and_frees_once() {
    let s = Stage::new().await;

    // The abort holds the row: expiry leaves it.
    let first = s.started().await.blob_id;
    s.expire(first).await;
    let (entered, release) = s.guard.hold_next();
    let (service, me) = (s.service.clone(), s.me.clone());
    let abort = tokio::spawn(async move { service.abort_multipart(&me, first).await });
    entered.notified().await;
    let report = tokio::time::timeout(Duration::from_secs(10), s.expiry())
        .await
        .expect("expiry skips a locked upload");
    assert_eq!((report.expired, report.left), (0, 1), "{report:?}");
    release.notify_one();
    abort.await.unwrap().unwrap();

    // Expiry holds the row: the abort waits and then finds it aborted.
    let second = s.started().await.blob_id;
    s.expire(second).await;
    let (entered, release) = s.guard.hold_next();
    let deps = s.deps();
    let expiry = tokio::spawn(async move { run_multipart_expiry_once(&deps, DEFAULT).await });
    entered.notified().await;
    let (service, me) = (s.service.clone(), s.me.clone());
    let abort = tokio::spawn(async move { service.abort_multipart(&me, second).await });
    wait_for_lock_waiters(s.pool(), "%", 1).await;
    release.notify_one();
    assert_eq!(expiry.await.unwrap().unwrap().expired, 1);
    abort.await.unwrap().unwrap();

    // Both at once, whichever comes first.
    for _ in 0..10 {
        let id = s.started().await.blob_id;
        s.expire(id).await;
        let (service, me) = (s.service.clone(), s.me.clone());
        let abort = tokio::spawn(async move { service.abort_multipart(&me, id).await });
        s.expiry().await;
        abort.await.unwrap().unwrap();
    }

    assert_eq!(s.reservations().await, 0);
    assert_eq!(s.reserved_bytes().await, 0);
    assert_eq!(s.audits("blob.multipart_aborted").await, 12);
    s.f.finish().await;
}

#[tokio::test]
async fn an_organization_delete_during_an_abort_does_not_deadlock() {
    let s = Stage::new().await;
    let id = s.started().await.blob_id;
    let (entered, release) = s.guard.hold_next();
    let (service, me) = (s.service.clone(), s.me.clone());
    let abort = tokio::spawn(async move { service.abort_multipart(&me, id).await });
    entered.notified().await;
    let (pool, org) = (s.pool().clone(), s.org);
    let delete = tokio::spawn(async move {
        sqlx::query("DELETE FROM organizations WHERE id = $1")
            .bind(org)
            .execute(&pool)
            .await
    });
    wait_for_lock_waiters(s.pool(), "%", 1).await;

    release.notify_one();

    let (abort, delete) = (abort.await.unwrap(), delete.await.unwrap());
    abort.expect("the abort goes first");
    delete.expect("then the organization goes");
    s.f.finish().await;
}

#[tokio::test]
async fn old_failed_rows_go_and_ready_rows_stay() {
    let s = Stage::new().await;
    let mut ids = Vec::new();
    for _ in 0..4 {
        ids.push(s.started().await.blob_id);
    }
    let [old_aborted, old_failed, young, ready] = ids[..] else {
        panic!("four uploads")
    };
    for id in [old_aborted, old_failed, young] {
        s.service.abort_multipart(&s.me, id).await.unwrap();
    }
    s.run(
        "UPDATE blob_multipart_uploads SET state = 'failed' WHERE blob_id = $1",
        old_failed,
    )
    .await;
    s.run(
        "UPDATE blob_multipart_uploads SET state = 'ready' WHERE blob_id = $1",
        ready,
    )
    .await;
    s.run(
        "UPDATE blobs SET status = 'ready', sha256 = sha256('x'), storage_key = 'blobs/ready', \
         uploaded_at = now() WHERE id = $1",
        ready,
    )
    .await;
    for (id, age) in [
        (old_aborted, 25),
        (old_failed, 25),
        (young, 23),
        (ready, 25),
    ] {
        sqlx::query(
            "UPDATE blob_multipart_uploads SET updated_at = now() - $2 * interval '1 hour' \
             WHERE blob_id = $1",
        )
        .bind(id)
        .bind(age)
        .execute(s.pool())
        .await
        .unwrap();
    }
    let queued = s.queued().await;

    let report = s.expiry().await;

    assert_eq!(report.ended_removed, 2, "{report:?}");
    assert_eq!((report.failed, report.kept_referenced), (0, 0));
    for id in [old_aborted, old_failed] {
        assert_eq!(s.blob_status(id).await, None);
    }
    assert_eq!(s.blob_status(young).await.as_deref(), Some("failed"));
    assert_eq!(s.blob_status(ready).await.as_deref(), Some("ready"));
    assert_eq!(s.uploads().await, 2);
    assert_eq!(s.tuples().await, 4, "two blobs keep their two tuples");
    assert_eq!(s.audits("blob.deleted").await, 2);
    let keys = |rows: &[(String, Option<String>, i64)]| {
        rows.iter().map(|row| row.0.clone()).collect::<Vec<_>>()
    };
    assert_eq!(
        keys(&s.queued().await),
        keys(&queued),
        "removing an ended upload queues nothing new"
    );
    s.f.finish().await;
}
