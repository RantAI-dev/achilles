//! Server-written large objects (e.g. LiveKit egress recordings) up to 4 GiB.
//! A child of `service` so it shares the service's private helpers without widening visibility.

use achilles_core::error::FieldError;
use sqlx::PgConnection;

use super::*;
use crate::VerifiedObject;
use crate::orphan_keys::has_orphan_prefix;

/// Maximum object size accepted for server-written objects (4 GiB).
pub const MAX_SERVER_OBJECT_BYTES: u64 = 4_294_967_296;

/// Default total streaming timeout for [`BlobService::verify_server_object`] (10 minutes).
pub const SERVER_OBJECT_STREAM_TIMEOUT: Duration = Duration::from_secs(600);

/// Default per-frame (and initial-response) idle timeout for the streamed verify (30 seconds).
pub const SERVER_OBJECT_FRAME_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

const UNIQUE_VIOLATION: &str = "23505";

/// Verified object digest, size, and media type returned by [`BlobService::verify_server_object`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedServerObject {
    pub size_bytes: i64,
    pub sha256: [u8; 32],
    pub content_type: String,
    pub detected_type: String,
}

/// Pre-verified server object attributes passed to [`BlobService::insert_server_object_in_tx`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NewServerObject<'a> {
    pub org_id: Uuid,
    pub storage_key: &'a str,
    pub filename: &'a str,
    pub content_type: &'a str,
    pub detected_type: &'a str,
    pub size_bytes: i64,
    pub sha256: [u8; 32],
}

/// Advisory transaction lock key name serializing `egress/` registration against `egress_gc`.
pub(crate) fn egress_key_lock_name(storage_key: &str) -> String {
    format!("achilles_egress_key:{storage_key}")
}

impl BlobService {
    /// Streams `storage_key` once from S3 without acquiring a DB connection, verifying size in
    /// `1..=max_bytes` (`max_bytes <= MAX_SERVER_OBJECT_BYTES`) and matching sniffed bytes against
    /// `expected_content_type`.
    pub async fn verify_server_object(
        &self,
        storage_key: &str,
        expected_content_type: &str,
        max_bytes: u64,
    ) -> Result<VerifiedServerObject, BlobError> {
        let mut errors = server_object_request_errors(storage_key, max_bytes);
        let expected_type = match validation::validate_content_type(expected_content_type) {
            Ok(ct) => Some(ct),
            Err(err) => {
                errors.push(err);
                None
            }
        };
        if !errors.is_empty() {
            return Err(BlobError::Invalid(errors));
        }
        let expected_type = expected_type.unwrap_or_default();

        let (verified, size_bytes) = self.stream_server_object(storage_key, max_bytes).await?;
        if sniff::detect(&verified.prefix) != Some(expected_type.as_str()) {
            return Err(content_mismatch());
        }
        Ok(VerifiedServerObject {
            size_bytes,
            sha256: verified.sha256,
            content_type: expected_type.clone(),
            detected_type: expected_type,
        })
    }

    /// [`Self::verify_server_object`] for an object that may be one of several types: the answer
    /// names the one its first 16 KiB announce. A file that shows only sound there is refused.
    pub async fn verify_server_object_of(
        &self,
        storage_key: &str,
        allowed_content_types: &[&str],
        max_bytes: u64,
    ) -> Result<VerifiedServerObject, BlobError> {
        let errors = server_object_request_errors(storage_key, max_bytes);
        if !errors.is_empty() {
            return Err(BlobError::Invalid(errors));
        }

        let (verified, size_bytes) = self.stream_server_object(storage_key, max_bytes).await?;
        let found = sniff::detect_upload(&verified.prefix)
            .filter(|found| allowed_content_types.contains(found))
            .ok_or_else(content_mismatch)?;
        Ok(VerifiedServerObject {
            size_bytes,
            sha256: verified.sha256,
            content_type: found.to_owned(),
            detected_type: found.to_owned(),
        })
    }

