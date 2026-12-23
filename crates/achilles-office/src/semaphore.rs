//! The bounded concurrency semaphore every Office job runs behind.
//!
//! At most `ACHILLES_OFFICE_MAX_CONCURRENT_JOBS` parses run at once (default 2, for the 8 GB
//! VM). A caller that cannot get a permit within [`QUEUE_WAIT_TIMEOUT`] is refused with
//! [`OfficeError::Overloaded`], which maps to `503 unavailable` with `Retry-After: 10`.
//!
//! Each wait records tracing fields and the in-process counters below (acquired total, timeout
//! total, active permits, total wait millis). This repo has no metrics crate, so the counters
//! stay in-process like the tracing conventions in `achilles-workspace` and `achilles-blobs`.

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::time::Duration;

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::error::OfficeError;

/// How long a job may queue for a free slot before it is refused as overloaded.
pub const QUEUE_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

/// Bounds concurrent Office jobs behind one [`Semaphore`].
pub struct OfficeSemaphore {
    inner: Arc<Semaphore>,
    wait_timeout: Duration,
    max_concurrent_jobs: usize,
    acquired_total: AtomicU64,
    timeout_total: AtomicU64,
    wait_millis_total: AtomicU64,
    active_permits: Arc<AtomicI64>,
}

impl OfficeSemaphore {
    /// A semaphore allowing `max_concurrent_jobs` jobs, with the production queue-wait timeout.
    /// A zero count is clamped to one: the config range already refuses zero at boot.
    #[must_use]
    pub fn new(max_concurrent_jobs: usize) -> Self {
        Self::with_wait_timeout(max_concurrent_jobs, QUEUE_WAIT_TIMEOUT)
    }

    /// A semaphore with an explicit queue-wait timeout, for fast tests.
    #[must_use]
    pub fn with_wait_timeout(max_concurrent_jobs: usize, wait_timeout: Duration) -> Self {
        let permits = max_concurrent_jobs.max(1);
        Self {
            inner: Arc::new(Semaphore::new(permits)),
            wait_timeout,
            max_concurrent_jobs: permits,
            acquired_total: AtomicU64::new(0),
            timeout_total: AtomicU64::new(0),
            wait_millis_total: AtomicU64::new(0),
            active_permits: Arc::new(AtomicI64::new(0)),
        }
    }

    /// How many jobs may run at once.
    #[must_use]
    pub const fn max_concurrent_jobs(&self) -> usize {
        self.max_concurrent_jobs
    }

    /// Permits handed out since startup.
    #[must_use]
    pub fn acquired_total(&self) -> u64 {
        self.acquired_total.load(Ordering::Relaxed)
    }

    /// Queue waits that timed out since startup.
    #[must_use]
    pub fn timeout_total(&self) -> u64 {
        self.timeout_total.load(Ordering::Relaxed)
    }

    /// Total queue-wait time in milliseconds since startup.
    #[must_use]
    pub fn wait_millis_total(&self) -> u64 {
        self.wait_millis_total.load(Ordering::Relaxed)
    }

    /// Permits held right now.
    #[must_use]
    pub fn active_permits(&self) -> u64 {
        u64::try_from(self.active_permits.load(Ordering::Relaxed)).unwrap_or(0)
    }

    /// A slot if one is free now.
    #[must_use]
    pub fn try_acquire(&self) -> Option<OfficePermit> {
        let permit = Arc::clone(&self.inner).try_acquire_owned().ok()?;
        self.acquired_total.fetch_add(1, Ordering::Relaxed);
        self.active_permits.fetch_add(1, Ordering::Relaxed);
        Some(OfficePermit {
            _permit: permit,
            active_permits: Arc::clone(&self.active_permits),
        })
    }

    /// Waits up to the queue-wait timeout for a free slot.
    ///
    /// On timeout (or a closed semaphore) the wait is counted and logged, and the caller gets
    /// [`OfficeError::Overloaded`] with `retry_after_secs: 10`, however short a test override
    /// made the wait: the production timeout is ten seconds and the client contract is fixed.
    pub async fn acquire(&self) -> Result<OfficePermit, OfficeError> {
        let started = tokio::time::Instant::now();
        let outcome =
            tokio::time::timeout(self.wait_timeout, self.inner.clone().acquire_owned()).await;
        let waited = started.elapsed();
        match outcome {
            Ok(Ok(permit)) => {
                self.acquired_total.fetch_add(1, Ordering::Relaxed);
                self.wait_millis_total
                    .fetch_add(waited.as_millis() as u64, Ordering::Relaxed);
                self.active_permits.fetch_add(1, Ordering::Relaxed);
                Ok(OfficePermit {
                    _permit: permit,
                    active_permits: Arc::clone(&self.active_permits),
                })
            }
            Ok(Err(_)) | Err(_) => {
                self.timeout_total.fetch_add(1, Ordering::Relaxed);
                self.wait_millis_total
                    .fetch_add(waited.as_millis() as u64, Ordering::Relaxed);
                tracing::warn!(
                    max_concurrent_jobs = self.max_concurrent_jobs,
                    wait_millis = waited.as_millis() as u64,
                    timeouts_total = self.timeout_total.load(Ordering::Relaxed),
                    "office job semaphore wait timed out"
                );
                Err(OfficeError::Overloaded {
                    retry_after_secs: QUEUE_WAIT_TIMEOUT.as_secs(),
                })
            }
        }
    }
}

/// One held job slot. Dropping it frees the slot and lowers the active count.
#[derive(Debug)]
pub struct OfficePermit {
    _permit: OwnedSemaphorePermit,
    active_permits: Arc<AtomicI64>,
}

impl Drop for OfficePermit {
    fn drop(&mut self) {
        self.active_permits.fetch_sub(1, Ordering::Relaxed);
    }
}
