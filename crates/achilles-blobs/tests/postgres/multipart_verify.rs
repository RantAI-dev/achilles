//! The verifier against PostgreSQL and S3: every end an upload can come to, the claims that keep
//! workers apart, and what survives a crash, a broken answer or an S3 outage.

use std::sync::atomic::{AtomicBool, Ordering};

use achilles_blobs::multipart::PART_SIZE;
use achilles_blobs::{
    BlobCleanupConfig, BlobScanHook, FailReason, VerifierConfig, VerifyStep, drain_orphan_keys,
    run_multipart_verifier,
};
use serde_json::json;
use tokio::sync::watch;

use super::multipart_stage::*;
use super::orphan_keys::wait_for_lock_waiters;
use super::*;

const HOUR: i64 = 60 * 60;
const TWO_PARTS: usize = PART_SIZE as usize + 100;

/// Verifies on a task of its own.
fn worker(s: &Stage, limits: VerifierConfig) -> JoinHandle<Option<VerifyStep>> {
    let service = s.service.clone();
    tokio::spawn(async move { service.verify_next_upload(limits).await.unwrap() })
}

/// The blob is `failed`, its space is back, and its key waits an hour for a late object.
async fn assert_failed(s: &Stage, sent: &Sent, reason: FailReason) {
    let (state, status, _) = s.states(sent.id).await;
    assert_eq!((state.as_str(), status.as_str()), ("failed", "failed"));
    assert_eq!(s.reserved().await, (0, 0));
    let queued = s.queued().await;
    let (_, upload_id, due) = queued
        .iter()
        .find(|(key, ..)| *key == sent.key)
        .expect("the key is queued");
    assert_eq!(upload_id.as_deref(), Some(sent.upload_id.as_str()));
    assert!((HOUR - 60..=HOUR).contains(due), "due in {due} s");
    let audits = s.audits("blob.multipart_failed").await;
    assert_eq!(audits, [json!({ "reason": reason.as_str() })]);
    let messages = s.messages().await;
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].0, "blob.failed");
    assert_eq!(s.service.verifier_stats().failed_total(reason), 1);
}

#[tokio::test]
async fn a_completed_upload_becomes_ready() {
    let s = Stage::new().await;
    let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
    bytes.resize(TWO_PARTS, 7);
    let sent = s.completed(bytes).await;
    s.service.measure_verifier_queue().await.unwrap();
    assert_eq!(s.service.verifier_stats().queue_length(), 1);

    assert_eq!(s.verify().await, Some(VerifyStep::Ready));
    assert_eq!(s.verify().await, None);

    let row: (
        String,
        Option<Vec<u8>>,
        Option<String>,
        Option<String>,
        bool,
    ) = sqlx::query_as(
        "SELECT status, sha256, detected_type, storage_key, uploaded_at IS NOT NULL \
         FROM blobs WHERE id = $1",
    )
    .bind(sent.id)
    .fetch_one(s.pool())
    .await
    .unwrap();
    assert_eq!(
        row,
        (
            "ready".to_owned(),
            Some(Sha256::digest(&sent.bytes).to_vec()),
            Some("image/png".to_owned()),
            Some(sent.key.clone()),
            true
        )
    );
    assert_eq!(s.mock.object(&sent.key).unwrap().bytes, sent.bytes);
    // The reservation stays for the attach, for at least an hour.
    assert_eq!(s.reserved().await.1, 1);
    let left: i64 = sqlx::query_scalar(
        "SELECT extract(epoch FROM expires_at - now())::bigint \
         FROM workspace_upload_reservations WHERE blob_id = $1",
    )
    .bind(sent.id)
    .fetch_one(s.pool())
    .await
    .unwrap();
    assert!(left >= HOUR - 60, "{left}");
    assert_eq!(
        s.audits("blob.uploaded").await,
        [json!({ "storageKey": sent.key, "sizeBytes": sent.bytes.len() })]
    );
    assert_eq!(s.service.verifier_stats().ready_total(), 1);
    let download = s.service.download(&s.me, sent.id).await;
    assert!(download.is_ok());
    s.f.finish().await;
}

