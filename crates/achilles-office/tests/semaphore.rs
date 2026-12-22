#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The bounded semaphore under a paused clock: the cap holds, a queued caller wins a freed
//! permit inside the wait, and a caller still queued at ten seconds is overloaded.

use std::sync::Arc;
use std::time::Duration;

use achilles_office::OfficeError;
use achilles_office::semaphore::{OfficeSemaphore, QUEUE_WAIT_TIMEOUT};

#[test]
fn the_production_queue_wait_is_ten_seconds() {
    assert_eq!(QUEUE_WAIT_TIMEOUT, Duration::from_secs(10));
    assert_eq!(OfficeSemaphore::new(2).max_concurrent_jobs(), 2);
    // Zero is clamped to one slot rather than a permanently closed semaphore.
    assert_eq!(OfficeSemaphore::new(0).max_concurrent_jobs(), 1);
}

#[tokio::test(start_paused = true)]
async fn concurrency_cap_is_enforced() {
    let semaphore = OfficeSemaphore::with_wait_timeout(2, Duration::from_millis(50));
    let _first = semaphore.acquire().await.unwrap();
    let _second = semaphore.acquire().await.unwrap();
    assert_eq!(semaphore.active_permits(), 2);
    assert_eq!(semaphore.acquired_total(), 2);

    let third = semaphore.acquire().await;
    assert_eq!(
        third.unwrap_err(),
        OfficeError::Overloaded {
            retry_after_secs: 10
        }
    );
    assert_eq!(semaphore.timeout_total(), 1);

    drop(_first);
    assert_eq!(semaphore.active_permits(), 1);
    assert!(semaphore.acquire().await.is_ok());
    assert_eq!(semaphore.acquired_total(), 3);
}

#[tokio::test(start_paused = true)]
async fn queued_caller_succeeds_when_a_permit_frees_before_the_timeout() {
    let semaphore = Arc::new(OfficeSemaphore::new(1));
    let held = semaphore.acquire().await.unwrap();
    let queued_semaphore = Arc::clone(&semaphore);
    let queued = tokio::spawn(async move { queued_semaphore.acquire().await });

    tokio::time::advance(Duration::from_secs(5)).await;
    drop(held);

    let permit = queued.await.unwrap().unwrap();
    assert_eq!(semaphore.active_permits(), 1);
    assert_eq!(semaphore.timeout_total(), 0);
    drop(permit);
    assert_eq!(semaphore.active_permits(), 0);
}

#[tokio::test(start_paused = true)]
async fn queued_caller_times_out_at_ten_seconds_with_retry_after_ten() {
    let semaphore = Arc::new(OfficeSemaphore::new(1));
    let _held = semaphore.acquire().await.unwrap();
    let queued_semaphore = Arc::clone(&semaphore);
    let queued = tokio::spawn(async move { queued_semaphore.acquire().await });

    tokio::time::advance(Duration::from_secs(12)).await;

    let err = queued.await.unwrap().unwrap_err();
    assert_eq!(
        err,
        OfficeError::Overloaded {
            retry_after_secs: 10
        }
    );
    assert_eq!(err.status(), 503);
    assert_eq!(err.code(), "unavailable");
    assert_eq!(err.retry_after_secs(), Some(10));
    assert_eq!(semaphore.timeout_total(), 1);
    assert_eq!(semaphore.active_permits(), 1);
}
