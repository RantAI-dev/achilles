//! What the tests of completing and verifying share: one org with one member, a mock or a real S3
//! behind a store whose answers a test can change, and uploads with their parts sent.

use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

use achilles_blobs::multipart::{PART_SIZE, part_length};
use achilles_blobs::{
    BlobCleanupDeps, BlobQuotaGuard, BlobScanHook, CompletedPart, MultipartState,
    NewMultipartUpload, StoredPart, VerifierConfig, VerifyStep,
};
use sqlx::PgPool;
use tokio::sync::Notify;

use super::pending_cleanup::LedgerGuard;
use super::r2_mock::{Options, R2Mock, send};
use super::*;

/// Short enough for a test to wait out, long enough for a loaded machine.
pub(super) const LIMITS: VerifierConfig = VerifierConfig {
    complete_timeout: Duration::from_secs(20),
    read_timeout: Duration::from_secs(20),
    scan_timeout: Duration::from_secs(5),
    lease: Duration::from_secs(60),
    poll_interval: Duration::from_millis(50),
};

/// What the store does in place of, or around, the next call of one kind.
pub(super) enum Trick {
    /// Holds the call: the first notify says it arrived, the second lets it go on.
    Hold(Arc<Notify>, Arc<Notify>),
    /// Answers with this error and does nothing.
    Fail(StoreError),
    /// Does the work and then answers with this error.
    LoseAnswer(StoreError),
}

/// A real store with one-shot tricks in front of `complete`, `head` and the read.
pub(super) struct TrickStore {
    inner: Arc<dyn ObjectStore>,
    pub(super) complete: Mutex<Option<Trick>>,
    pub(super) head: Mutex<Option<Trick>>,
    pub(super) read: Mutex<Option<Trick>>,
    pub(super) completes: AtomicUsize,
    pub(super) reads: AtomicUsize,
}

impl TrickStore {
    fn new(inner: Arc<dyn ObjectStore>) -> Self {
        Self {
            inner,
            complete: Mutex::default(),
            head: Mutex::default(),
            read: Mutex::default(),
            completes: AtomicUsize::new(0),
            reads: AtomicUsize::new(0),
        }
    }

    /// Holds the next call at `slot`.
    pub(super) fn hold(slot: &Mutex<Option<Trick>>) -> (Arc<Notify>, Arc<Notify>) {
        let gate = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        *slot.lock().unwrap() = Some(Trick::Hold(gate.0.clone(), gate.1.clone()));
        gate
    }

    async fn around<T>(
        slot: &Mutex<Option<Trick>>,
        call: impl Future<Output = Result<T, StoreError>>,
    ) -> Result<T, StoreError> {
        let trick = slot.lock().unwrap().take();
        match trick {
            None => call.await,
            Some(Trick::Hold(entered, release)) => {
                entered.notify_one();
                release.notified().await;
                call.await
            }
            Some(Trick::Fail(err)) => Err(err),
            Some(Trick::LoseAnswer(err)) => {
                call.await?;
                Err(err)
            }
        }
    }
}

impl ObjectStore for TrickStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(Self::around(&self.head, self.inner.head(key)))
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

    fn read_verified_stream<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
        frame_idle_timeout: Duration,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        Box::pin(Self::around(
            &self.read,
            self.inner
                .read_verified_stream(key, max_bytes, frame_idle_timeout),
        ))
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
        self.inner.put(key, bytes, content_type)
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        continuation_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
        self.inner.list_prefix(prefix, continuation_token)
    }

    fn create_multipart<'a>(
        &'a self,
        key: &'a str,
        content_type: &'a str,
        content_disposition: &'a str,
    ) -> BoxFuture<'a, Result<String, StoreError>> {
        self.inner
            .create_multipart(key, content_type, content_disposition)
    }

    fn complete_multipart<'a>(
        &'a self,
        key: &'a str,
        upload_id: &'a str,
        parts: &'a [CompletedPart],
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        self.completes.fetch_add(1, Ordering::SeqCst);
        Box::pin(Self::around(
            &self.complete,
            self.inner.complete_multipart(key, upload_id, parts),
        ))
    }

    fn abort_multipart<'a>(
        &'a self,
        key: &'a str,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        self.inner.abort_multipart(key, upload_id)
    }

    fn list_parts<'a>(
        &'a self,
        key: &'a str,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<StoredPart>, StoreError>> {
        self.inner.list_parts(key, upload_id)
    }
}