/// The S3 complete worked and nothing was written after it, as when the process dies there.
#[tokio::test]
async fn a_crash_after_the_s3_complete_is_recovered_by_head() {
    let s = Stage::new().await;
    let sent = s.completed(unknown_bytes(100)).await;
    s.store
        .complete_multipart(&sent.key, &sent.upload_id, &sent.parts)
        .await
        .unwrap();
    assert!(s.mock.unfinished().is_empty());

    assert_eq!(s.verify().await, Some(VerifyStep::Ready));
    s.f.finish().await;
}

#[tokio::test]
async fn an_unknown_answer_does_not_fail_a_healthy_upload() {
    let s = Stage::new().await;
    // The answer to the complete is lost, and the object is there.
    s.completed(unknown_bytes(100)).await;
    *s.store.complete.lock().unwrap() = Some(Trick::LoseAnswer(StoreError::Timeout));
    assert_eq!(s.verify().await, Some(VerifyStep::Ready));

    // S3 did not do it at all: the upload is still there, so it waits and no attempt is used.
    let waiting = s.completed(unknown_bytes(100)).await;
    *s.store.complete.lock().unwrap() = Some(Trick::Fail(StoreError::Upstream("500".to_owned())));
    assert_eq!(s.verify().await, Some(VerifyStep::Retry));
    let (state, status, attempts) = s.states(waiting.id).await;
    assert_eq!(
        (state.as_str(), status.as_str(), attempts),
        ("completing", "pending", 0)
    );
    s.make_due(waiting.id).await;
    assert_eq!(s.verify().await, Some(VerifyStep::Ready));

    // S3 takes longer than a usual request may: the complete has its own limit.
    let slow = Stage::build(None, |service| service).await;
    let mut config = slow.config.clone();
    config.timeout = Duration::from_secs(1);
    let sent = slow.completed(unknown_bytes(100)).await;
    let patient = BlobService::new(
        slow.pool().clone(),
        slow.f.perm.clone(),
        slow.store.clone(),
        config,
    )
    .with_quota_guard(slow.ledger.clone());
    let (entered, release) = TrickStore::hold(&slow.store.complete);
    let running = tokio::spawn(async move { patient.verify_next_upload(LIMITS).await.unwrap() });
    entered.notified().await;
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    release.notify_one();
    assert_eq!(running.await.unwrap(), Some(VerifyStep::Ready));
    assert_eq!(slow.states(sent.id).await.0, "ready");
    slow.f.finish().await;
    s.f.finish().await;
}

#[tokio::test]
async fn an_invalid_part_fails_at_once() {
    let s = Stage::new().await;
    let sent = s.completed(unknown_bytes(100)).await;
    s.run(
        "UPDATE blob_multipart_parts SET etag = '\"ffff\"' WHERE blob_id = $1",
        sent.id,
    )
    .await;

    let failed = Some(VerifyStep::Failed(FailReason::InvalidParts));
    assert_eq!(s.verify().await, failed);
    assert_failed(&s, &sent, FailReason::InvalidParts).await;
    s.f.finish().await;
}

#[tokio::test]
async fn an_upload_that_is_gone_from_s3_fails() {
    let s = Stage::new().await;
    let sent = s.completed(unknown_bytes(100)).await;
    s.store
        .abort_multipart(&sent.key, &sent.upload_id)
        .await
        .unwrap();

    // Two looks may be too early: a complete could still be running at S3.
    for _ in 0..2 {
        assert_eq!(s.verify().await, Some(VerifyStep::Retry));
        assert_eq!(s.states(sent.id).await.0, "completing");
        s.make_due(sent.id).await;
    }
    let failed = Some(VerifyStep::Failed(FailReason::UploadGone));
    assert_eq!(s.verify().await, failed);
    assert_failed(&s, &sent, FailReason::UploadGone).await;
    s.f.finish().await;
}

