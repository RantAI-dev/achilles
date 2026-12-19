//! Retrying a Workspace write once after a prune frees quota.

use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_blobs::BlobError;
use sqlx::PgPool;
use uuid::Uuid;

use super::prune::prune_expired_committed;
use crate::error::WorkspaceError;
use crate::hooks::AssetCreateRefusal;

/// Whether an error is the organization's storage limit, the one error a prune can cure.
pub trait IsStorageLimit {
    fn is_storage_limit(&self) -> bool;
}

impl IsStorageLimit for BlobError {
    fn is_storage_limit(&self) -> bool {
        matches!(self, BlobError::StorageLimitReached)
    }
}

impl IsStorageLimit for WorkspaceError {
    fn is_storage_limit(&self) -> bool {
        matches!(
            self,
            WorkspaceError::CreateRefused(AssetCreateRefusal::StorageLimitReached)
        )
    }
}

/// Runs `op`. When its error is the storage limit, prunes the org in a committed transaction and
/// runs `op` once more if that freed bytes; otherwise returns the first error. A prune that fails
/// is logged and counts as zero bytes freed. Each rejection emits the `workspace_quota_rejected`
/// tracing event with the org and `operation`.
pub async fn retry_after_prune<T, E, F, Fut>(
    pool: &PgPool,
    org_id: Uuid,
    operation: &'static str,
    mut op: F,
) -> Result<T, E>
where
    E: IsStorageLimit,
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    let first = match op().await {
        Ok(value) => return Ok(value),
        Err(err) if err.is_storage_limit() => {
            quota_rejected(org_id, operation);
            err
        }
        Err(err) => return Err(err),
    };

    let freed = match prune_expired_committed(pool, org_id).await {
        Ok(outcome) => outcome.released_bytes,
        Err(cause) => {
            tracing::warn!(%org_id, operation, error = %cause, "pruning expired uploads failed");
            0
        }
    };
    if freed <= 0 {
        return Err(first);
    }

    match op().await {
        Ok(value) => Ok(value),
        Err(err) => {
            if err.is_storage_limit() {
                quota_rejected(org_id, operation);
            }
            Err(err)
        }
    }
}

/// Whether a fresh transaction may clear an error: the retryable-error rule of
/// [`achilles_db::is_retryable_error`] for database errors, and the hook's own
/// `is_retryable` flag for storage hook errors.
pub trait IsRetryable {
    fn is_retryable(&self) -> bool;
}

impl IsRetryable for WorkspaceError {
    fn is_retryable(&self) -> bool {
        match self {
            WorkspaceError::Hook(cause) => cause.is_retryable,
            WorkspaceError::Database(cause) => achilles_db::is_retryable_error(cause),
            // Tuple and audit writes carry the shared classification computed where their
            // database error was known; a fresh transaction is their retry too.
            WorkspaceError::Perm(err) => err.is_retryable(),
            WorkspaceError::Audit(err) => err.is_retryable(),
            _ => false,
        }
    }
}

/// The first retry's backoff cap; each later retry doubles it, up to [`BACKOFF_MAX`].
const BACKOFF_BASE: Duration = Duration::from_millis(50);

/// The largest backoff cap, so a later retry never waits longer than this before jitter.
const BACKOFF_MAX: Duration = Duration::from_millis(500);

/// The total time after the first failure — later attempts and their backoffs included —
/// after which no further retry starts: the error that crosses the limit is returned instead
/// of sleeping past it. The limit runs from the first failure, not the first attempt, so a
/// first attempt that waited out the 5 s `lock_timeout` and failed with `55P03` still earns
/// its retry instead of spending the whole budget inside the attempt that failed.
const RETRY_TOTAL_LIMIT: Duration = Duration::from_secs(5);

/// One source of jitter entropy: a counter mixed with the wall clock and the process id, so
/// concurrent callers do not sleep in lockstep through a failover or a lock storm. The value
/// only spreads the retries; it needs no cryptographic quality.
fn random_u64() -> u64 {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let tick = COUNTER.fetch_add(0x9E37_79B9_7F4A_7C15, AtomicOrdering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos() as u64);
    let mut x = tick ^ nanos ^ (u64::from(std::process::id()) << 32);
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    x.wrapping_mul(0x2545_F491_4F6C_DD1D)
}

