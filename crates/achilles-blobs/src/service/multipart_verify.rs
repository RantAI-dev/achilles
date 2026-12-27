//! The verifier's work on one upload: claim it, have S3 join the parts, read the file back and
//! check it. No database connection is held while S3 is asked. Every write first locks the upload
//! row and drops its result unless the claim is still this one (`multipart_finish`).

use super::multipart_upload::MultipartState;
use super::*;
use crate::store::CompletedPart;
use crate::verifier::{FailReason, VerifierConfig, VerifyStep};

/// Looks that must find neither the object nor the upload before it counts as gone: a complete
/// whose answer was lost may still be running at S3.
const LOOKS_BEFORE_GONE: i32 = 3;

/// One upload held by this worker until `lease` runs out.
pub(super) struct Claim {
    pub(super) org_id: Uuid,
    pub(super) blob_id: Uuid,
    pub(super) state: MultipartState,
    pub(super) storage_key: String,
    upload_id_in_store: String,
    pub(super) size: u64,
    /// The `verify_lease_until` this claim wrote. A later claim writes another one.
    pub(super) lease: String,
    pub(super) attempts: i32,
}

impl Claim {
    pub(super) fn upload_id(&self) -> &str {
        &self.upload_id_in_store
    }
}

/// What S3 ended up with after it was asked to join the parts.
enum Joined {
    /// The object is there with the exact size.
    Object,
    Fail(FailReason),
    /// Neither the object nor the upload is there.
    Gone,
    /// Not known, or not yet: try again without using an attempt.
    Later,
}

impl BlobService {
    /// Claims the upload that is due longest and takes it as far as S3 allows: to `ready`, to
    /// `failed`, or to a later try. `None` when nothing is due.
    pub async fn verify_next_upload(
        &self,
        limits: VerifierConfig,
    ) -> Result<Option<VerifyStep>, BlobError> {
        let Some(mut claim) = self.claim_upload(limits.lease).await? else {
            return Ok(None);
        };
        if claim.state == MultipartState::Completing {
            match self.join_parts(&claim, limits.complete_timeout).await? {
                Joined::Object => {
                    if !self.start_checking(&mut claim, limits.lease).await? {
                        return Ok(Some(VerifyStep::Lost));
                    }
                }
                Joined::Fail(reason) => return self.fail_upload(&claim, reason).await.map(Some),
                Joined::Gone if claim.attempts.saturating_add(1) >= LOOKS_BEFORE_GONE => {
                    let gone = FailReason::UploadGone;
                    return self.fail_upload(&claim, gone).await.map(Some);
                }
                Joined::Gone => return self.try_later(&claim, true).await.map(Some),
                Joined::Later => return self.try_later(&claim, false).await.map(Some),
            }
        }
        self.check_file(&claim, limits).await.map(Some)
    }

    /// Only the upload row is locked, and nothing is asked for after it, so an organization delete
    /// cannot deadlock with this.
    async fn claim_upload(&self, lease: Duration) -> Result<Option<Claim>, BlobError> {
        let lease_ms = i64::try_from(lease.as_millis())
            .map_err(|_| BlobError::Internal("verifier lease overflow".to_owned()))?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // `updated_at` stays: the next back-off is read from how far `next_verify_at` is from it.
        let row = sqlx::query(
            "UPDATE blob_multipart_uploads u \
             SET verify_lease_until = now() + $1 * interval '1 millisecond' \
             FROM blobs b \
             WHERE (u.org_id, u.blob_id) = ( \
                 SELECT org_id, blob_id FROM blob_multipart_uploads \
                 WHERE state IN ('completing', 'verifying') AND next_verify_at <= now() \
                   AND (verify_lease_until IS NULL OR verify_lease_until <= now()) \
                 ORDER BY next_verify_at \
                 LIMIT 1 \
                 FOR UPDATE SKIP LOCKED) \
               AND b.org_id = u.org_id AND b.id = u.blob_id \
             RETURNING u.org_id, u.blob_id, u.state, u.storage_key, u.upload_id, b.size, \
               u.verify_lease_until::text AS lease, u.verify_attempts",
        )
        .bind(lease_ms)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        let Some(row) = row else {
            return Ok(None);
        };
        let state: String = row.try_get("state")?;
        let size: i64 = row.try_get("size")?;
        Ok(Some(Claim {
            org_id: row.try_get("org_id")?,
            blob_id: row.try_get("blob_id")?,
            state: MultipartState::parse(&state)?,
            storage_key: row.try_get("storage_key")?,
            upload_id_in_store: row.try_get("upload_id")?,
            size: u64::try_from(size)
                .map_err(|_| BlobError::Internal("negative blob size in database".to_owned()))?,
            lease: row.try_get("lease")?,
            attempts: row.try_get("verify_attempts")?,
        }))
    }