#[tokio::test]
async fn a_wrong_length_fails_and_frees_the_quota() {
    let s = Stage::new().await;
    let sent = s.completed(unknown_bytes(100)).await;
    // Another object sits at the key.
    s.store
        .abort_multipart(&sent.key, &sent.upload_id)
        .await
        .unwrap();
    s.store
        .put(&sent.key, bytes::Bytes::from_static(b"short"), "video/mp4")
        .await
        .unwrap();
    assert_eq!(s.reserved().await, (100, 1));

    let failed = Some(VerifyStep::Failed(FailReason::WrongLength));
    assert_eq!(s.verify().await, failed);
    assert_failed(&s, &sent, FailReason::WrongLength).await;
    s.f.finish().await;
}

#[tokio::test]
async fn an_unknown_file_type_becomes_ready_without_a_detected_type() {
    let scanner = Arc::new(Scanner::default());
    let s = Stage::scanning(scanner.clone()).await;
    let sent = s.completed(unknown_bytes(100)).await;

    assert_eq!(s.verify().await, Some(VerifyStep::Ready));
    let detected: Option<String> =
        sqlx::query_scalar("SELECT detected_type FROM blobs WHERE id = $1")
            .bind(sent.id)
            .fetch_one(s.pool())
            .await
            .unwrap();
    assert_eq!(detected, None);
    assert_eq!(*scanner.seen.lock().unwrap(), [None]);
    s.f.finish().await;
}

#[tokio::test]
async fn the_scan_hook_can_refuse_a_file() {
    let scanner = Arc::new(Scanner {
        refuse: true,
        ..Scanner::default()
    });
    // A scanner that breaks has not judged the file: the upload waits.
    scanner.broken.store(1, Ordering::SeqCst);
    let s = Stage::scanning(scanner).await;
    let sent = s.completed(unknown_bytes(100)).await;
    assert_eq!(s.verify().await, Some(VerifyStep::Retry));
    assert_eq!(s.states(sent.id).await.2, 1);
    s.make_due(sent.id).await;

    let failed = Some(VerifyStep::Failed(FailReason::ScanRefused));
    assert_eq!(s.verify().await, failed);
    assert_failed(&s, &sent, FailReason::ScanRefused).await;
    s.f.finish().await;
}

/// The first worker is held inside the read with its claim, and the second finds nothing to do.
#[tokio::test]
async fn two_workers_never_verify_one_upload() {
    let s = Stage::new().await;
    s.completed(unknown_bytes(100)).await;

    // While one claim is being written, another worker skips the row and does not queue on it.
    let mut claiming = s.pool().begin().await.unwrap();
    sqlx::query("SELECT 1 FROM blob_multipart_uploads FOR UPDATE")
        .execute(&mut *claiming)
        .await
        .unwrap();
    let skipped = tokio::time::timeout(Duration::from_secs(2), s.verify()).await;
    assert_eq!(skipped.expect("the claim did not wait for the lock"), None);
    claiming.rollback().await.unwrap();

    let (entered, release) = TrickStore::hold(&s.store.read);
    let first = worker(&s, LIMITS);
    entered.notified().await;
    assert_eq!(s.verify().await, None, "the lease keeps others away");
    release.notify_one();
    assert_eq!(first.await.unwrap(), Some(VerifyStep::Ready));
    assert_eq!(s.store.completes.load(Ordering::SeqCst), 1);
    assert_eq!(s.store.reads.load(Ordering::SeqCst), 1);
    s.f.finish().await;
}

