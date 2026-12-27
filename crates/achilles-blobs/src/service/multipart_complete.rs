//! Finishing an upload in parts: the parts the client names are compared with what S3 holds, then
//! stored, and the upload is handed to the verifier. S3 itself joins the parts later, in the
//! worker, so a closed tab or a slow S3 answer changes nothing.

use sqlx::{Postgres, Transaction};

use super::multipart_end::lock_organization;
use super::multipart_upload::{MultipartState, MultipartUpload, UploadRow, load_upload};
use super::*;
use crate::multipart;
use crate::store::{CompletedPart, StoredPart};
use crate::validation::field_error;

/// The most hex digits of an ETag that still fits the column with its quotes and part count.
const MAX_ETAG_HEX: usize = 120;
const MAX_ETAG_SUFFIX: usize = 5;

/// A part as S3 listed it, once it matched what the client named.
struct StoredChoice {
    number: i32,
    etag: String,
    size: i64,
}

impl BlobService {
    /// Accepts the parts of an open upload and leaves the rest to the verifier. `parts` are
    /// exactly 1 to the part count in order, with the ETags S3 gave. A part that is missing in S3
    /// or differs from it is `Conflict` and changes nothing.
    ///
    /// Asking again is safe: `completing`, `verifying` and `ready` answer the upload as it is.
    pub async fn complete_multipart(
        &self,
        caller: &Caller,
        id: Uuid,
        parts: &[CompletedPart],
    ) -> Result<MultipartUpload, BlobError> {
        let row = self.owned_upload(caller, id).await?;
        if let Some(upload) = settled_answer(&row)? {
            return Ok(upload);
        }
        check_part_list(parts, row.upload.part_count)?;
        let listed = tokio::time::timeout(
            self.config.timeout,
            self.store.list_parts(&row.storage_key, &row.upload_id),
        )
        .await
        .map_err(|_| BlobError::Timeout)?;
        let listed = match listed {
            Ok(listed) => listed,
            // Another request may have completed or ended the upload since the row was read.
            Err(StoreError::NoSuchUpload) => {
                let latest = load_upload(&self.pool, caller.org_id, id)
                    .await?
                    .ok_or(BlobError::NotFound)?;
                return settled_answer(&latest)?.ok_or(BlobError::Conflict);
            }
            Err(StoreError::Timeout) => return Err(BlobError::Timeout),
            Err(err) => return Err(BlobError::Upstream(err.to_string())),
        };
        let size = u64::try_from(row.upload.size_bytes)
            .map_err(|_| BlobError::Internal("negative blob size in database".to_owned()))?;
        let chosen = match_parts(size, parts, &listed)?;

        let upload = match self.start_completing(caller.org_id, id, &chosen).await {
            Ok(upload) => upload,
            Err(err) => self.settled_after(caller.org_id, id, err).await?,
        };
        if upload.state == MultipartState::Completing {
            self.verifier.wake.notify_one();
        }
        Ok(upload)
    }

    /// Stores the parts and moves the upload from `open` to `completing`. The state is judged
    /// again under the row lock: an abort or the expiry pass may have been first.
    async fn start_completing(
        &self,
        org_id: Uuid,
        blob_id: Uuid,
        chosen: &[StoredChoice],
    ) -> Result<MultipartUpload, BlobError> {
        let mut tx: Transaction<'static, Postgres> = achilles_db::begin_request(&self.pool).await?;
        if !lock_organization(&mut tx, org_id).await? {
            return Err(BlobError::NotFound);
        }
        sqlx::query(
            "SELECT 1 FROM blob_multipart_uploads WHERE org_id = $1 AND blob_id = $2 FOR UPDATE",
        )
        .bind(org_id)
        .bind(blob_id)
        .execute(&mut *tx)
        .await?;
        let row = load_upload(&mut *tx, org_id, blob_id)
            .await?
            .ok_or(BlobError::NotFound)?;
        if let Some(upload) = settled_answer(&row)? {
            return Ok(upload);
        }

        let numbers: Vec<i32> = chosen.iter().map(|part| part.number).collect();
        let etags: Vec<&str> = chosen.iter().map(|part| part.etag.as_str()).collect();
        let sizes: Vec<i64> = chosen.iter().map(|part| part.size).collect();
        sqlx::query(
            "INSERT INTO blob_multipart_parts (org_id, blob_id, part_number, etag, size_bytes) \
             SELECT $1, $2, number, etag, size \
             FROM unnest($3::int[], $4::text[], $5::bigint[]) AS p (number, etag, size)",
        )
        .bind(org_id)
        .bind(blob_id)
        .bind(numbers)
        .bind(etags)
        .bind(sizes)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE blob_multipart_uploads \
             SET state = 'completing', completed_at = now(), next_verify_at = now(), \
               updated_at = now() \
             WHERE org_id = $1 AND blob_id = $2",
        )
        .bind(org_id)
        .bind(blob_id)
        .execute(&mut *tx)
        .await?;
        let mut upload = row.upload;
        upload.state = MultipartState::Completing;
        self.commit_through_seam(tx).await?;
        Ok(upload)
    }

    /// After the transaction above failed. Its commit may have landed all the same, so the row is
    /// read once that transaction has ended, and the error stands only when nothing changed.
    async fn settled_after(
        &self,
        org_id: Uuid,
        blob_id: Uuid,
        err: BlobError,
    ) -> Result<MultipartUpload, BlobError> {
        match self.locked_upload(org_id, blob_id).await {
            Ok(Some(row)) if row.upload.state != MultipartState::Open => {
                settled_answer(&row)?.ok_or(err)
            }
            Ok(_) => Err(err),
            Err(unread) => {
                tracing::warn!(%blob_id, error = %unread, "multipart complete outcome unknown");
                Err(err)
            }
        }
    }

    /// The upload of `blob_id`, read once a transaction that may be writing it has ended.
    async fn locked_upload(
        &self,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> Result<Option<UploadRow>, BlobError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        lock_organization(&mut tx, org_id).await?;
        sqlx::query(
            "SELECT 1 FROM blob_multipart_uploads WHERE org_id = $1 AND blob_id = $2 FOR SHARE",
        )
        .bind(org_id)
        .bind(blob_id)
        .execute(&mut *tx)
        .await?;
        // Dropping tx rolls this read transaction back, releasing the locks.
        load_upload(&mut *tx, org_id, blob_id).await
    }
}

