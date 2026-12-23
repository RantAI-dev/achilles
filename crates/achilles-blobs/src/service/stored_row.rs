//! A `blobs` row as the service reads it, and what the `/v1/blobs` routes may hand out of it.

use super::*;

pub(super) struct StoredBlob {
    pub(super) id: Uuid,
    pub(super) filename: String,
    pub(super) content_type: String,
    pub(super) size_bytes: i64,
    /// `None` only for a multipart blob that is not `ready`.
    pub(super) sha256_bytes: Option<[u8; 32]>,
    pub(super) status: BlobStatus,
    multipart: bool,
    pub(super) storage_key: Option<String>,
    pub(super) detected_type: Option<String>,
    created_at_ms: i64,
    uploaded_at_ms: Option<i64>,
    expires_at_ms: i64,
    pub(super) is_expired: bool,
}

impl StoredBlob {
    /// `Conflict` for a multipart blob that is not `ready`: it is not a blob to these routes yet.
    pub(super) fn ensure_served(&self) -> Result<(), BlobError> {
        if self.multipart && self.status != BlobStatus::Ready {
            return Err(BlobError::Conflict);
        }
        Ok(())
    }

    pub(super) fn into_blob(self) -> Result<Blob, BlobError> {
        Ok(Blob {
            id: self.id,
            filename: self.filename,
            content_type: self.content_type,
            size_bytes: self.size_bytes,
            sha256: self.sha256_bytes.map(hex::encode).unwrap_or_default(),
            status: self.status,
            created_at: format_epoch_ms(self.created_at_ms),
            uploaded_at: self.uploaded_at_ms.map(format_epoch_ms),
            expires_at: format_epoch_ms(self.expires_at_ms),
        })
    }
}

pub(super) fn row_to_stored(row: &sqlx::postgres::PgRow) -> Result<StoredBlob, BlobError> {
    let sha_vec: Option<Vec<u8>> = row.try_get("sha256")?;
    let sha256_bytes: Option<[u8; 32]> = sha_vec
        .map(|bytes| {
            bytes
                .try_into()
                .map_err(|_| BlobError::Internal("blob sha256 column is not 32 bytes".to_owned()))
        })
        .transpose()?;
    let status_str: String = row.try_get("status")?;
    let status = BlobStatus::parse(&status_str)?;
    let upload_kind: String = row.try_get("upload_kind")?;

    Ok(StoredBlob {
        id: row.try_get("id")?,
        filename: row.try_get("filename")?,
        content_type: row.try_get("content_type")?,
        size_bytes: row.try_get("size")?,
        sha256_bytes,
        status,
        multipart: upload_kind == "multipart",
        storage_key: row.try_get("storage_key")?,
        detected_type: row.try_get("detected_type")?,
        created_at_ms: row.try_get("created_at_ms")?,
        uploaded_at_ms: row.try_get("uploaded_at_ms")?,
        expires_at_ms: row.try_get("expires_at_ms")?,
        is_expired: row.try_get("is_expired")?,
    })
}

pub(super) fn row_to_stored_and_now(
    row: &sqlx::postgres::PgRow,
) -> Result<(StoredBlob, i64), BlobError> {
    let stored = row_to_stored(row)?;
    let now_ms: i64 = row.try_get("now_ms")?;
    Ok((stored, now_ms))
}
