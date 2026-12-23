//! Ephemeral S3-only exports: a server-side write under `exports/{org_id}/{export_id}` with a
//! short-lived attachment download URL. No `blobs` row, no quota charge and no audit row: there
//! is no database object to audit, and the 24-hour GC sweep is the lifecycle. Callers authorise
//! the export before asking for a download URL; the org only ever comes from the caller, so
//! another organization's export id yields a URL for the caller's own (empty) prefix.

use std::time::Instant;

use super::*;
use crate::export_gc::EXPORT_GC_MIN_AGE;

/// Lifetime of a presigned export download URL (300 seconds).
pub const EXPORT_DOWNLOAD_TTL: Duration = Duration::from_secs(300);

/// The slowest rate a write is waited for. The configured S3 timeout (30 s by default) would ask
/// for 3.4 MiB/s on a 100 MiB export, so a large one gets one second per MiB instead.
const EXPORT_PUT_MIN_BYTES_PER_SECOND: u64 = 1_048_576;

/// Key of an ephemeral export: `exports/{org_id}/{export_id}`.
#[must_use]
pub fn export_key(org_id: Uuid, export_id: Uuid) -> String {
    format!("exports/{org_id}/{export_id}")
}

/// Result of [`BlobService::put_export`]: the id to download later and when the object is swept.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExportObject {
    pub export_id: Uuid,
    pub expires_at: String,
}

impl BlobService {
    /// Sets the [`ExportLimiter`](crate::ExportLimiter) guarding the export APIs.
    #[must_use]
    pub fn with_export_limiter(mut self, limiter: Arc<crate::ExportLimiter>) -> Self {
        self.export_limiter = limiter;
        self
    }

    /// [`put_export_up_to`](Self::put_export_up_to) capped at the configured `max_size_bytes`.
    pub async fn put_export(
        &self,
        caller: &Caller,
        filename: &str,
        bytes: Bytes,
    ) -> Result<ExportObject, BlobError> {
        self.put_export_up_to(caller, filename, bytes, self.config.max_size_bytes)
            .await
    }

    /// Stores `bytes` as an S3-only export for `caller`'s organization, with
    /// `Content-Type: application/octet-stream` and an attachment disposition built from
    /// `filename`. Over `max_bytes` is `TooLarge`; past the put limit is `RateLimited`. An export
    /// format with its own cap passes it here, above or below the configured blob maximum.
    pub async fn put_export_up_to(
        &self,
        caller: &Caller,
        filename: &str,
        bytes: Bytes,
        max_bytes: u64,
    ) -> Result<ExportObject, BlobError> {
        let _ = caller.org()?;
        let filename =
            validation::validate_filename(filename).map_err(|err| BlobError::Invalid(vec![err]))?;
        let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        if size > max_bytes {
            return Err(BlobError::TooLarge);
        }
        self.export_limiter
            .try_put(caller.org_id, caller.user_id, Instant::now())
            .map_err(|retry_after_seconds| BlobError::RateLimited {
                retry_after_seconds,
            })?;

        let export_id = Uuid::now_v7();
        let key = export_key(caller.org_id, export_id);
        let disposition = content_disposition_for(ContentDisposition::Attachment, &filename);
        let allowed = self
            .config
            .timeout
            .max(Duration::from_secs(size / EXPORT_PUT_MIN_BYTES_PER_SECOND));
        match tokio::time::timeout(
            allowed,
            self.store.put_with_content_disposition(
                &key,
                bytes,
                mime_policy::OCTET_STREAM,
                Some(&disposition),
            ),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(StoreError::Timeout)) => return Err(BlobError::Timeout),
            Ok(Err(err)) => return Err(BlobError::Upstream(err.to_string())),
            Err(_elapsed) => return Err(BlobError::Timeout),
        }

        let expires_ms = epoch_ms_now()
            .saturating_add(i64::try_from(EXPORT_GC_MIN_AGE.as_millis()).unwrap_or(i64::MAX));
        Ok(ExportObject {
            export_id,
            expires_at: format_epoch_ms(expires_ms),
        })
    }

    /// Presigns a 300-second attachment GET for an export of `caller`'s organization. The
    /// query signs the octet-stream type and `private, no-store` caching, so the stored
    /// headers cannot be weakened by a caller rewriting the URL. Past the download limit is
    /// `RateLimited`. Existence is not checked: an unknown id signs a URL S3 answers 404.
    pub async fn download_export(
        &self,
        caller: &Caller,
        export_id: Uuid,
        filename: &str,
    ) -> Result<DownloadTarget, BlobError> {
        let _ = caller.org()?;
        let filename =
            validation::validate_filename(filename).map_err(|err| BlobError::Invalid(vec![err]))?;
        self.export_limiter
            .try_download(caller.org_id, caller.user_id, Instant::now())
            .map_err(|retry_after_seconds| BlobError::RateLimited {
                retry_after_seconds,
            })?;

        let disposition = content_disposition_for(ContentDisposition::Attachment, &filename);
        let path = self.s3_path(&export_key(caller.org_id, export_id));
        let now = SystemTime::now();
        let url = sigv4::presign_url(
            &self.creds,
            &sigv4::Request {
                method: "GET",
                endpoint: &self.config.public_endpoint,
                path: &path,
                query: &[
                    ("response-content-disposition", &disposition),
                    ("response-content-type", mime_policy::OCTET_STREAM),
                    ("response-cache-control", "private, no-store"),
                ],
                headers: &[],
            },
            EXPORT_DOWNLOAD_TTL,
            now,
        );
        let expires_ms = epoch_ms(now)
            .saturating_add(i64::try_from(EXPORT_DOWNLOAD_TTL.as_millis()).unwrap_or(i64::MAX));
        Ok(DownloadTarget {
            url,
            expires_at: format_epoch_ms(expires_ms),
        })
    }
}

fn epoch_ms_now() -> i64 {
    epoch_ms(SystemTime::now())
}

fn epoch_ms(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map(|elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn export_key_layout_matches_spec() {
        let org = Uuid::from_u128(0x0193_b2c4_7a1e_7c3f_9d2a_5e8f_1b6c_4d90);
        let id = Uuid::from_u128(0x0193_b2c4_7a1e_7c3f_9d2a_5e8f_1b6c_4d91);
        assert_eq!(export_key(org, id), format!("exports/{org}/{id}"));
        assert_eq!(EXPORT_DOWNLOAD_TTL, Duration::from_secs(300));
    }
}
