//! What an upload in parts looks like to the person who started it, and the two reads on it:
//! part URLs and status. Starting is in `multipart_start`, ending in `multipart_end`.

use std::collections::BTreeSet;

use sqlx::PgExecutor;

use super::*;
use crate::multipart::{self, PartTarget};
use crate::validation::field_error;

/// How long a part URL works.
const PART_URL_TTL: Duration = Duration::from_secs(900);
const MAX_PART_URLS: usize = 100;

/// Where an upload in parts stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MultipartState {
    Open,
    Completing,
    Verifying,
    Ready,
    Failed,
    Aborted,
}

impl MultipartState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Completing => "completing",
            Self::Verifying => "verifying",
            Self::Ready => "ready",
            Self::Failed => "failed",
            Self::Aborted => "aborted",
        }
    }

    pub(super) fn parse(raw: &str) -> Result<Self, BlobError> {
        match raw {
            "open" => Ok(Self::Open),
            "completing" => Ok(Self::Completing),
            "verifying" => Ok(Self::Verifying),
            "ready" => Ok(Self::Ready),
            "failed" => Ok(Self::Failed),
            "aborted" => Ok(Self::Aborted),
            other => Err(BlobError::Internal(format!(
                "unknown upload state: {other}"
            ))),
        }
    }
}

/// One part S3 holds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadedPart {
    pub part_number: u32,
    pub size_bytes: u64,
    pub etag: String,
}

/// An upload in parts, with UTC millisecond-precision timestamps.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MultipartUpload {
    pub blob_id: Uuid,
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub state: MultipartState,
    pub part_size_bytes: i64,
    pub part_count: u32,
    /// What S3 holds, only for `open` and only from [`BlobService::multipart_status`].
    pub uploaded_parts: Vec<UploadedPart>,
    pub created_at: String,
    pub expires_at: String,
}

/// The URL to `PUT` one part to, and the exact number of bytes it takes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PartUrl {
    pub part_number: u32,
    pub url: String,
    pub size_bytes: u64,
}

/// The result of [`BlobService::multipart_part_urls`], in the asked order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PartUrls {
    pub parts: Vec<PartUrl>,
    /// When every URL stops working.
    pub expires_at: String,
}

/// An upload row joined with its blob, with what stays inside the service.
pub(super) struct UploadRow {
    pub(super) upload: MultipartUpload,
    pub(super) storage_key: String,
    pub(super) upload_id: String,
    pub(super) expired: bool,
    now_ms: i64,
    expires_at_ms: i64,
}

pub(super) async fn load_upload<'e>(
    executor: impl PgExecutor<'e>,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<Option<UploadRow>, BlobError> {
    let Some(row) = sqlx::query(
        "SELECT b.filename, b.content_type, b.size, u.state, u.part_size_bytes, \
           u.expected_parts, u.storage_key, u.upload_id, \
           trunc(extract(epoch FROM u.created_at) * 1000)::bigint AS created_at_ms, \
           trunc(extract(epoch FROM u.expires_at) * 1000)::bigint AS expires_at_ms, \
           trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms, \
           (u.expires_at <= now()) AS is_expired \
         FROM blob_multipart_uploads u \
         JOIN blobs b ON b.org_id = u.org_id AND b.id = u.blob_id \
         WHERE u.org_id = $1 AND u.blob_id = $2",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_optional(executor)
    .await?
    else {
        return Ok(None);
    };
    let state: String = row.try_get("state")?;
    let part_count: i32 = row.try_get("expected_parts")?;
    let created_at_ms: i64 = row.try_get("created_at_ms")?;
    let expires_at_ms: i64 = row.try_get("expires_at_ms")?;
    Ok(Some(UploadRow {
        upload: MultipartUpload {
            blob_id,
            filename: row.try_get("filename")?,
            content_type: row.try_get("content_type")?,
            size_bytes: row.try_get("size")?,
            state: MultipartState::parse(&state)?,
            part_size_bytes: row.try_get("part_size_bytes")?,
            part_count: u32::try_from(part_count)
                .map_err(|_| BlobError::Internal("negative part count".to_owned()))?,
            uploaded_parts: Vec::new(),
            created_at: format_epoch_ms(created_at_ms),
            expires_at: format_epoch_ms(expires_at_ms),
        },
        storage_key: row.try_get("storage_key")?,
        upload_id: row.try_get("upload_id")?,
        expired: row.try_get("is_expired")?,
        now_ms: row.try_get("now_ms")?,
        expires_at_ms,
    }))
}

