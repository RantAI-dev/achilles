//! Daily garbage collection for ephemeral `exports/` objects older than
//! [`EXPORT_GC_MIN_AGE`]. Mirrors `egress_gc.rs`, minus the database: exports have no rows, so a
//! pass is a prefix listing and deletes. Keys outside `exports/` are never touched.

use std::collections::HashSet;
use std::fmt;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::error::BlobError;
use crate::store::{ObjectStore, StoreError};

/// S3 key prefix swept by [`run_export_gc_once`]. Keys outside this prefix are never touched.
pub const EXPORT_PREFIX: &str = "exports/";

/// Minimum age before an `exports/` object can be deleted (24 hours).
pub const EXPORT_GC_MIN_AGE: Duration = Duration::from_secs(86_400);

/// Default interval between periodic `exports/` GC passes (24 hours).
pub const EXPORT_GC_INTERVAL: Duration = Duration::from_secs(86_400);

/// Dependencies required to run an `exports/` garbage-collection pass.
#[derive(Clone)]
pub struct ExportGcDeps {
    pub store: Arc<dyn ObjectStore>,
}

impl fmt::Debug for ExportGcDeps {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExportGcDeps").finish_non_exhaustive()
    }
}

/// Tunable bounds for an `exports/` garbage-collection pass.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExportGcConfig {
    pub min_age: Duration,
    pub list_timeout: Duration,
    pub delete_timeout: Duration,
}

impl ExportGcConfig {
    /// Production defaults: 24 h min age, 30 s per LIST page, 5 s per S3 delete.
    pub const DEFAULT: Self = Self {
        min_age: EXPORT_GC_MIN_AGE,
        list_timeout: Duration::from_secs(30),
        delete_timeout: Duration::from_secs(5),
    };
}

impl Default for ExportGcConfig {
    fn default() -> Self {
        Self::DEFAULT
    }
}

/// Summary counts produced by one [`run_export_gc_once`] pass.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ExportGcReport {
    pub objects_scanned: usize,
    pub objects_deleted: usize,
    pub pages_scanned: usize,
}

/// Runs one `exports/` GC pass with [`ExportGcConfig::DEFAULT`], deleting objects whose
/// `last_modified_ms` is before `now - min_age`.
pub async fn run_export_gc_once(deps: &ExportGcDeps) -> Result<ExportGcReport, BlobError> {
    run_export_gc_once_with_config(deps, ExportGcConfig::DEFAULT).await
}

/// Runs one `exports/` GC pass using `config`.
pub async fn run_export_gc_once_with_config(
    deps: &ExportGcDeps,
    config: ExportGcConfig,
) -> Result<ExportGcReport, BlobError> {
    let min_age_ms = i64::try_from(config.min_age.as_millis())
        .map_err(|_| BlobError::Internal("export gc min_age overflow".to_owned()))?;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0);
    let cutoff_ms = now_ms.saturating_sub(min_age_ms);

    let mut report = ExportGcReport::default();
    let mut continuation_token: Option<String> = None;
    // A store that cycles its continuation token (A -> B -> A) must fail the pass instead of
    // paging forever.
    let mut seen_tokens: HashSet<String> = HashSet::new();

    loop {
        let page = match tokio::time::timeout(
            config.list_timeout,
            deps.store
                .list_prefix(EXPORT_PREFIX, continuation_token.as_deref()),
        )
        .await
        {
            Ok(Ok(page)) => page,
            Ok(Err(StoreError::Timeout)) | Err(_) => return Err(BlobError::Timeout),
            Ok(Err(StoreError::Missing)) => {
                return Err(BlobError::Upstream(
                    "list_prefix returned missing".to_owned(),
                ));
            }
            Ok(Err(StoreError::Upstream(cause))) => return Err(BlobError::Upstream(cause)),
            Ok(Err(err @ (StoreError::NoSuchUpload | StoreError::InvalidParts))) => {
                return Err(BlobError::Upstream(err.to_string()));
            }
        };

        if let Some(next) = page.next_continuation_token.as_deref()
            && (next.is_empty() || !seen_tokens.insert(next.to_owned()))
        {
            return Err(BlobError::Upstream(
                "list_prefix repeated continuation token".to_owned(),
            ));
        }

        report.pages_scanned += 1;
        report.objects_scanned += page.objects.len();

        for object in page.objects {
            // Defense in depth: never delete anything outside `exports/`, even if a store
            // hands back keys the prefix listing should not have returned.
            if !object.key.starts_with(EXPORT_PREFIX) || object.last_modified_ms >= cutoff_ms {
                continue;
            }
            match tokio::time::timeout(config.delete_timeout, deps.store.delete(&object.key)).await
            {
                Ok(Ok(())) | Ok(Err(StoreError::Missing)) => {
                    report.objects_deleted += 1;
                }
                Ok(Err(err)) => {
                    tracing::warn!(key = %object.key, error = %err, "blob.gc_exports S3 delete failed");
                }
                Err(_elapsed) => {
                    tracing::warn!(key = %object.key, "blob.gc_exports S3 delete timed out");
                }
            }
        }

        match page.next_continuation_token {
            Some(next) => continuation_token = Some(next),
            None => break,
        }
    }

    Ok(report)
}

/// Runs [`run_export_gc_once`] on a timer (`interval`) until `shutdown` signals `true` or closes.
pub async fn run_export_gc_loop(
    deps: ExportGcDeps,
    interval: Duration,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            res = run_export_gc_once(&deps) => {
                if let Err(err) = res {
                    tracing::warn!(error = %err, "blob.gc_exports pass failed");
                }
            }
        }
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            () = tokio::time::sleep(interval) => {}
        }
    }
}

/// Resolves when `shutdown` flips to `true` or its sender is dropped.
async fn wait_for_shutdown(shutdown: &mut tokio::sync::watch::Receiver<bool>) {
    loop {
        if *shutdown.borrow() {
            return;
        }
        if shutdown.changed().await.is_err() {
            return;
        }
    }
}
