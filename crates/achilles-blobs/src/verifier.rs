//! The background worker that finishes completed uploads: two at a time, woken by a complete and
//! by a timer. The work on one upload is in `service/multipart_verify.rs`.
//!
//! This repo has no metrics crate, so the figures stay in-process counters and tracing fields,
//! as in `achilles-office`.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::service::BlobService;

/// The limits of one verifier pass. S3 may take minutes to join a large file, and a 4 GiB read
/// needs about 6 MB/s to fit `read_timeout`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VerifierConfig {
    pub complete_timeout: Duration,
    pub read_timeout: Duration,
    pub scan_timeout: Duration,
    /// How long a claim keeps other workers away. Longer than the longest step it covers.
    pub lease: Duration,
    /// How often a worker looks for due uploads when nothing wakes it.
    pub poll_interval: Duration,
}

impl VerifierConfig {
    pub const DEFAULT: Self = Self {
        complete_timeout: Duration::from_secs(5 * 60),
        read_timeout: Duration::from_secs(12 * 60),
        scan_timeout: Duration::from_secs(2 * 60),
        lease: Duration::from_secs(20 * 60),
        poll_interval: Duration::from_secs(30),
    };
}

const _: () = assert!(
    VerifierConfig::DEFAULT.lease.as_secs()
        >= VerifierConfig::DEFAULT.read_timeout.as_secs()
            + VerifierConfig::DEFAULT.scan_timeout.as_secs()
            + 5 * 60,
    "a claim must outlast the read, the scan and the final write"
);

impl Default for VerifierConfig {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// Why an upload failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailReason {
    /// S3 refused the parts.
    InvalidParts,
    WrongLength,
    /// Neither the object nor the unfinished upload is there.
    UploadGone,
    ScanRefused,
    /// S3 stayed unreachable for a day.
    StoreUnavailable,
    /// The read of the file broke or timed out too often.
    ReadFailed,
}

impl FailReason {
    const COUNT: usize = 6;

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidParts => "invalid_parts",
            Self::WrongLength => "wrong_length",
            Self::UploadGone => "upload_gone",
            Self::ScanRefused => "scan_refused",
            Self::StoreUnavailable => "store_unavailable",
            Self::ReadFailed => "read_failed",
        }
    }
}

/// What one claim did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VerifyStep {
    Ready,
    Failed(FailReason),
    /// Left for a later try.
    Retry,
    /// Another worker or an organization delete got there first; nothing was written.
    Lost,
}

/// Figures of this server's verifier since it started. The queue figures are those of the last
/// look, over all servers.
#[derive(Debug, Default)]
pub struct VerifierStats {
    ready: AtomicU64,
    failed: [AtomicU64; FailReason::COUNT],
    /// From complete to the end state, summed over finished uploads.
    duration_millis: AtomicU64,
    queue_length: AtomicU64,
    oldest_waiting_seconds: AtomicU64,
}

impl VerifierStats {
    #[must_use]
    pub fn ready_total(&self) -> u64 {
        self.ready.load(Ordering::Relaxed)
    }

    #[must_use]
    pub fn failed_total(&self, reason: FailReason) -> u64 {
        self.failed
            .get(reason as usize)
            .map_or(0, |count| count.load(Ordering::Relaxed))
    }

    #[must_use]
    pub fn duration_millis_total(&self) -> u64 {
        self.duration_millis.load(Ordering::Relaxed)
    }

    #[must_use]
    pub fn queue_length(&self) -> u64 {
        self.queue_length.load(Ordering::Relaxed)
    }

    #[must_use]
    pub fn oldest_waiting_seconds(&self) -> u64 {
        self.oldest_waiting_seconds.load(Ordering::Relaxed)
    }

    pub(crate) fn set_queue(&self, length: i64, oldest_seconds: i64) {
        let length = u64::try_from(length).unwrap_or(0);
        let oldest = u64::try_from(oldest_seconds).unwrap_or(0);
        self.queue_length.store(length, Ordering::Relaxed);
        self.oldest_waiting_seconds.store(oldest, Ordering::Relaxed);
    }

    /// Counts a finished upload and writes its one log line, which never names the file.
    pub(crate) fn record(
        &self,
        org_id: Uuid,
        blob_id: Uuid,
        size_bytes: u64,
        step: VerifyStep,
        duration_ms: i64,
    ) {
        let (outcome, reason) = match step {
            VerifyStep::Ready => {
                self.ready.fetch_add(1, Ordering::Relaxed);
                ("ready", "")
            }
            VerifyStep::Failed(reason) => {
                if let Some(count) = self.failed.get(reason as usize) {
                    count.fetch_add(1, Ordering::Relaxed);
                }
                ("failed", reason.as_str())
            }
            VerifyStep::Retry | VerifyStep::Lost => return,
        };
        let millis = u64::try_from(duration_ms).unwrap_or(0);
        self.duration_millis.fetch_add(millis, Ordering::Relaxed);
        tracing::info!(
            %org_id,
            %blob_id,
            size_bytes,
            outcome,
            reason,
            duration_ms,
            queue_length = self.queue_length(),
            oldest_waiting_seconds = self.oldest_waiting_seconds(),
            "multipart upload finished"
        );
    }
}

/// What the service and its worker share.
#[derive(Debug, Default)]
pub(crate) struct VerifierState {
    pub(crate) wake: Notify,
    pub(crate) stats: VerifierStats,
}

/// Verifies completed uploads until `shutdown` turns `true` or closes. Shutdown cuts a running
/// step; its lease runs out and another server goes on.
pub async fn run_multipart_verifier(service: Arc<BlobService>, shutdown: watch::Receiver<bool>) {
    let config = VerifierConfig::DEFAULT;
    tokio::join!(
        work(&service, config, shutdown.clone()),
        work(&service, config, shutdown),
    );
}

/// One of the two workers of a server.
async fn work(service: &BlobService, config: VerifierConfig, mut shutdown: watch::Receiver<bool>) {
    loop {
        if *shutdown.borrow() {
            return;
        }
        let step = achilles_db::outbox::CatchUnwind::wrap(async {
            service.measure_verifier_queue().await?;
            service.verify_next_upload(config).await
        });
        let step = tokio::select! {
            biased;
            () = stopped(&mut shutdown) => return,
            step = step => step,
        };
        match step {
            Ok(Ok(Some(_))) => continue,
            Ok(Ok(None)) => {}
            Ok(Err(err)) => tracing::warn!(error = %err, "verifying an upload failed"),
            Err(_panicked) => tracing::error!("verifying an upload panicked"),
        }
        tokio::select! {
            biased;
            () = stopped(&mut shutdown) => return,
            () = service.verifier_wake() => {}
            () = tokio::time::sleep(config.poll_interval) => {}
        }
    }
}

async fn stopped(shutdown: &mut watch::Receiver<bool>) {
    while !*shutdown.borrow() {
        if shutdown.changed().await.is_err() {
            return;
        }
    }
}