impl BlobService {
    /// The upload `id` of `caller`. Another organization, another person, an unknown id and a
    /// single blob are all `NotFound`.
    pub(super) async fn owned_upload(
        &self,
        caller: &Caller,
        id: Uuid,
    ) -> Result<UploadRow, BlobError> {
        let org = caller.org()?;
        let subject = caller.subject()?;
        let owner_rel = Relation::new("owner").map_err(BlobError::from)?;

        let row = load_upload(&self.pool, caller.org_id, id)
            .await?
            .ok_or(BlobError::NotFound)?;
        // Built after the lookup: a nil id finds no row and is 404, never an invalid-input 500.
        let blob_ref = blob_object_ref(id)?;
        achilles_perm::require(self.perm.as_ref(), org, &subject, &owner_rel, &blob_ref)
            .await
            .map_err(|err| match err {
                PermError::Denied => BlobError::NotFound,
                other => BlobError::from(other),
            })?;
        Ok(row)
    }

    /// A URL for each of 1 to 100 different parts of an open upload. No URL works for longer
    /// than 15 minutes or past the upload's own expiry. Writes nothing.
    pub async fn multipart_part_urls(
        &self,
        caller: &Caller,
        id: Uuid,
        part_numbers: &[u32],
    ) -> Result<PartUrls, BlobError> {
        let row = self.owned_upload(caller, id).await?;
        let size = u64::try_from(row.upload.size_bytes)
            .map_err(|_| BlobError::Internal("negative blob size in database".to_owned()))?;
        let Some(lengths) = part_lengths(size, part_numbers) else {
            return Err(BlobError::Invalid(vec![field_error(
                "/partNumbers",
                "invalid_value",
                "Must be 1 to 100 different part numbers of this upload.",
            )]));
        };
        if row.upload.state != MultipartState::Open || row.expired {
            return Err(BlobError::Conflict);
        }

        // Whole seconds, rounded down on both ends, so the URL never outlives the upload.
        let left = u64::try_from(row.expires_at_ms - row.now_ms).unwrap_or(0) / 1_000;
        let ttl = PART_URL_TTL.min(Duration::from_secs(left));
        if ttl.is_zero() {
            return Err(BlobError::Conflict);
        }
        let signed_at_ms = row.now_ms - row.now_ms % 1_000;
        let now = system_time_from_epoch_ms(signed_at_ms);
        let parts = lengths
            .into_iter()
            .map(|(part_number, length)| {
                let target = PartTarget {
                    key: &row.storage_key,
                    upload_id: &row.upload_id,
                    part_number,
                    length,
                };
                PartUrl {
                    part_number,
                    url: multipart::presign_part_url(&self.creds, &self.config, &target, ttl, now),
                    size_bytes: length,
                }
            })
            .collect();
        let ttl_ms = i64::try_from(ttl.as_millis()).unwrap_or(0);
        Ok(PartUrls {
            parts,
            expires_at: format_epoch_ms(signed_at_ms + ttl_ms),
        })
    }

    /// The upload and, while it is open, the parts S3 has. S3 is asked with no database
    /// connection held.
    pub async fn multipart_status(
        &self,
        caller: &Caller,
        id: Uuid,
    ) -> Result<MultipartUpload, BlobError> {
        let row = self.owned_upload(caller, id).await?;
        let mut upload = row.upload;
        if upload.state != MultipartState::Open {
            return Ok(upload);
        }
        let listed = tokio::time::timeout(
            self.config.timeout,
            self.store.list_parts(&row.storage_key, &row.upload_id),
        )
        .await
        .map_err(|_| BlobError::Timeout)?;
        match listed {
            Ok(parts) => {
                upload.uploaded_parts = parts
                    .into_iter()
                    .filter(|part| (1..=upload.part_count).contains(&part.part_number))
                    .map(|part| UploadedPart {
                        part_number: part.part_number,
                        size_bytes: part.size,
                        etag: part.etag,
                    })
                    .collect();
                Ok(upload)
            }
            // The upload may have ended since the row was read.
            Err(StoreError::NoSuchUpload) => Ok(load_upload(&self.pool, caller.org_id, id)
                .await?
                .ok_or(BlobError::NotFound)?
                .upload),
            Err(StoreError::Timeout) => Err(BlobError::Timeout),
            Err(err) => Err(BlobError::Upstream(err.to_string())),
        }
    }
}

/// Every number with the length of its part, or `None` unless they are 1 to 100 different parts of
/// the upload. The count is judged first, so a long list costs nothing.
fn part_lengths(size: u64, part_numbers: &[u32]) -> Option<Vec<(u32, u64)>> {
    if !(1..=MAX_PART_URLS).contains(&part_numbers.len()) {
        return None;
    }
    let distinct: BTreeSet<u32> = part_numbers.iter().copied().collect();
    if distinct.len() != part_numbers.len() {
        return None;
    }
    part_numbers
        .iter()
        .map(|&number| multipart::part_length(size, number).map(|length| (number, length)))
        .collect()
}