/// A worker whose lease ran out, and was taken over, comes back with a result.
#[tokio::test]
async fn a_lost_lease_writes_nothing() {
    let scanner = Arc::new(Scanner::default());
    let s = Stage::scanning(scanner).await;
    let sent = s.completed(unknown_bytes(100)).await;

    let (entered, release) = TrickStore::hold(&s.store.read);
    let stale = worker(&s, LIMITS);
    entered.notified().await;
    s.lapse(sent.id).await;
    let (again, hold) = TrickStore::hold(&s.store.read);
    let owner = worker(&s, LIMITS);
    again.notified().await;

    release.notify_one();
    assert_eq!(stale.await.unwrap(), Some(VerifyStep::Lost));
    let (state, status, _) = s.states(sent.id).await;
    assert_eq!(
        (state.as_str(), status.as_str()),
        ("verifying", "verifying")
    );
    assert!(s.audits("blob.uploaded").await.is_empty());
    assert!(s.messages().await.is_empty());

    hold.notify_one();
    assert_eq!(owner.await.unwrap(), Some(VerifyStep::Ready));
    assert_eq!(s.audits("blob.uploaded").await.len(), 1);
    s.f.finish().await;
}

#[tokio::test]
async fn an_s3_outage_uses_no_attempt_and_leaves_an_hour_to_attach() {
    let s = Stage::new().await;
    let sent = s.completed(unknown_bytes(100)).await;
    let waits = async || -> i64 {
        sqlx::query_scalar(
            "SELECT round(extract(epoch FROM next_verify_at - updated_at))::bigint \
             FROM blob_multipart_uploads WHERE blob_id = $1",
        )
        .bind(sent.id)
        .fetch_one(s.pool())
        .await
        .unwrap()
    };
    // The complete and the HEAD both fail, six times over.
    let mut seen = Vec::new();
    for _ in 0..6 {
        s.mock.unavailable_for(2);
        assert_eq!(s.verify().await, Some(VerifyStep::Retry));
        seen.push(waits().await);
        assert_eq!(s.verify().await, None, "not due before the wait is over");
        s.make_due(sent.id).await;
    }
    assert_eq!(seen, [30, 120, 480, 1800, 1800, 1800]);
    assert_eq!(s.states(sent.id).await.2, 0);

    // A read that breaks while S3 answers costs one attempt; with S3 away it costs none.
    *s.store.read.lock().unwrap() = Some(Trick::Fail(StoreError::Upstream("reset".to_owned())));
    assert_eq!(s.verify().await, Some(VerifyStep::Retry));
    assert_eq!(s.states(sent.id).await.2, 1);
    s.make_due(sent.id).await;
    s.mock.unavailable_for(2);
    assert_eq!(s.verify().await, Some(VerifyStep::Retry));
    assert_eq!(s.states(sent.id).await.2, 1);
    s.make_due(sent.id).await;

    // The reservation is nearly over when the check succeeds.
    s.run(
        "UPDATE workspace_upload_reservations SET expires_at = now() + interval '1 minute' \
         WHERE blob_id = $1",
        sent.id,
    )
    .await;
    assert_eq!(s.verify().await, Some(VerifyStep::Ready));
    let left: i64 = sqlx::query_scalar(
        "SELECT extract(epoch FROM expires_at - now())::bigint \
         FROM workspace_upload_reservations WHERE blob_id = $1",
    )
    .bind(sent.id)
    .fetch_one(s.pool())
    .await
    .unwrap();
    assert!(left >= HOUR - 60, "{left} s left to attach");

    // A day after the complete, an S3 that is still away ends the upload.
    let lost = s.completed(unknown_bytes(100)).await;
    s.run(
        "UPDATE blob_multipart_uploads SET completed_at = now() - interval '25 hours' \
         WHERE blob_id = $1",
        lost.id,
    )
    .await;
    s.mock.unavailable_for(2);
    let failed = Some(VerifyStep::Failed(FailReason::StoreUnavailable));
    assert_eq!(s.verify().await, failed);
    assert_eq!(s.states(lost.id).await.0, "failed");
    s.f.finish().await;
}