/// The wait before retry `attempt` (1-based), or `None` when it would cross the total limit.
/// The wait is the exponential cap halved plus a jittered share of the other half, so it lies
/// in `[cap / 2, cap]` and two callers that fail together do not retry in the same instant.
fn backoff_delay(attempt: u32, elapsed: Duration, random: u64) -> Option<Duration> {
    let shift = attempt.saturating_sub(1).min(16);
    let cap = BACKOFF_BASE.checked_mul(1_u32.checked_shl(shift)?)?;
    let cap = cap.min(BACKOFF_MAX);
    let cap_ms = u64::try_from(cap.as_millis()).ok()?;
    let half_ms = cap_ms / 2;
    let jitter_ms = (random % 1_000).saturating_mul(half_ms) / 1_000;
    let delay = Duration::from_millis(half_ms.saturating_add(jitter_ms));
    if elapsed >= RETRY_TOTAL_LIMIT || elapsed.checked_add(delay)? > RETRY_TOTAL_LIMIT {
        return None;
    }
    Some(delay)
}

/// Runs `op`, retrying a retryable error at most three times, each time on the fresh
/// transaction `op` opens for itself. Between attempts the caller sleeps a jittered
/// exponential backoff (see [`backoff_delay`]), and no retry starts past
/// [`RETRY_TOTAL_LIMIT`], measured from the end of the first failed attempt: a lock timeout
/// during that attempt (`55P03`, after the 5 s `lock_timeout`) cannot consume the budget
/// before the first retry. The purge callers run one asset per transaction, so a deadlock, a
/// serialization failure or a lock timeout (`40P01`, `40001`, `55P03`) clears here.
pub async fn retry_retryable<T, E, F, Fut>(op: F) -> Result<T, E>
where
    E: IsRetryable,
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    retry_retryable_inner(op, None).await
}

/// [`retry_retryable`] with a caller's deadline: no retry starts at or past `deadline`, nor
/// after a backoff that would cross it, so the caller answers by the deadline plus the one
/// attempt already in flight. The backoff's own total limit still applies.
pub async fn retry_retryable_within<T, E, F, Fut>(
    op: F,
    deadline: tokio::time::Instant,
) -> Result<T, E>
where
    E: IsRetryable,
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    retry_retryable_inner(op, Some(deadline)).await
}

async fn retry_retryable_inner<T, E, F, Fut>(
    mut op: F,
    deadline: Option<tokio::time::Instant>,
) -> Result<T, E>
where
    E: IsRetryable,
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    let mut first_failure: Option<tokio::time::Instant> = None;
    let mut retries = 0_u32;
    loop {
        match op().await {
            Ok(value) => return Ok(value),
            Err(err) if retries < 3 && err.is_retryable() => {
                if deadline.is_some_and(|d| tokio::time::Instant::now() >= d) {
                    return Err(err);
                }
                let origin = *first_failure.get_or_insert_with(tokio::time::Instant::now);
                retries += 1;
                let Some(delay) = backoff_delay(retries, origin.elapsed(), random_u64()) else {
                    return Err(err);
                };
                tokio::time::sleep(delay).await;
                if deadline.is_some_and(|d| tokio::time::Instant::now() >= d) {
                    return Err(err);
                }
            }
            Err(err) => return Err(err),
        }
    }
}

/// Runs `op` once, then once more when its error is retryable ([`IsRetryable`]) and
/// `deadline` has not passed: one fresh transaction, no backoff, and no retry starts
/// after the caller's deadline. [`retry_retryable`] is the multi-retry form for callers
/// whose budget runs from the first failure; a caller with an absolute deadline (one
/// request serving many transactions) needs this form so the deadline, not the failure,
/// bounds the retries.
pub async fn retry_once_before<T, E, F, Fut>(
    deadline: tokio::time::Instant,
    mut op: F,
) -> Result<T, E>
where
    E: IsRetryable,
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    match op().await {
        Ok(value) => Ok(value),
        Err(err) if err.is_retryable() && tokio::time::Instant::now() < deadline => op().await,
        Err(err) => Err(err),
    }
}

