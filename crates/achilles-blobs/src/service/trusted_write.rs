//! Trusted server-side writes: a blob the server itself stores, such as seed-dev's room photos.
//! A child of `service`, so it reaches the service's private helpers without widening them.

use super::*;
use crate::orphan_keys::enqueue_orphan_key;

/// Long enough for a commit whose answer was lost to reach the database, and for a write that
/// failed or timed out to arrive in the store.
const ORPHAN_DRAIN_DELAY: Duration = Duration::from_secs(3600);

/// Which of the three writes this is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ReadyWrite {
    /// Reserves nothing. An id that a ready blob has is answered with that blob.
    Trusted,
    /// Like `Trusted`, and reserves the size.
    Reserved,
    /// Reserves the size. An id that any blob has is a conflict.
    New,
}

impl BlobService {
    /// Stores `bytes` as a ready blob under `id`, for trusted server-side writes such as seed-dev.
    /// The declared type must match the type the bytes announce, or the call is `invalid_request`.
    /// A raster image whose header is unreadable or over the embedded cap is refused as well.
    /// The bytes go to a new final key first. The row then goes in as `ready`, with the type the
    /// first bytes announce, owner and viewer tuples for `caller`, and a `blob.uploaded` audit row,
    /// all in one transaction. An existing ready blob with this id is returned without a write, and
    /// an existing blob in any other state is a conflict.
    pub async fn create_ready(
        &self,
        caller: &Caller,
        id: Uuid,
        filename: &str,
        content_type: &str,
        bytes: Bytes,
    ) -> Result<Blob, BlobError> {
        let write = ReadyWrite::Trusted;
        self.create_ready_inner(caller, id, filename, content_type, bytes, write)
            .await
    }

    /// Like [`BlobService::create_ready`], but reserves the blob's size against the organization
    /// quota for one hour in the same transaction as the insert. The bytes go to S3 first with no
    /// database connection held; on a reserve or database error the transaction rolls back, the
    /// object is deleted, or left to the orphan drain when that fails, and the error is returned.
    pub async fn create_ready_with_quota(
        &self,
        caller: &Caller,
        id: Uuid,
        filename: &str,
        content_type: &str,
        bytes: Bytes,
    ) -> Result<Blob, BlobError> {
        let write = ReadyWrite::Reserved;
        self.create_ready_inner(caller, id, filename, content_type, bytes, write)
            .await
    }

    /// Like [`BlobService::create_ready_with_quota`], but the id must be unused: a blob that has
    /// it, in any state, organization or owner, is a conflict and stays as it is. `Ok` means that
    /// this call stored the blob.
    pub async fn create_new_ready_with_quota(
        &self,
        caller: &Caller,
        id: Uuid,
        filename: &str,
        content_type: &str,
        bytes: Bytes,
    ) -> Result<Blob, BlobError> {
        let write = ReadyWrite::New;
        self.create_ready_inner(caller, id, filename, content_type, bytes, write)
            .await
    }

    async fn create_ready_inner(
        &self,
        caller: &Caller,
        id: Uuid,
        filename: &str,
        content_type: &str,
        bytes: Bytes,
        write: ReadyWrite,
    ) -> Result<Blob, BlobError> {
        let org = caller.org()?;
        let subject = caller.subject()?;
        let actor = caller.actor()?;
        let audit_ctx = caller.audit_context()?;

        match self.load_row(caller.org_id, id).await {
            Ok(row) if write != ReadyWrite::New && row.status == BlobStatus::Ready => {
                return row.into_blob();
            }
            Ok(_) => return Err(BlobError::Conflict),
            Err(BlobError::NotFound) => {}
            Err(err) => return Err(err),
        }

        let size_bytes = i64::try_from(bytes.len()).map_err(|_| BlobError::TooLarge)?;
        let sha256: [u8; 32] = Sha256::digest(&bytes).into();
        let validated = validation::validate_new_blob(
            NewBlob {
                filename: filename.to_owned(),
                content_type: content_type.to_owned(),
                size_bytes,
                sha256: hex::encode(sha256),
            },
            self.config.max_size_bytes,
        )?;
        let detected_type = sniff::detect_upload(&bytes);
        // The declared type must be the type the bytes announce, checked before anything is stored.
        if detected_type != Some(validated.content_type.as_str()) {
            return Err(BlobError::Invalid(vec![validation::field_error(
                "/contentType",
                "invalid_format",
                "Must match the file contents.",
            )]));
        }
        if detected_type.is_some_and(|kind| kind.starts_with("image/"))
            && !image_dims::within_cap(&bytes, image_dims::EMBEDDED_IMAGE_MAX_PX)
        {
            return Err(BlobError::Invalid(vec![validation::field_error(
                "/bytes",
                "invalid_format",
                "Image is larger than 16384 x 16384 pixels or its header is unreadable.",
            )]));
        }
        let storage_type = mime_policy::storage_content_type(&validated.content_type);
        let upload_ttl_secs = i64::try_from(self.config.upload_ttl.as_secs())
            .map_err(|_| BlobError::Internal("upload ttl overflow".to_owned()))?;

        // Checked before the upload, so a refused id never leaves an object behind.
        let blob_ref = blob_object_ref(id)?;
        let owner_rel = Relation::new("owner").map_err(BlobError::from)?;
        let viewer_rel = Relation::new("viewer").map_err(BlobError::from)?;

        let key = final_key(caller.org_id, id, Uuid::now_v7());
        match tokio::time::timeout(
            self.config.timeout,
            self.store.put(&key, bytes, storage_type),
        )
        .await
        {
            Ok(Ok(())) => {}
            // The object may still arrive, so its key is queued rather than deleted now.
            Ok(Err(err)) => {
                self.queue_or_warn(&key).await;
                return Err(BlobError::Upstream(err.to_string()));
            }
            Err(_elapsed) => {
                self.queue_or_warn(&key).await;
                return Err(BlobError::Timeout);
            }
        }

        let mut tx = match achilles_db::begin_request(&self.pool).await {
            Ok(tx) => tx,
            Err(err) => {
                self.discard_object(&key).await;
                return Err(err.into());
            }
        };
        let inserted = sqlx::query(
            "INSERT INTO blobs \
             (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
              detected_type, uploaded_at, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'ready', $8, $9, now(), \
              now() + ($10 * interval '1 second')) \
             ON CONFLICT (id) DO NOTHING \
             RETURNING id, filename, content_type, size, sha256, status, upload_kind, \
             storage_key, detected_type, \
               trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms, \
               trunc(extract(epoch FROM uploaded_at) * 1000)::bigint AS uploaded_at_ms, \
               trunc(extract(epoch FROM expires_at) * 1000)::bigint AS expires_at_ms, \
               false AS is_expired",
        )
        .bind(id)
        .bind(caller.org_id)
        .bind(sha256.as_slice())
        .bind(size_bytes)
        .bind(&validated.content_type)
        .bind(&validated.filename)
        .bind(caller.user_id)
        .bind(&key)
        .bind(detected_type)
        .bind(upload_ttl_secs)
        .fetch_optional(&mut *tx)
        .await;