#[tokio::test]
async fn five_broken_reads_fail_the_upload() {
    let s = Stage::new().await;
    let sent = s.completed(unknown_bytes(100)).await;
    for attempt in 1..=4 {
        *s.store.read.lock().unwrap() = Some(Trick::Fail(StoreError::Timeout));
        assert_eq!(s.verify().await, Some(VerifyStep::Retry));
        let (state, _, attempts) = s.states(sent.id).await;
        assert_eq!((state.as_str(), attempts), ("verifying", attempt));
        s.make_due(sent.id).await;
    }
    *s.store.read.lock().unwrap() = Some(Trick::Fail(StoreError::Timeout));
    let failed = Some(VerifyStep::Failed(FailReason::ReadFailed));
    assert_eq!(s.verify().await, failed);
    assert_failed(&s, &sent, FailReason::ReadFailed).await;
    s.f.finish().await;
}

#[tokio::test]
async fn only_the_uploader_hears_about_the_check() {
    let s = Stage::new().await;
    s.f.create_user(s.org, "member").await;
    s.f.create_user(s.org, "admin").await;
    let sent = s.completed(unknown_bytes(100)).await;

    assert_eq!(s.verify().await, Some(VerifyStep::Ready));
    assert_eq!(
        s.messages().await,
        [(
            "blob.verified".to_owned(),
            s.me.user_id,
            "targeted".to_owned(),
            json!({ "blobId": sent.id.to_string() })
        )]
    );
    s.f.finish().await;
}

#[tokio::test]
async fn nobody_hears_when_the_uploader_is_gone() {
    let s = Stage::new().await;
    let good = s.completed(unknown_bytes(100)).await;
    s.run(
        "UPDATE blob_multipart_uploads SET created_by = NULL WHERE blob_id = $1",
        good.id,
    )
    .await;
    assert_eq!(s.verify().await, Some(VerifyStep::Ready));

    let bad = s.completed(unknown_bytes(100)).await;
    s.run(
        "UPDATE blob_multipart_uploads SET created_by = NULL WHERE blob_id = $1",
        bad.id,
    )
    .await;
    s.store
        .abort_multipart(&bad.key, &bad.upload_id)
        .await
        .unwrap();
    let step = s.verify_gone(bad.id).await;
    assert!(matches!(step, Some(VerifyStep::Failed(_))), "{step:?}");
    assert!(s.messages().await.is_empty());
    s.f.finish().await;
}

/// A complete that was still running at S3 when the upload failed makes its object later.
#[tokio::test]
async fn a_late_object_after_failed_is_deleted() {
    let s = Stage::new().await;
    let sent = s.completed(unknown_bytes(100)).await;
    s.run(
        "UPDATE blob_multipart_parts SET etag = '\"ffff\"' WHERE blob_id = $1",
        sent.id,
    )
    .await;
    assert!(matches!(s.verify().await, Some(VerifyStep::Failed(_))));

    // Nothing is deleted before the hour is over.
    s.store
        .complete_multipart(&sent.key, &sent.upload_id, &sent.parts)
        .await
        .unwrap();
    let report = drain_orphan_keys(&s.deps(), BlobCleanupConfig::DEFAULT)
        .await
        .unwrap();
    assert!(s.mock.object(&sent.key).is_some(), "{report:?}");

    sqlx::query("UPDATE blob_orphan_keys SET next_attempt_at = now()")
        .execute(s.pool())
        .await
        .unwrap();
    drain_orphan_keys(&s.deps(), BlobCleanupConfig::DEFAULT)
        .await
        .unwrap();
    assert!(s.mock.object(&sent.key).is_none());
    assert!(s.queued().await.is_empty());
    s.f.finish().await;
}