/// The quota rejection event: a stable `metric` field for the log pipeline, the org and the write.
fn quota_rejected(org_id: Uuid, operation: &str) {
    tracing::warn!(
        metric = "workspace_quota_rejected",
        %org_id,
        operation,
        "workspace storage quota rejected a write"
    );
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod tests {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use tokio::time::Instant;

    use super::{
        IsRetryable, RETRY_TOTAL_LIMIT, backoff_delay, retry_retryable, retry_retryable_within,
    };

    /// An error whose retryability the test chooses.
    #[derive(Debug)]
    struct Flaky(bool);

    impl IsRetryable for Flaky {
        fn is_retryable(&self) -> bool {
            self.0
        }
    }

    /// Three retries, each behind a backoff of at least half its exponential cap
    /// (50, 100 and 200 ms), measured on the paused clock: the retries must not
    /// land in the same instant.
    #[tokio::test(start_paused = true)]
    async fn retries_are_spaced_by_a_backoff() {
        let calls: Arc<Mutex<Vec<Instant>>> = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&calls);
        let result: Result<(), Flaky> = retry_retryable(|| {
            let seen = Arc::clone(&seen);
            async move {
                seen.lock().unwrap().push(Instant::now());
                Err(Flaky(true))
            }
        })
        .await;
        assert!(result.is_err(), "an always-retryable error is returned");
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 4, "one attempt and three retries");
        let floors = [
            Duration::from_millis(25),
            Duration::from_millis(50),
            Duration::from_millis(100),
        ];
        let caps = [
            Duration::from_millis(50),
            Duration::from_millis(100),
            Duration::from_millis(200),
        ];
        for (gap, (floor, cap)) in calls.windows(2).zip(floors.iter().zip(caps.iter())) {
            let spaced = gap[1] - gap[0];
            assert!(
                spaced >= *floor,
                "retry landed {spaced:?} after the previous attempt, below the {floor:?} floor"
            );
            assert!(
                spaced <= *cap,
                "retry landed {spaced:?} after the previous attempt, above its {cap:?} cap"
            );
        }
    }

    /// The delay for an attempt is half its cap plus a jittered share of the other half:
    /// random 0 gives the floor, a maximal draw stays at the cap, and the caps double.
    #[test]
    fn backoff_delay_doubles_from_a_floored_jitter() {
        let zero = Duration::ZERO;
        assert_eq!(
            backoff_delay(1, zero, 0),
            Some(Duration::from_millis(25)),
            "attempt 1 floor"
        );
        assert_eq!(
            backoff_delay(1, zero, 999),
            Some(Duration::from_millis(49)),
            "attempt 1 under its 50 ms cap"
        );
        assert_eq!(
            backoff_delay(2, zero, 0),
            Some(Duration::from_millis(50)),
            "attempt 2 floor doubles"
        );
        assert_eq!(
            backoff_delay(3, zero, 0),
            Some(Duration::from_millis(100)),
            "attempt 3 floor doubles again"
        );
        assert_eq!(
            backoff_delay(9, zero, 0),
            Some(Duration::from_millis(250)),
            "the cap stops at 500 ms"
        );
    }

    /// No retry starts at or past the total limit, and a delay that would cross it is refused.
    #[test]
    fn backoff_delay_stops_at_the_total_limit() {
        assert_eq!(backoff_delay(1, RETRY_TOTAL_LIMIT, 0), None);
        assert_eq!(
            backoff_delay(1, RETRY_TOTAL_LIMIT - Duration::from_millis(24), u64::MAX,),
            None,
            "a 49 ms delay starting 24 ms before the limit crosses it"
        );
        assert_eq!(
            backoff_delay(1, RETRY_TOTAL_LIMIT - Duration::from_millis(30), 0),
            Some(Duration::from_millis(25)),
            "a delay that fits inside the limit still runs"
        );
    }

    /// A non-retryable error returns at once: one call, no waiting.
    #[tokio::test(start_paused = true)]
    async fn a_non_retryable_error_is_not_retried() {
        let calls = Arc::new(Mutex::new(0_usize));
        let seen = Arc::clone(&calls);
        let result: Result<(), Flaky> = retry_retryable(|| {
            let seen = Arc::clone(&seen);
            async move {
                *seen.lock().unwrap() += 1;
                Err(Flaky(false))
            }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(*calls.lock().unwrap(), 1);
    }

    /// A first attempt that itself takes as long as the total limit — a lock timeout waits out
    /// the 5 s `lock_timeout`, then fails retryable (55P03) — is still retried: the limit runs
    /// from the first failure, so the attempt's own wait cannot spend the retry budget.
    #[tokio::test(start_paused = true)]
    async fn a_slow_first_failure_is_still_retried() {
        let calls = Arc::new(Mutex::new(0_usize));
        let seen = Arc::clone(&calls);
        let result: Result<u32, Flaky> = retry_retryable(|| {
            let seen = Arc::clone(&seen);
            async move {
                let attempt = {
                    let mut count = seen.lock().unwrap();
                    *count += 1;
                    *count
                };
                if attempt == 1 {
                    tokio::time::sleep(RETRY_TOTAL_LIMIT).await;
                    Err(Flaky(true))
                } else {
                    Ok(7)
                }
            }
        })
        .await;
        assert_eq!(
            result.unwrap(),
            7,
            "the retry after a first attempt that took the whole limit runs"
        );
        assert_eq!(*calls.lock().unwrap(), 2);
    }

    /// The limit still stops retries once it runs out from the first failure: attempts of 3 s
    /// each fail at 3 s (origin), about 6 s and past the limit, so the third retry never
    /// starts even though three retries were allowed.
    #[tokio::test(start_paused = true)]
    async fn retries_stop_once_the_limit_runs_from_the_first_failure() {
        let calls = Arc::new(Mutex::new(0_usize));
        let seen = Arc::clone(&calls);
        let result: Result<(), Flaky> = retry_retryable(|| {
            let seen = Arc::clone(&seen);
            async move {
                *seen.lock().unwrap() += 1;
                tokio::time::sleep(Duration::from_secs(3)).await;
                Err(Flaky(true))
            }
        })
        .await;
        assert!(result.is_err(), "an always-retryable error is returned");
        assert_eq!(
            *calls.lock().unwrap(),
            3,
            "one attempt and two retries fit inside the limit from the first failure"
        );
    }

    /// A deadline already spent when the first attempt fails starts no retry: the caller has
    /// promised to answer by then, and only the attempt in flight may overrun.
    #[tokio::test(start_paused = true)]
    async fn within_a_spent_deadline_no_retry_starts() {
        let calls = Arc::new(Mutex::new(0_usize));
        let seen = Arc::clone(&calls);
        let result: Result<(), Flaky> = retry_retryable_within(
            || {
                let seen = Arc::clone(&seen);
                async move {
                    *seen.lock().unwrap() += 1;
                    Err(Flaky(true))
                }
            },
            Instant::now(),
        )
        .await;
        assert!(result.is_err(), "the retryable error is returned");
        assert_eq!(
            *calls.lock().unwrap(),
            1,
            "no retry starts at the spent deadline"
        );
    }

    /// A deadline the backoff would cross also starts no retry, even though the retry's own
    /// limit (five seconds from the first failure) still has room.
    #[tokio::test(start_paused = true)]
    async fn within_a_deadline_crossed_by_the_backoff_no_retry_starts() {
        let calls = Arc::new(Mutex::new(0_usize));
        let seen = Arc::clone(&calls);
        let deadline = Instant::now() + Duration::from_millis(10);
        let result: Result<(), Flaky> = retry_retryable_within(
            || {
                let seen = Arc::clone(&seen);
                async move {
                    *seen.lock().unwrap() += 1;
                    Err(Flaky(true))
                }
            },
            deadline,
        )
        .await;
        assert!(result.is_err());
        assert_eq!(
            *calls.lock().unwrap(),
            1,
            "the 25 ms minimum backoff crosses a deadline 10 ms out, so no retry starts"
        );
    }

    /// A deadline still ahead lets the retry run and succeed, as without one.
    #[tokio::test(start_paused = true)]
    async fn within_a_future_deadline_retries_run() {
        let calls = Arc::new(Mutex::new(0_usize));
        let seen = Arc::clone(&calls);
        let deadline = Instant::now() + Duration::from_secs(30);
        let result: Result<u32, Flaky> = retry_retryable_within(
            || {
                let seen = Arc::clone(&seen);
                async move {
                    let attempt = {
                        let mut count = seen.lock().unwrap();
                        *count += 1;
                        *count
                    };
                    if attempt == 1 {
                        Err(Flaky(true))
                    } else {
                        Ok(7)
                    }
                }
            },
            deadline,
        )
        .await;
        assert_eq!(result.unwrap(), 7);
        assert_eq!(*calls.lock().unwrap(), 2);
    }

    /// An error that clears on the second retry succeeds after two backoffs.
    #[tokio::test(start_paused = true)]
    async fn a_retry_that_succeeds_returns_its_value() {
        let calls = Arc::new(Mutex::new(0_usize));
        let seen = Arc::clone(&calls);
        let result: Result<u32, Flaky> = retry_retryable(|| {
            let seen = Arc::clone(&seen);
            async move {
                let mut count = seen.lock().unwrap();
                *count += 1;
                if *count < 3 { Err(Flaky(true)) } else { Ok(7) }
            }
        })
        .await;
        assert_eq!(result.unwrap(), 7);
        assert_eq!(*calls.lock().unwrap(), 3);
    }
}