/// Refuses every file, or breaks the first `broken` times.
#[derive(Default)]
pub(super) struct Scanner {
    pub(super) refuse: bool,
    pub(super) broken: AtomicU32,
    pub(super) seen: Mutex<Vec<Option<String>>>,
}

impl BlobScanHook for Scanner {
    fn scan<'a>(
        &'a self,
        _org_id: Uuid,
        _blob_id: Uuid,
        _storage_key: &'a str,
        detected_type: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        self.seen
            .lock()
            .unwrap()
            .push(detected_type.map(str::to_owned));
        let broken = self
            .broken
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |left| {
                left.checked_sub(1)
            })
            .is_ok();
        let answer = if broken {
            Err(BlobError::Upstream("scanner down".to_owned()))
        } else if self.refuse {
            Err(BlobError::Invalid(Vec::new()))
        } else {
            Ok(())
        };
        Box::pin(async move { answer })
    }
}

/// An upload with every part sent to the store and not yet completed.
pub(super) struct Sent {
    pub(super) id: Uuid,
    pub(super) key: String,
    pub(super) upload_id: String,
    pub(super) parts: Vec<CompletedPart>,
    pub(super) bytes: Vec<u8>,
}

/// One org with one member over a mock S3 or a real one.
pub(super) struct Stage {
    pub(super) f: Fixture,
    pub(super) mock: R2Mock,
    pub(super) config: S3Config,
    pub(super) store: Arc<TrickStore>,
    pub(super) ledger: Arc<LedgerGuard>,
    pub(super) service: Arc<BlobService>,
    pub(super) org: Uuid,
    pub(super) me: Caller,
}

impl Stage {
    pub(super) async fn new() -> Self {
        Self::build(None, |service| service).await
    }

    pub(super) async fn scanning(scanner: Arc<Scanner>) -> Self {
        Self::build(None, |service| service.with_scan_hook(scanner)).await
    }

    /// `real` names the S3 to use in place of the mock.
    pub(super) async fn build(
        real: Option<S3Config>,
        build: impl FnOnce(BlobService) -> BlobService,
    ) -> Self {
        let f = Fixture::new().await;
        let org = f.create_org("Org").await;
        let user = f.create_user(org, "member").await;
        let mock = R2Mock::start(Options::default()).await;
        let config = real.unwrap_or_else(|| mock.config());
        let ledger = Arc::new(LedgerGuard::default());
        let store = Arc::new(TrickStore::new(Arc::new(
            S3ObjectStore::new(&config).unwrap(),
        )));
        let service = BlobService::new(
            f.db.pool.clone(),
            f.perm.clone(),
            store.clone(),
            config.clone(),
        )
        .with_quota_guard(ledger.clone());
        Self {
            service: Arc::new(build(service)),
            f,
            mock,
            config,
            store,
            ledger,
            org,
            me: caller(org, user, false),
        }
    }

    pub(super) fn pool(&self) -> &PgPool {
        &self.f.db.pool
    }

    pub(super) fn deps(&self) -> BlobCleanupDeps {
        BlobCleanupDeps {
            pool: self.pool().clone(),
            store: Arc::new(S3ObjectStore::new(&self.config).unwrap()),
            quota_guard: self.ledger.clone() as Arc<dyn BlobQuotaGuard>,
        }
    }

    /// Starts an upload of `bytes` and sends every part through its own URL.
    pub(super) async fn send(&self, bytes: Vec<u8>) -> Sent {
        let size = i64::try_from(bytes.len()).unwrap();
        let file = NewMultipartUpload {
            filename: "review.mp4".to_owned(),
            content_type: "video/mp4".to_owned(),
            size_bytes: size,
        };
        let upload = self.service.start_multipart(&self.me, file).await.unwrap();
        let id = upload.blob_id;
        let numbers: Vec<u32> = (1..=upload.part_count).collect();
        let urls = self
            .service
            .multipart_part_urls(&self.me, id, &numbers)
            .await
            .unwrap();
        let mut parts = Vec::new();
        for (url, chunk) in urls.parts.iter().zip(bytes.chunks(PART_SIZE as usize)) {
            assert_eq!(
                Some(chunk.len() as u64),
                part_length(bytes.len() as u64, url.part_number)
            );
            let answer = send("PUT", &url.url, &[], chunk).await;
            assert_eq!(answer.status, 200, "{}", answer.text());
            parts.push(CompletedPart {
                part_number: url.part_number,
                etag: answer.header("etag").unwrap().to_owned(),
            });
        }
        let (key, upload_id) = sqlx::query_as(
            "SELECT storage_key, upload_id FROM blob_multipart_uploads WHERE blob_id = $1",
        )
        .bind(id)
        .fetch_one(self.pool())
        .await
        .unwrap();
        Sent {
            id,
            key,
            upload_id,
            parts,
            bytes,
        }
    }