    /// Reads the whole object once and refuses an empty one and one over `max_bytes`.
    async fn stream_server_object(
        &self,
        storage_key: &str,
        max_bytes: u64,
    ) -> Result<(VerifiedObject, i64), BlobError> {
        let verified = match tokio::time::timeout(
            self.server_object_timeout,
            self.store.read_verified_stream(
                storage_key,
                max_bytes,
                self.server_object_frame_idle_timeout,
            ),
        )
        .await
        {
            Ok(Ok(verified)) => verified,
            Ok(Err(StoreError::Missing)) => return Err(BlobError::NotFound),
            Ok(Err(StoreError::Timeout)) | Err(_) => return Err(BlobError::Timeout),
            Ok(Err(StoreError::Upstream(cause))) => return Err(BlobError::Upstream(cause)),
            Ok(Err(err @ (StoreError::NoSuchUpload | StoreError::InvalidParts))) => {
                return Err(BlobError::Upstream(err.to_string()));
            }
        };

        if verified.length == 0 {
            return Err(BlobError::Invalid(vec![validation::field_error(
                "/sizeBytes",
                "out_of_range",
                "Must be at least 1 byte.",
            )]));
        }
        if verified.length > max_bytes {
            return Err(BlobError::TooLarge);
        }
        let size_bytes = i64::try_from(verified.length).map_err(|_| BlobError::TooLarge)?;
        Ok((verified, size_bytes))
    }

    /// Inserts a pre-verified `ready` server object row into `blobs` inside `conn`, writing zero
    /// `permission_tuples` rows and recording a system `blob.uploaded` audit event.
    ///
    /// A key under `egress/` may be registered only by the recording hash worker.
    pub async fn insert_server_object_in_tx(
        &self,
        conn: &mut PgConnection,
        input: NewServerObject<'_>,
    ) -> Result<Blob, BlobError> {
        self.insert_server_object_inner(conn, input, true).await
    }

    /// Inserts a pre-verified `ready` server object row inside `conn` without a HEAD call, still
    /// taking the advisory lock for an `egress/` key.
    ///
    /// Safe only when the caller holds a database row that makes the `egress/` clean-up keep
    /// this key from before the verify until the commit (here the `processing` recording row),
    /// so the object cannot disappear between the verify and this insert.
    ///
    /// A key under `egress/` may be registered only by the recording hash worker.
    pub async fn insert_verified_object_in_tx(
        &self,
        conn: &mut PgConnection,
        input: NewServerObject<'_>,
    ) -> Result<Blob, BlobError> {
        self.insert_server_object_inner(conn, input, false).await
    }

