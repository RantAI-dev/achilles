//! Starting an upload in parts: the blob and its reservation in one transaction, the S3 upload
//! with no connection held, then the upload row. A crash in between leaves a pending blob without
//! an upload row, which the expiry pass removes.

use sqlx::{PgConnection, Postgres, Transaction};

use super::multipart_end::{
    Removed, Rowless, abort_in_store, lock_organization, remove_rowless_upload,
};
use super::multipart_upload::{MultipartUpload, load_upload};
use super::*;
use crate::multipart::{PART_SIZE, part_count};
use crate::validation::{field_error, validate_content_type, validate_filename};

const MULTIPART_UPLOAD_TTL: Duration = Duration::from_secs(24 * 60 * 60);
/// The most uploads one person may have open in one organization.
const MAX_OPEN_UPLOADS: i64 = 20;

/// Unvalidated input to [`BlobService::start_multipart`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewMultipartUpload {
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
}

impl BlobService {
    /// Writes the `owner` and `viewer` tuples and the `blob.created` audit row of a new blob,
    /// in the transaction that inserted it.
    pub(super) async fn record_new_blob(
        &self,
        tx: &mut PgConnection,
        caller: &Caller,
        blob_id: Uuid,
        filename: &str,
        content_type: &str,
        size_bytes: i64,
    ) -> Result<(), BlobError> {
        let org = caller.org()?;
        let subject = caller.subject()?;
        let blob_ref = blob_object_ref(blob_id)?;
        let owner_rel = Relation::new("owner").map_err(BlobError::from)?;
        let viewer_rel = Relation::new("viewer").map_err(BlobError::from)?;
        let tuples = [
            Tuple {
                object: blob_ref.clone(),
                relation: owner_rel,
                subject: TupleSubject::Subject(subject),
            },
            Tuple {
                object: blob_ref,
                relation: viewer_rel,
                subject: TupleSubject::Subject(subject),
            },
        ];
        PgTupleWriter::write(tx, org, &caller.audit_context()?, &tuples).await?;

        achilles_audit::record(
            tx,
            &AuditEvent {
                org_id: Some(caller.org_id),
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
                action: "blob.created".to_owned(),
                object_type: Some("blob".to_owned()),
                object_id: Some(blob_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "filename": filename,
                    "contentType": content_type,
                    "sizeBytes": size_bytes,
                }),
            },
        )
        .await?;
        Ok(())
    }

    /// Starts an upload in parts of 1 byte up to the configured multipart limit. The whole size
    /// counts against the quota at once, and a person may have 20 uploads open. Calling it again
    /// after an error is safe: a failed start keeps nothing.
    pub async fn start_multipart(
        &self,
        caller: &Caller,
        input: NewMultipartUpload,
    ) -> Result<MultipartUpload, BlobError> {
        let input = validate(input, self.large_files.multipart_max_size_bytes)?;
        let blob_id = Uuid::now_v7();
        let key = final_key(caller.org_id, blob_id, Uuid::now_v7());
        self.insert_pending_multipart(caller, blob_id, &input)
            .await?;

        let storage_type = mime_policy::storage_content_type(&input.content_type);
        let disposition = content_disposition(&input.filename);
        let created = tokio::time::timeout(
            self.config.timeout,
            self.store
                .create_multipart(&key, storage_type, &disposition),
        )
        .await;
        let upload_id = match created {
            Ok(Ok(upload_id)) => upload_id,
            Ok(Err(err)) => {
                self.drop_unstarted(caller, blob_id, None).await;
                return Err(BlobError::Upstream(err.to_string()));
            }
            Err(_elapsed) => {
                self.drop_unstarted(caller, blob_id, None).await;
                return Err(BlobError::Upstream(
                    "creating the multipart upload timed out".to_owned(),
                ));
            }
        };

        let size = u64::try_from(input.size_bytes)
            .map_err(|_| BlobError::Internal("negative upload size".to_owned()))?;
        match self
            .insert_upload_row(caller, blob_id, &key, &upload_id, size)
            .await
        {
            Ok(upload) => Ok(upload),
            Err(err) => {
                self.recover_start(caller, blob_id, &key, &upload_id, err)
                    .await
            }
        }
    }

    async fn insert_pending_multipart(
        &self,
        caller: &Caller,
        blob_id: Uuid,
        input: &NewMultipartUpload,
    ) -> Result<(), BlobError> {
        let ttl_secs = MULTIPART_UPLOAD_TTL.as_secs_f64();
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        sqlx::query(
            "INSERT INTO blobs \
             (id, org_id, size, content_type, filename, uploaded_by, status, upload_kind, \
              expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6, 'pending', 'multipart', \
              now() + $7 * interval '1 second')",
        )
        .bind(blob_id)
        .bind(caller.org_id)
        .bind(input.size_bytes)
        .bind(&input.content_type)
        .bind(&input.filename)
        .bind(caller.user_id)
        .bind(ttl_secs)
        .execute(&mut *tx)
        .await?;
        self.quota_guard
            .reserve(
                &mut tx,
                caller.org_id,
                blob_id,
                input.size_bytes,
                MULTIPART_UPLOAD_TTL,
            )
            .await?;
        // Counted after `reserve` has locked the organization's storage row: many starts at once
        // would otherwise all count the same uploads.
        let open: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM blobs b \
             LEFT JOIN blob_multipart_uploads u ON u.org_id = b.org_id AND u.blob_id = b.id \
             WHERE b.org_id = $1 AND b.uploaded_by = $2 AND b.id <> $3 \
               AND b.upload_kind = 'multipart' AND b.status = 'pending' AND b.expires_at > now() \
               AND (u.state IS NULL OR u.state = 'open')",
        )
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(blob_id)
        .fetch_one(&mut *tx)
        .await?;
        if open >= MAX_OPEN_UPLOADS {
            return Err(BlobError::TooManyUploads);
        }
        self.record_new_blob(
            &mut tx,
            caller,
            blob_id,
            &input.filename,
            &input.content_type,
            input.size_bytes,
        )
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn insert_upload_row(
        &self,
        caller: &Caller,
        blob_id: Uuid,
        key: &str,
        upload_id: &str,
        size: u64,
    ) -> Result<MultipartUpload, BlobError> {
        let mut tx: Transaction<'static, Postgres> = achilles_db::begin_request(&self.pool).await?;
        lock_organization(&mut tx, caller.org_id).await?;
        // The lock makes `started_upload` wait until this transaction has ended.
        sqlx::query("SELECT 1 FROM blobs WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE")
            .bind(caller.org_id)
            .bind(blob_id)
            .execute(&mut *tx)
            .await?;
        let part_size = i64::try_from(PART_SIZE)
            .map_err(|_| BlobError::Internal("part size overflow".to_owned()))?;
        let parts = i32::try_from(part_count(size))
            .map_err(|_| BlobError::Internal("part count overflow".to_owned()))?;
        sqlx::query(
            "INSERT INTO blob_multipart_uploads \
             (org_id, blob_id, created_by, storage_key, upload_id, part_size_bytes, \
              expected_parts, state, expires_at) \
             SELECT org_id, id, uploaded_by, $3, $4, $5, $6, 'open', expires_at FROM blobs \
             WHERE org_id = $1 AND id = $2 AND status = 'pending' AND upload_kind = 'multipart'",
        )
        .bind(caller.org_id)
        .bind(blob_id)
        .bind(key)
        .bind(upload_id)
        .bind(part_size)
        .bind(parts)
        .execute(&mut *tx)
        .await?;
        let row = load_upload(&mut *tx, caller.org_id, blob_id)
            .await?
            .ok_or_else(|| BlobError::Internal("the new blob is gone".to_owned()))?;
        let commit_result = match &self.commit_seam {
            Some(seam) => seam(tx).await,
            None => tx.commit().await,
        };
        commit_result?;
        Ok(row.upload)
    }

    /// After the second transaction failed. The commit may have landed all the same, so the row
    /// is read again before anything is taken back.
    async fn recover_start(
        &self,
        caller: &Caller,
        blob_id: Uuid,
        key: &str,
        upload_id: &str,
        err: BlobError,
    ) -> Result<MultipartUpload, BlobError> {
        match self.started_upload(caller.org_id, blob_id).await {
            Ok(Some(upload)) => Ok(upload),
            Ok(None) => {
                let limit = self.config.timeout.min(BEST_EFFORT_DELETE_CAP);
                abort_in_store(self.store.as_ref(), limit, key, upload_id).await;
                self.drop_unstarted(caller, blob_id, Some((key, upload_id)))
                    .await;
                Err(err)
            }
            Err(unread) => {
                tracing::warn!(
                    %blob_id,
                    error = %unread,
                    "multipart start outcome unknown; keeping the upload until it expires"
                );
                Err(err)
            }
        }
    }

    /// The upload of `blob_id`, read once the transaction that may still be writing it has ended.
    async fn started_upload(
        &self,
        org_id: Uuid,
        blob_id: Uuid,
    ) -> Result<Option<MultipartUpload>, BlobError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        sqlx::query("SELECT 1 FROM blobs WHERE org_id = $1 AND id = $2 FOR SHARE")
            .bind(org_id)
            .bind(blob_id)
            .execute(&mut *tx)
            .await?;
        // Dropping tx rolls this read transaction back, releasing the share lock.
        let row = load_upload(&mut *tx, org_id, blob_id).await?;
        Ok(row.map(|row| row.upload))
    }

    /// Takes back a start that got no upload row: reservation, blob and tuples, and the key of
    /// the S3 upload when there is one. Best effort: the expiry pass removes what is left.
    async fn drop_unstarted(&self, caller: &Caller, blob_id: Uuid, queue: Option<(&str, &str)>) {
        let removed = match caller.actor() {
            Ok(actor) => {
                let how = Rowless {
                    actor,
                    request_id: caller.request_id.clone(),
                    reason: "upload_start_failed",
                    queue,
                    created_before: None,
                };
                let guard = self.quota_guard.as_ref();
                remove_rowless_upload(&self.pool, guard, caller.org_id, blob_id, how).await
            }
            Err(err) => Err(err),
        };
        match removed {
            Ok(Removed::Done | Removed::Left) => {}
            Ok(Removed::Referenced) => {
                tracing::warn!(%blob_id, "an unstarted upload is referenced; keeping it");
            }
            Err(err) => {
                tracing::warn!(%blob_id, error = %err, "removing an unstarted upload failed");
            }
        }
    }
}

fn validate(input: NewMultipartUpload, max_bytes: u64) -> Result<NewMultipartUpload, BlobError> {
    let mut errors = Vec::new();
    let filename = validate_filename(&input.filename)
        .map_err(|err| errors.push(err))
        .ok();
    let content_type = validate_content_type(&input.content_type)
        .map_err(|err| errors.push(err))
        .ok();
    if input.size_bytes < 1 {
        errors.push(field_error(
            "/sizeBytes",
            "out_of_range",
            "Must be at least 1 byte.",
        ));
    }
    let (Some(filename), Some(content_type), true) = (filename, content_type, errors.is_empty())
    else {
        return Err(BlobError::Invalid(errors));
    };
    if u64::try_from(input.size_bytes).unwrap_or(0) > max_bytes {
        return Err(BlobError::TooLarge);
    }
    Ok(NewMultipartUpload {
        filename,
        content_type,
        size_bytes: input.size_bytes,
    })
}