/// A queued copy of a live key must never cost the object, at any step of the check.
#[tokio::test]
async fn the_drain_never_sees_the_key_unnamed() {
    let s = Stage::new().await;
    let sent = s.completed(unknown_bytes(100)).await;
    let queue_and_drain = async || {
        sqlx::query(
            "INSERT INTO blob_orphan_keys (storage_key, next_attempt_at) VALUES ($1, now()) \
             ON CONFLICT (storage_key) DO UPDATE SET next_attempt_at = now()",
        )
        .bind(&sent.key)
        .execute(s.pool())
        .await
        .unwrap();
        drain_orphan_keys(&s.deps(), BlobCleanupConfig::DEFAULT)
            .await
            .unwrap();
    };

    // While the object exists and the upload is `verifying`.
    let (entered, release) = TrickStore::hold(&s.store.read);
    let running = worker(&s, LIMITS);
    entered.notified().await;
    queue_and_drain().await;
    assert!(s.mock.object(&sent.key).is_some());

    // While the last transaction is open: the drain sees what was committed before it.
    let mut holder = s.pool().begin().await.unwrap();
    sqlx::query("SELECT 1 FROM workspace_org_storage FOR UPDATE")
        .execute(&mut *holder)
        .await
        .unwrap();
    release.notify_one();
    wait_for_lock_waiters(s.pool(), "transactionid", 1).await;
    queue_and_drain().await;
    assert!(s.mock.object(&sent.key).is_some());
    holder.rollback().await.unwrap();

    assert_eq!(running.await.unwrap(), Some(VerifyStep::Ready));
    queue_and_drain().await;
    assert!(s.mock.object(&sent.key).is_some());
    s.f.finish().await;
}

#[tokio::test]
async fn the_loop_verifies_on_wake_and_stops_on_shutdown() {
    let s = Stage::new().await;
    let (stop, shutdown) = watch::channel(false);
    let running = tokio::spawn(run_multipart_verifier(s.service.clone(), shutdown));
    let sent = s.completed(unknown_bytes(100)).await;
    // Well inside the 30 s timer: the complete woke a worker.
    let ready = async {
        while s.states(sent.id).await.0 != "ready" {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), ready)
        .await
        .expect("woken by the complete");

    // Shutdown cuts a read that would never end, and another worker goes on after the lease.
    let (entered, _release) = TrickStore::hold(&s.store.read);
    let cut = s.completed(unknown_bytes(100)).await;
    entered.notified().await;
    stop.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .expect("stopped")
        .unwrap();
    assert_eq!(s.states(cut.id).await.0, "verifying");
    assert_eq!(s.verify().await, None);
    s.lapse(cut.id).await;
    assert_eq!(s.verify().await, Some(VerifyStep::Ready));
    s.f.finish().await;
}

/// One run against a real S3, from start to ready.
#[tokio::test]
async fn seaweedfs_start_to_ready() {
    let Some(config) = super::multipart::seaweedfs() else {
        return;
    };
    let s = Stage::build(Some(config), |service| service).await;
    let sent = s.completed(unknown_bytes(TWO_PARTS)).await;

    assert_eq!(s.verify().await, Some(VerifyStep::Ready));
    let row: (Vec<u8>, String) =
        sqlx::query_as("SELECT sha256, storage_key FROM blobs WHERE id = $1")
            .bind(sent.id)
            .fetch_one(s.pool())
            .await
            .unwrap();
    assert_eq!(row.0, Sha256::digest(&sent.bytes).to_vec());

    // A second complete of the same upload is harmless here, whatever SeaweedFS answers.
    let repeat = s
        .store
        .complete_multipart(&sent.key, &sent.upload_id, &sent.parts)
        .await;
    assert_eq!(
        s.store.head(&sent.key).await,
        Ok(Some(sent.bytes.len() as u64)),
        "{repeat:?}"
    );
    s.store.delete(&row.1).await.unwrap();
    s.f.finish().await;
}

#[tokio::test]
async fn a_broken_read_a_day_later_still_only_uses_an_attempt() {
    let s = Stage::new().await;
    let sent = s.completed(unknown_bytes(100)).await;
    s.run(
        "UPDATE blob_multipart_uploads SET completed_at = now() - interval '25 hours' \
         WHERE blob_id = $1",
        sent.id,
    )
    .await;
    *s.store.read.lock().unwrap() = Some(Trick::Fail(StoreError::Upstream("reset".to_owned())));

    assert_eq!(s.verify().await, Some(VerifyStep::Retry));
    let (state, _, attempts) = s.states(sent.id).await;
    assert_eq!((state.as_str(), attempts), ("verifying", 1));
    s.make_due(sent.id).await;
    assert_eq!(s.verify().await, Some(VerifyStep::Ready));
    s.f.finish().await;
}