    async fn insert_server_object_inner(
        &self,
        conn: &mut PgConnection,
        input: NewServerObject<'_>,
        recheck_head: bool,
    ) -> Result<Blob, BlobError> {
        let mut errors = Vec::new();
        if input.org_id == Uuid::nil() {
            errors.push(validation::field_error(
                "/orgId",
                "required",
                "Must not be nil.",
            ));
        }
        if let Err(err) = validate_storage_key(input.storage_key) {
            errors.push(err);
        }
        // The drain could delete the object between its check for a row and this insert.
        if has_orphan_prefix(input.storage_key) {
            errors.push(validation::field_error(
                "/storageKey",
                "invalid_format",
                "Must not be under a prefix the blob clean-up deletes from.",
            ));
        }
        let filename = match validation::validate_filename(input.filename) {
            Ok(name) => Some(name),
            Err(err) => {
                errors.push(err);
                None
            }
        };
        let content_type = match validation::validate_content_type(input.content_type) {
            Ok(ct) => Some(ct),
            Err(err) => {
                errors.push(err);
                None
            }
        };
        let detected_lower = input.detected_type.to_ascii_lowercase();
        if let Some(ref ct) = content_type
            && detected_lower != *ct
        {
            errors.push(validation::field_error(
                "/detectedType",
                "invalid_format",
                "Must match contentType.",
            ));
        }
        if input.size_bytes < 1 {
            errors.push(validation::field_error(
                "/sizeBytes",
                "out_of_range",
                "Must be at least 1 byte.",
            ));
        }
        if !errors.is_empty() {
            return Err(BlobError::Invalid(errors));
        }

        let max_i64 = i64::try_from(MAX_SERVER_OBJECT_BYTES).unwrap_or(i64::MAX);
        if input.size_bytes > max_i64 {
            return Err(BlobError::TooLarge);
        }

        let filename = filename.unwrap_or_default();
        let content_type = content_type.unwrap_or_default();

        if input.storage_key.starts_with("egress/") {
            let lock_name = egress_key_lock_name(input.storage_key);
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
                .bind(lock_name)
                .execute(&mut *conn)
                .await?;

            if recheck_head {
                // The verify streamed this object before this lock was held, so egress_gc may have
                // deleted it in between. Re-check under the lock so a dangling `ready` row is never
                // inserted for an object that no longer exists or has changed.
                let expected_len = u64::try_from(input.size_bytes).unwrap_or(0);
                let head = tokio::time::timeout(
                    self.config.timeout.min(Duration::from_secs(5)),
                    self.store.head(input.storage_key),
                )
                .await;
                match head {
                    Ok(Ok(Some(len))) if len == expected_len => {}
                    Ok(Ok(Some(_))) => return Err(BlobError::Conflict),
                    Ok(Ok(None)) | Ok(Err(StoreError::Missing)) => return Err(BlobError::NotFound),
                    Ok(Err(StoreError::Timeout)) | Err(_) => return Err(BlobError::Timeout),
                    Ok(Err(StoreError::Upstream(cause))) => return Err(BlobError::Upstream(cause)),
                    Ok(Err(err @ (StoreError::NoSuchUpload | StoreError::InvalidParts))) => {
                        return Err(BlobError::Upstream(err.to_string()));
                    }
                }
            }
        }

        let blob_id = Uuid::now_v7();
        let row_res = sqlx::query(
            "INSERT INTO blobs \
             (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
              detected_type, uploaded_at, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6, NULL, 'ready', $7, $8, now(), now()) \
             RETURNING id, filename, content_type, size, sha256, status, upload_kind, \
             storage_key, detected_type, \
               trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms, \
               trunc(extract(epoch FROM uploaded_at) * 1000)::bigint AS uploaded_at_ms, \
               trunc(extract(epoch FROM expires_at) * 1000)::bigint AS expires_at_ms, \
               false AS is_expired",
        )
        .bind(blob_id)
        .bind(input.org_id)
        .bind(input.sha256.as_slice())
        .bind(input.size_bytes)
        .bind(&content_type)
        .bind(&filename)
        .bind(input.storage_key)
        .bind(&content_type)
        .fetch_one(&mut *conn)
        .await;

        let row = match row_res {
            Ok(row) => row,
            Err(err) if is_unique_violation(&err) => return Err(BlobError::Conflict),
            Err(err) => return Err(BlobError::from(err)),
        };
        let stored = row_to_stored(&row)?;