    pub(super) async fn complete(&self, sent: &Sent) -> Result<MultipartState, BlobError> {
        self.service
            .complete_multipart(&self.me, sent.id, &sent.parts)
            .await
            .map(|upload| upload.state)
    }

    /// An upload handed to the verifier.
    pub(super) async fn completed(&self, bytes: Vec<u8>) -> Sent {
        let sent = self.send(bytes).await;
        assert_eq!(
            self.complete(&sent).await.unwrap(),
            MultipartState::Completing
        );
        sent
    }

    pub(super) async fn verify(&self) -> Option<VerifyStep> {
        self.service.verify_next_upload(LIMITS).await.unwrap()
    }

    /// Takes an upload that S3 no longer has through the two looks that are too early to call it
    /// gone, and answers what the third did.
    pub(super) async fn verify_gone(&self, id: Uuid) -> Option<VerifyStep> {
        for _ in 0..2 {
            assert_eq!(self.verify().await, Some(VerifyStep::Retry));
            self.make_due(id).await;
        }
        self.verify().await
    }

    /// Makes a waiting upload due now, as if its back-off had passed.
    pub(super) async fn make_due(&self, id: Uuid) {
        // Both times move, so the next back-off still reads the last wait from their distance.
        self.run(
            "UPDATE blob_multipart_uploads SET next_verify_at = now(), \
             updated_at = updated_at - (next_verify_at - now()) WHERE blob_id = $1",
            id,
        )
        .await;
    }

    /// Lets the claim on an upload run out.
    pub(super) async fn lapse(&self, id: Uuid) {
        self.run(
            "UPDATE blob_multipart_uploads SET verify_lease_until = now() - interval '1 second' \
             WHERE blob_id = $1",
            id,
        )
        .await;
    }

    pub(super) async fn run(&self, sql: &'static str, id: Uuid) {
        sqlx::query(sql)
            .bind(id)
            .execute(self.pool())
            .await
            .unwrap();
    }

    /// `(upload state, blob status, verify attempts)`.
    pub(super) async fn states(&self, id: Uuid) -> (String, String, i32) {
        sqlx::query_as(
            "SELECT u.state, b.status, u.verify_attempts FROM blob_multipart_uploads u \
             JOIN blobs b ON b.org_id = u.org_id AND b.id = u.blob_id WHERE u.blob_id = $1",
        )
        .bind(id)
        .fetch_one(self.pool())
        .await
        .unwrap()
    }

    /// `(reserved bytes, reservation rows)`.
    pub(super) async fn reserved(&self) -> (i64, i64) {
        sqlx::query_as(
            "SELECT COALESCE((SELECT reserved_bytes FROM workspace_org_storage \
               WHERE org_id = $1), 0), \
             (SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1)",
        )
        .bind(self.org)
        .fetch_one(self.pool())
        .await
        .unwrap()
    }

    pub(super) async fn audits(&self, action: &str) -> Vec<serde_json::Value> {
        sqlx::query_scalar(
            "SELECT metadata FROM audit_logs WHERE org_id = $1 AND action = $2 ORDER BY id",
        )
        .bind(self.org)
        .bind(action)
        .fetch_all(self.pool())
        .await
        .unwrap()
    }

    /// `(event type, target user, delivery mode, payload)` of every message about a blob.
    pub(super) async fn messages(&self) -> Vec<(String, Uuid, String, serde_json::Value)> {
        sqlx::query_as(
            "SELECT event_type, target_user_id, delivery_mode, payload FROM outbox_events \
             WHERE org_id = $1 AND aggregate_type = 'blob' ORDER BY id",
        )
        .bind(self.org)
        .fetch_all(self.pool())
        .await
        .unwrap()
    }

    /// The queued keys with their upload id and how many seconds from now they are due.
    pub(super) async fn queued(&self) -> Vec<(String, Option<String>, i64)> {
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

/// A file of `size` bytes that no sniffer knows.
pub(super) fn unknown_bytes(size: usize) -> Vec<u8> {
    (0..size).map(|i| (i % 251) as u8).collect()
}