    /// Asks S3 to join the stored parts. A success proves nothing (SeaweedFS answers a second
    /// complete with 200), and an unknown answer or a missing upload may follow a complete that
    /// worked, so the object itself decides.
    async fn join_parts(&self, claim: &Claim, limit: Duration) -> Result<Joined, BlobError> {
        let parts = self.stored_parts(claim).await?;
        let answer = tokio::time::timeout(
            limit,
            self.store
                .complete_multipart(&claim.storage_key, claim.upload_id(), &parts),
        )
        .await;
        match &answer {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                tracing::warn!(blob_id = %claim.blob_id, error = %err, "S3 did not join the parts");
            }
            Err(_elapsed) => {
                tracing::warn!(blob_id = %claim.blob_id, "S3 did not answer a complete in time");
            }
        }
        match self.object_length(&claim.storage_key).await {
            Some(Some(length)) => return Ok(of_length(claim, length)),
            Some(None) => {}
            None => return Ok(Joined::Later),
        }
        if matches!(answer, Ok(Err(StoreError::InvalidParts))) {
            return Ok(Joined::Fail(FailReason::InvalidParts));
        }
        let listed = tokio::time::timeout(
            self.config.timeout,
            self.store.list_parts(&claim.storage_key, claim.upload_id()),
        )
        .await;
        if !matches!(listed, Ok(Err(StoreError::NoSuchUpload))) {
            return Ok(Joined::Later);
        }
        // A complete still running at S3 may have made the object since the first look.
        Ok(match self.object_length(&claim.storage_key).await {
            Some(Some(length)) => of_length(claim, length),
            Some(None) => Joined::Gone,
            None => Joined::Later,
        })
    }

    async fn stored_parts(&self, claim: &Claim) -> Result<Vec<CompletedPart>, BlobError> {
        let rows: Vec<(i32, String)> = sqlx::query_as(
            "SELECT part_number, etag FROM blob_multipart_parts \
             WHERE org_id = $1 AND blob_id = $2 ORDER BY part_number",
        )
        .bind(claim.org_id)
        .bind(claim.blob_id)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|(number, etag)| {
                Ok(CompletedPart {
                    part_number: u32::try_from(number)
                        .map_err(|_| BlobError::Internal("negative part number".to_owned()))?,
                    etag,
                })
            })
            .collect()
    }

    /// `Some(None)` when there is no object, `None` when S3 cannot say.
    async fn object_length(&self, key: &str) -> Option<Option<u64>> {
        match tokio::time::timeout(self.config.timeout, self.store.head(key)).await {
            Ok(Ok(length)) => Some(length),
            Ok(Err(StoreError::Missing)) => Some(None),
            Ok(Err(err)) => {
                tracing::warn!(key, error = %err, "HEAD of an uploaded file failed");
                None
            }
            Err(_elapsed) => None,
        }
    }

    /// Reads the whole object once. Memory holds the first bytes and one frame of the body.
    async fn check_file(
        &self,
        claim: &Claim,
        limits: VerifierConfig,
    ) -> Result<VerifyStep, BlobError> {
        let read = tokio::time::timeout(
            limits.read_timeout,
            self.store.read_verified_stream(
                &claim.storage_key,
                claim.size,
                self.server_object_frame_idle_timeout,
            ),
        )
        .await;
        let object = match read {
            Ok(Ok(object)) => object,
            Ok(Err(err)) => {
                tracing::warn!(blob_id = %claim.blob_id, error = %err, "reading a file failed");
                return self.after_broken_read(claim).await;
            }
            Err(_elapsed) => {
                tracing::warn!(blob_id = %claim.blob_id, "reading a file timed out");
                return self.after_broken_read(claim).await;
            }
        };
        if object.length != claim.size {
            return self.fail_upload(claim, FailReason::WrongLength).await;
        }
        let detected_type = sniff::detect_upload(&object.prefix);
        let scan = self.scan_hook.scan(
            claim.org_id,
            claim.blob_id,
            &claim.storage_key,
            detected_type,
        );
        match tokio::time::timeout(limits.scan_timeout, scan).await {
            Ok(Ok(())) => self.finish_ready(claim, object.sha256, detected_type).await,
            // The scanner broke: it has not judged the file.
            Ok(Err(
                err @ (BlobError::Upstream(_)
                | BlobError::Timeout
                | BlobError::Internal(_)
                | BlobError::RateLimited { .. }),
            )) => {
                tracing::warn!(blob_id = %claim.blob_id, error = %err, "scanning a file failed");
                self.try_later(claim, true).await
            }
            Ok(Err(_refused)) => self.fail_upload(claim, FailReason::ScanRefused).await,
            Err(_elapsed) => {
                tracing::warn!(blob_id = %claim.blob_id, "scanning a file timed out");
                self.try_later(claim, true).await
            }
        }
    }

    /// An S3 that cannot be reached costs no attempt; a read that broke against one that can does.
    async fn after_broken_read(&self, claim: &Claim) -> Result<VerifyStep, BlobError> {
        match self.object_length(&claim.storage_key).await {
            None => self.try_later(claim, false).await,
            Some(None) => self.fail_upload(claim, FailReason::UploadGone).await,
            Some(Some(length)) if length != claim.size => {
                self.fail_upload(claim, FailReason::WrongLength).await
            }
            Some(Some(_)) => self.try_later(claim, true).await,
        }
    }
}

fn of_length(claim: &Claim, length: u64) -> Joined {
    if length == claim.size {
        Joined::Object
    } else {
        Joined::Fail(FailReason::WrongLength)
    }
}