/// The answer to a complete of an upload that is past `open`; `None` while it is open. A failed,
/// aborted or expired upload is `Conflict`.
fn settled_answer(row: &UploadRow) -> Result<Option<MultipartUpload>, BlobError> {
    match row.upload.state {
        MultipartState::Open if row.expired => Err(BlobError::Conflict),
        MultipartState::Open => Ok(None),
        MultipartState::Completing | MultipartState::Verifying | MultipartState::Ready => {
            Ok(Some(row.upload.clone()))
        }
        MultipartState::Failed | MultipartState::Aborted => Err(BlobError::Conflict),
    }
}

fn check_part_list(parts: &[CompletedPart], part_count: u32) -> Result<(), BlobError> {
    let numbered = parts.len() as u64 == u64::from(part_count)
        && (1..=part_count)
            .zip(parts)
            .all(|(number, part)| part.part_number == number);
    let etags = parts.iter().all(|part| bare_etag(&part.etag).is_some());
    if numbered && etags {
        return Ok(());
    }
    Err(BlobError::Invalid(vec![field_error(
        "/parts",
        "invalid_value",
        "Must name every part of this upload in order, each with the ETag S3 gave.",
    )]))
}

/// The ETag without its quotes, when it has the shape S3 gives one.
fn bare_etag(raw: &str) -> Option<&str> {
    let inner = match raw.strip_prefix('"') {
        Some(rest) => rest.strip_suffix('"')?,
        None => raw,
    };
    let (digest, count) = match inner.split_once('-') {
        Some((digest, count)) => (digest, Some(count)),
        None => (inner, None),
    };
    let digest_fits = (1..=MAX_ETAG_HEX).contains(&digest.len())
        && digest.bytes().all(|byte| byte.is_ascii_hexdigit());
    let count_fits = count.is_none_or(|count| {
        (1..=MAX_ETAG_SUFFIX).contains(&count.len())
            && count.bytes().all(|byte| byte.is_ascii_digit())
    });
    (digest_fits && count_fits).then_some(inner)
}

/// What S3 holds for every named part: each must be there with the exact size and the same ETag.
fn match_parts(
    size: u64,
    named: &[CompletedPart],
    listed: &[StoredPart],
) -> Result<Vec<StoredChoice>, BlobError> {
    named
        .iter()
        .map(|part| {
            let stored = listed
                .iter()
                .find(|stored| stored.part_number == part.part_number)
                .filter(|stored| {
                    Some(stored.size) == multipart::part_length(size, part.part_number)
                        && bare_etag(&stored.etag) == bare_etag(&part.etag)
                })
                .ok_or(BlobError::Conflict)?;
            Ok(StoredChoice {
                number: i32::try_from(stored.part_number)
                    .map_err(|_| BlobError::Internal("part number overflow".to_owned()))?,
                etag: stored.etag.clone(),
                size: i64::try_from(stored.size)
                    .map_err(|_| BlobError::Internal("part size overflow".to_owned()))?,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::bare_etag;

    #[test]
    fn an_etag_is_hex_with_optional_quotes_and_part_count() {
        let long = "a".repeat(121);
        for good in [
            "d41d8cd98f00b204e9800998ecf8427e",
            "\"D41D\"",
            "ab-12345",
            "\"ab-2\"",
        ] {
            assert!(bare_etag(good).is_some(), "{good}");
        }
        for bad in [
            "",
            "\"\"",
            "\"ab",
            "ab\"",
            "xyz",
            "ab-",
            "ab-123456",
            "ab-1-2",
            "ab cd",
            long.as_str(),
        ] {
            assert!(bare_etag(bad).is_none(), "{bad}");
        }
    }
}