        let inserted = match inserted {
            Ok(row) => row,
            Err(err) => {
                drop(tx);
                self.discard_object(&key).await;
                return Err(BlobError::from(err));
            }
        };
        let Some(row) = inserted else {
            // A row with this id appeared after the lookup: keep its state, drop this copy.
            drop(tx);
            self.discard_object(&key).await;
            if write == ReadyWrite::New {
                return Err(BlobError::Conflict);
            }
            let raced = self.load_row(caller.org_id, id).await?;
            if raced.status != BlobStatus::Ready {
                return Err(BlobError::Conflict);
            }
            return raced.into_blob();
        };
        let stored = match row_to_stored(&row) {
            Ok(stored) => stored,
            Err(err) => {
                drop(tx);
                self.discard_object(&key).await;
                return Err(err);
            }
        };

        if write != ReadyWrite::Trusted {
            let reserved = self
                .quota_guard
                .reserve(
                    &mut tx,
                    caller.org_id,
                    id,
                    size_bytes,
                    Duration::from_secs(3600),
                )
                .await;
            if let Err(err) = reserved {
                drop(tx);
                self.discard_object(&key).await;
                return Err(err);
            }
        }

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
        let tuples_written = PgTupleWriter::write(&mut tx, org, &audit_ctx, &tuples)
            .await
            .map_err(BlobError::from);
        let audited = match tuples_written {
            Ok(()) => achilles_audit::record(
                &mut tx,
                &AuditEvent {
                    org_id: Some(caller.org_id),
                    actor,
                    request_id: caller.request_id.clone(),
                    action: "blob.uploaded".to_owned(),
                    object_type: Some("blob".to_owned()),
                    object_id: Some(id),
                    outcome: Outcome::Succeeded,
                    metadata: json!({
                        "storageKey": key,
                        "sizeBytes": stored.size_bytes,
                    }),
                },
            )
            .await
            .map_err(BlobError::from),
            Err(err) => Err(err),
        };
        if let Err(err) = audited {
            drop(tx);
            self.discard_object(&key).await;
            return Err(err);
        }
        // The commit may have reached the database although its answer is lost, so the object is
        // not deleted here: the orphan drain deletes it only when no row names it.
        if let Err(err) = self.commit_through_seam(tx).await {
            self.queue_or_warn(&key).await;
            return Err(BlobError::from(err));
        }
        stored.into_blob()
    }

    /// Removes the object of this call, which no row will name.
    async fn discard_object(&self, key: &str) {
        if !self.best_effort_delete(key).await {
            self.queue_or_warn(key).await;
        }
    }

    async fn queue_or_warn(&self, key: &str) {
        if let Err(error) = self.queue_orphan_key(key).await {
            tracing::warn!(key, %error, "queueing a stored object failed");
        }
    }

    async fn queue_orphan_key(&self, key: &str) -> Result<(), BlobError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        enqueue_orphan_key(&mut tx, key, None, ORPHAN_DRAIN_DELAY).await?;
        tx.commit().await?;
        Ok(())
    }
}