#[tokio::test]
async fn the_check_after_the_join_renews_the_claim() {
    let s = Stage::new().await;
    let sent = s.completed(unknown_bytes(100)).await;
    let (joining, join) = TrickStore::hold(&s.store.complete);
    let (reading, read) = TrickStore::hold(&s.store.read);
    let running = worker(&s, LIMITS);

    joining.notified().await;
    let claimed: String = sqlx::query_scalar(
        "SELECT verify_lease_until::text FROM blob_multipart_uploads WHERE blob_id = $1",
    )
    .bind(sent.id)
    .fetch_one(s.pool())
    .await
    .unwrap();
    join.notify_one();
    reading.notified().await;
    let later: bool = sqlx::query_scalar(
        "SELECT verify_lease_until > $2::timestamptz FROM blob_multipart_uploads \
         WHERE blob_id = $1",
    )
    .bind(sent.id)
    .bind(&claimed)
    .fetch_one(s.pool())
    .await
    .unwrap();
    assert!(later, "claimed until {claimed} and never renewed");
    read.notify_one();
    assert_eq!(running.await.unwrap(), Some(VerifyStep::Ready));
    s.f.finish().await;
}

/// Says it is throttled, or never answers, the first time it is asked, and passes after that.
struct BadOnce {
    throttled: bool,
    asked: AtomicBool,
}

impl BlobScanHook for BadOnce {
    fn scan<'a>(
        &'a self,
        _org_id: Uuid,
        _blob_id: Uuid,
        _storage_key: &'a str,
        _detected_type: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        let first = !self.asked.swap(true, Ordering::SeqCst);
        let throttled = self.throttled;
        Box::pin(async move {
            match (first, throttled) {
                (true, true) => Err(BlobError::RateLimited {
                    retry_after_seconds: 60,
                }),
                (true, false) => std::future::pending().await,
                (false, _) => Ok(()),
            }
        })
    }
}

#[tokio::test]
async fn a_slow_or_throttled_scan_waits_and_uses_an_attempt() {
    let limits = VerifierConfig {
        scan_timeout: Duration::from_millis(200),
        ..LIMITS
    };
    for throttled in [false, true] {
        let scanner = Arc::new(BadOnce {
            throttled,
            asked: AtomicBool::new(false),
        });
        let s = Stage::build(None, |service| service.with_scan_hook(scanner)).await;
        let sent = s.completed(unknown_bytes(100)).await;

        let step = tokio::time::timeout(
            Duration::from_secs(10),
            s.service.verify_next_upload(limits),
        )
        .await
        .expect("the scan is cut off");
        assert_eq!(
            step.unwrap(),
            Some(VerifyStep::Retry),
            "throttled: {throttled}"
        );
        let (state, _, attempts) = s.states(sent.id).await;
        assert_eq!((state.as_str(), attempts), ("verifying", 1));
        s.make_due(sent.id).await;
        assert_eq!(s.verify().await, Some(VerifyStep::Ready));
        s.f.finish().await;
    }
}

#[tokio::test]
async fn a_file_that_changes_between_the_join_and_the_read_fails() {
    for (replacement, reason) in [
        (None, FailReason::UploadGone),
        (Some(&b"short"[..]), FailReason::WrongLength),
    ] {
        let s = Stage::new().await;
        let sent = s.completed(unknown_bytes(100)).await;
        let (reading, read) = TrickStore::hold(&s.store.read);
        let running = worker(&s, LIMITS);
        reading.notified().await;
        match replacement {
            None => s.store.delete(&sent.key).await.unwrap(),
            Some(other) => s
                .store
                .put(&sent.key, bytes::Bytes::from_static(other), "video/mp4")
                .await
                .unwrap(),
        }
        read.notify_one();

        assert_eq!(running.await.unwrap(), Some(VerifyStep::Failed(reason)));
        assert_failed(&s, &sent, reason).await;
        s.f.finish().await;
    }
}
