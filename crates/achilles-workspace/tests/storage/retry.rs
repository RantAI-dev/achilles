//! Behaviour 8 of the W4-2c plan: `retry_after_prune` retries exactly once, and only when the prune
//! freed bytes; any other error returns at once; each rejection emits `workspace_quota_rejected`.

use std::io::{self, Write};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use achilles_blobs::BlobError;
use achilles_workspace::WorkspaceError;
use achilles_workspace::hooks::AssetCreateRefusal;
use achilles_workspace::storage::{IsStorageLimit, retry_after_prune};

use crate::support::{self, TestDb};

const OPERATION: &str = "workspace.asset.create";

fn storage_limit() -> WorkspaceError {
    WorkspaceError::CreateRefused(AssetCreateRefusal::StorageLimitReached)
}

#[test]
fn only_the_storage_limit_errors_are_storage_limits() {
    assert!(BlobError::StorageLimitReached.is_storage_limit());
    assert!(!BlobError::Conflict.is_storage_limit());
    assert!(storage_limit().is_storage_limit());
    assert!(!WorkspaceError::Conflict("a duplicate").is_storage_limit());
    assert!(!WorkspaceError::NotFound.is_storage_limit());
}

#[tokio::test]
async fn retry_runs_the_operation_once_more_when_the_prune_freed_bytes() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let expired = support::ready_blob(pool, org, 100).await;
    support::reservation(pool, org, expired, 100, -60.0).await;
    let calls = Arc::new(AtomicUsize::new(0));

    let result: Result<u32, WorkspaceError> = retry_after_prune(pool, org, OPERATION, {
        let calls = calls.clone();
        move || {
            let calls = calls.clone();
            async move {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err(storage_limit())
                } else {
                    Ok(7)
                }
            }
        }
    })
    .await;

    assert_eq!(result.unwrap(), 7, "the second run's result is returned");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    db.finish().await;
}

#[tokio::test]
async fn retry_runs_the_operation_at_most_twice_and_returns_the_second_error() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let expired = support::ready_blob(pool, org, 100).await;
    support::reservation(pool, org, expired, 100, -60.0).await;
    let calls = Arc::new(AtomicUsize::new(0));

    let result: Result<u32, WorkspaceError> = retry_after_prune(pool, org, OPERATION, {
        let calls = calls.clone();
        move || {
            let calls = calls.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(storage_limit())
            }
        }
    })
    .await;

    assert!(
        matches!(result, Err(WorkspaceError::CreateRefused(_))),
        "got {result:?}"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 2, "one retry, no more");
    db.finish().await;
}

#[tokio::test]
async fn retry_returns_the_first_error_when_the_prune_freed_no_bytes() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let calls = Arc::new(AtomicUsize::new(0));

    let result: Result<u32, WorkspaceError> = retry_after_prune(pool, org, OPERATION, {
        let calls = calls.clone();
        move || {
            let calls = calls.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(storage_limit())
            }
        }
    })
    .await;

    assert!(
        matches!(result, Err(WorkspaceError::CreateRefused(_))),
        "got {result:?}"
    );
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "no retry when nothing was freed"
    );
    db.finish().await;
}

#[tokio::test]
async fn retry_returns_other_errors_at_once_without_pruning() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let expired = support::ready_blob(pool, org, 100).await;
    support::reservation(pool, org, expired, 100, -60.0).await;
    let calls = Arc::new(AtomicUsize::new(0));

    let result: Result<u32, WorkspaceError> = retry_after_prune(pool, org, OPERATION, {
        let calls = calls.clone();
        move || {
            let calls = calls.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(WorkspaceError::NotFound)
            }
        }
    })
    .await;

    assert!(
        matches!(result, Err(WorkspaceError::NotFound)),
        "got {result:?}"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        support::reservations(pool, org).await.len(),
        1,
        "a non-storage error does not prune"
    );
    db.finish().await;
}

/// A tracing writer that keeps everything written to it, for asserting on the emitted events.
#[derive(Clone, Default)]
struct Capture(Arc<Mutex<Vec<u8>>>);

impl Write for Capture {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn every_rejection_emits_the_quota_rejected_event_with_org_and_operation() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let capture = Capture::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer({
            let capture = capture.clone();
            move || capture.clone()
        })
        .with_ansi(false)
        .finish();
    // The test runtime is single-threaded, so the default subscriber covers the await below.
    let _default = tracing::subscriber::set_default(subscriber);

    let result: Result<u32, WorkspaceError> =
        retry_after_prune(pool, org, OPERATION, || async { Err(storage_limit()) }).await;
    assert!(result.is_err());
    drop(_default);

    let text = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
    assert!(
        text.contains("workspace_quota_rejected"),
        "no event in: {text}"
    );
    assert!(
        text.contains(&org.to_string()),
        "the event lacks the org: {text}"
    );
    assert!(
        text.contains(OPERATION),
        "the event lacks the operation: {text}"
    );
    db.finish().await;
}