        achilles_audit::record(
            &mut *conn,
            &AuditEvent {
                org_id: Some(input.org_id),
                actor: Actor::system(),
                request_id: None,
                action: "blob.uploaded".to_owned(),
                object_type: Some("blob".to_owned()),
                object_id: Some(blob_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "storageKey": input.storage_key,
                    "sizeBytes": input.size_bytes,
                }),
            },
        )
        .await?;

        stored.into_blob()
    }

    /// Verifies an existing S3 object with no DB connection held, then registers it in `blobs`
    /// inside one short transaction.
    ///
    /// A key under `egress/` may be registered only by the recording hash worker.
    pub async fn register_server_object(
        &self,
        org_id: Uuid,
        storage_key: &str,
        filename: &str,
        expected_content_type: &str,
        max_bytes: u64,
    ) -> Result<Blob, BlobError> {
        let mut errors = Vec::new();
        if org_id == Uuid::nil() {
            errors.push(validation::field_error(
                "/orgId",
                "required",
                "Must not be nil.",
            ));
        }
        let filename = match validation::validate_filename(filename) {
            Ok(name) => Some(name),
            Err(err) => {
                errors.push(err);
                None
            }
        };
        if !errors.is_empty() {
            return Err(BlobError::Invalid(errors));
        }
        let filename = filename.unwrap_or_default();

        let verified = self
            .verify_server_object(storage_key, expected_content_type, max_bytes)
            .await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let blob = self
            .insert_server_object_in_tx(
                &mut tx,
                NewServerObject {
                    org_id,
                    storage_key,
                    filename: &filename,
                    content_type: &verified.content_type,
                    detected_type: &verified.detected_type,
                    size_bytes: verified.size_bytes,
                    sha256: verified.sha256,
                },
            )
            .await?;
        tx.commit().await?;
        Ok(blob)
    }

    /// Deletes a server-written object from S3 under `self.config.timeout`, treating a missing
    /// object (`StoreError::Missing`) as success.
    pub async fn delete_server_object(&self, storage_key: &str) -> Result<(), BlobError> {
        if let Err(err) = validate_storage_key(storage_key) {
            return Err(BlobError::Invalid(vec![err]));
        }
        match tokio::time::timeout(self.config.timeout, self.store.delete(storage_key)).await {
            Ok(Ok(())) | Ok(Err(StoreError::Missing)) => Ok(()),
            Ok(Err(StoreError::Timeout)) | Err(_) => Err(BlobError::Timeout),
            Ok(Err(StoreError::Upstream(cause))) => Err(BlobError::Upstream(cause)),
            Ok(Err(err @ (StoreError::NoSuchUpload | StoreError::InvalidParts))) => {
                Err(BlobError::Upstream(err.to_string()))
            }
        }
    }

    /// Issues a presigned GET URL for a ready blob in `blob_org_id` with the requested
    /// `Content-Disposition`, without checking blob permission tuples, auditing
    /// `blob.download_issued` in `downloader.org_id`.
    pub async fn download_with_disposition(
        &self,
        downloader: &Caller,
        blob_org_id: Uuid,
        blob_id: Uuid,
        disposition: ContentDisposition,
    ) -> Result<BlobDownload, BlobError> {
        let _ = downloader.org()?;
        let row = self.load_row(blob_org_id, blob_id).await?;
        self.issue_download_with_options(
            downloader,
            row,
            DownloadOptions {
                disposition,
                use_detected_type: false,
                share_link_id: None,
                asset_id: None,
                filename: None,
            },
        )
        .await
    }
}

/// What is wrong with a request to verify a server object, before it is read.
fn server_object_request_errors(storage_key: &str, max_bytes: u64) -> Vec<FieldError> {
    let mut errors = Vec::new();
    if let Err(err) = validate_storage_key(storage_key) {
        errors.push(err);
    }
    if max_bytes == 0 || max_bytes > MAX_SERVER_OBJECT_BYTES {
        errors.push(validation::field_error(
            "/maxBytes",
            "out_of_range",
            "Must be between 1 and 4294967296 bytes.",
        ));
    }
    errors
}

fn content_mismatch() -> BlobError {
    BlobError::Invalid(vec![validation::field_error(
        "/contentType",
        "invalid_format",
        "Must match the file contents.",
    )])
}

fn validate_storage_key(raw: &str) -> Result<(), FieldError> {
    if raw.trim().is_empty() {
        return Err(validation::field_error(
            "/storageKey",
            "required",
            "Must not be empty.",
        ));
    }
    if raw.trim() != raw || raw.chars().any(char::is_control) {
        return Err(validation::field_error(
            "/storageKey",
            "invalid_format",
            "Must not contain leading/trailing whitespace or control characters.",
        ));
    }
    Ok(())
}

fn is_unique_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == UNIQUE_VIOLATION)
}
