//! Blob storage service: creation, S3 verification on complete, metadata read, and download URLs.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_audit::{Actor, ActorType, AuditContext, AuditEvent, Outcome};
use achilles_core::request_id::RequestId;
use achilles_core::s3_config::{LargeFileConfig, S3Config};
use achilles_core::time::format_epoch_ms;
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermError, PermissionService, PgTupleWriter, Relation, Subject,
    SubjectType, Tuple, TupleSubject,
};
use base64ct::{Base64, Encoding};
use bytes::Bytes;
use serde_json::json;
use sha2_011::{Digest, Sha256};
use sqlx::{PgPool, Row};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::error::BlobError;
use crate::guards::{BlobQuotaGuard, BlobScanHook, NoQuota, NoScan};
use crate::image_dims;
use crate::mime_policy;
use crate::rate_limit::ExportLimiter;
use crate::sigv4::{self, Credentials};
use crate::sniff;
use crate::store::{BoxFuture, ObjectStore, StoreError};
use crate::validation::{self, ContentDisposition, content_disposition, content_disposition_for};

#[path = "service/complete_work.rs"]
mod complete_work;
#[path = "service/download.rs"]
mod download;
#[path = "service/exports.rs"]
mod exports;
#[path = "service/quota_create.rs"]
mod quota_create;
#[path = "service/raster.rs"]
mod raster;
#[path = "service/server_object.rs"]
mod server_object;
#[path = "service/trusted_write.rs"]
mod trusted_write;

pub use download::DownloadOptions;
pub use exports::{EXPORT_DOWNLOAD_TTL, ExportObject, export_key};
pub use raster::{RasterImage, is_raster_type};
pub(crate) use server_object::egress_key_lock_name;
pub use server_object::{
    MAX_SERVER_OBJECT_BYTES, NewServerObject, SERVER_OBJECT_FRAME_IDLE_TIMEOUT,
    SERVER_OBJECT_STREAM_TIMEOUT, VerifiedServerObject,
};

const BEST_EFFORT_DELETE_CAP: Duration = Duration::from_secs(2);

/// Authenticated principal invoking [`BlobService`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Caller {
    pub org_id: Uuid,
    pub user_id: Uuid,
    pub is_guest: bool,
    pub request_id: Option<RequestId>,
}

impl Caller {
    fn org(&self) -> Result<OrgId, BlobError> {
        OrgId::new(self.org_id).map_err(BlobError::from)
    }

    fn subject(&self) -> Result<Subject, BlobError> {
        let kind = if self.is_guest {
            SubjectType::Guest
        } else {
            SubjectType::User
        };
        Subject::new(kind, self.user_id).map_err(BlobError::from)
    }

    fn actor(&self) -> Result<Actor, BlobError> {
        let kind = if self.is_guest {
            ActorType::Guest
        } else {
            ActorType::User
        };
        Actor::new(kind, self.user_id).map_err(BlobError::from)
    }

    fn audit_context(&self) -> Result<AuditContext, BlobError> {
        Ok(AuditContext {
            actor: self.actor()?,
            request_id: self.request_id.clone(),
        })
    }
}

/// Unvalidated input to [`BlobService::create`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewBlob {
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub sha256: String,
}

/// Lifecycle status of a blob record.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlobStatus {
    Pending,
    Ready,
}

impl BlobStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Ready => "ready",
        }
    }

    fn parse(raw: &str) -> Result<Self, BlobError> {
        match raw {
            "pending" => Ok(Self::Pending),
            "ready" => Ok(Self::Ready),
            other => Err(BlobError::Internal(format!("unknown blob status: {other}"))),
        }
    }
}

/// Public representation of a blob with UTC millisecond-precision timestamps.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Blob {
    pub id: Uuid,
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub sha256: String,
    pub status: BlobStatus,
    pub created_at: String,
    pub uploaded_at: Option<String>,
    pub expires_at: String,
}

/// Presigned PUT URL and exact headers the client must send to S3.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadTarget {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub expires_at: String,
}

/// Result of [`BlobService::create`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreatedBlob {
    pub blob: Blob,
    pub upload: UploadTarget,
}

/// Metadata of a blob plus the media type its first bytes announced on complete.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OwnedBlob {
    pub blob: Blob,
    /// `None` for blobs completed before detection existed and for bytes no rule recognises.
    pub detected_type: Option<String>,
}

/// Presigned GET URL for downloading a ready blob.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DownloadTarget {
    pub url: String,
    pub expires_at: String,
}

/// Result of [`BlobService::download`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BlobDownload {
    pub blob: Blob,
    pub download: DownloadTarget,
}

/// Coordinates PostgreSQL metadata, ReBAC permissions, audit events, and S3 object operations.
pub struct BlobService {
    pool: PgPool,
    perm: Arc<dyn PermissionService>,
    store: Arc<dyn ObjectStore>,
    config: S3Config,
    large_files: LargeFileConfig,
    creds: Credentials,
    outbox_wake: Option<Arc<Notify>>,
    server_object_timeout: Duration,
    server_object_frame_idle_timeout: Duration,
    quota_guard: Arc<dyn BlobQuotaGuard>,
    scan_hook: Arc<dyn BlobScanHook>,
    export_limiter: Arc<ExportLimiter>,
    commit_seam: Option<CommitSeam>,
}

/// Test seam around the completion transaction's commit: replaces `tx.commit()` so a
/// test can lose the commit response while the transaction settles late (or rolls back).
#[doc(hidden)]
pub type CommitSeam = Arc<
    dyn Fn(
            sqlx::Transaction<'static, sqlx::Postgres>,
        ) -> BoxFuture<'static, Result<(), sqlx::Error>>
        + Send
        + Sync,
>;

impl std::fmt::Debug for BlobService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BlobService")
            .field("config", &self.config)
            .field("server_object_timeout", &self.server_object_timeout)
            .field(
                "server_object_frame_idle_timeout",
                &self.server_object_frame_idle_timeout,
            )
            .finish_non_exhaustive()
    }
}

impl BlobService {
    /// Creates a new [`BlobService`].
    #[must_use]
    pub fn new(
        pool: PgPool,
        perm: Arc<dyn PermissionService>,
        store: Arc<dyn ObjectStore>,
        config: S3Config,
    ) -> Self {
        let creds = Credentials {
            access_key_id: config.access_key_id.clone(),
            secret_access_key: config.secret_access_key.clone(),
            region: config.region.clone(),
        };
        Self {
            pool,
            perm,
            store,
            config,
            large_files: LargeFileConfig::default(),
            creds,
            outbox_wake: None,
            server_object_timeout: SERVER_OBJECT_STREAM_TIMEOUT,
            server_object_frame_idle_timeout: SERVER_OBJECT_FRAME_IDLE_TIMEOUT,
            quota_guard: Arc::new(NoQuota),
            scan_hook: Arc::new(NoScan),
            export_limiter: Arc::new(ExportLimiter::new()),
            commit_seam: None,
        }
    }

    /// Replaces the default large-file settings.
    #[must_use]
    pub fn with_large_files(mut self, large_files: LargeFileConfig) -> Self {
        self.large_files = large_files;
        self
    }

    /// Installs the commit seam used by the commit-outcome tests. Hidden: production
    /// wiring never sets it, and the real commit runs when it is absent.
    #[doc(hidden)]
    #[must_use]
    pub fn with_commit_seam_for_test(mut self, seam: CommitSeam) -> Self {
        self.commit_seam = Some(seam);
        self
    }

    /// Binds the shared outbox dispatcher wake, notified after a commit that deleted tuples.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    /// Overrides the total streaming timeout used by [`BlobService::verify_server_object`].
    #[must_use]
    pub fn with_server_object_timeout(mut self, timeout: Duration) -> Self {
        self.server_object_timeout = timeout;
        self
    }

    /// Overrides the per-frame idle timeout used by [`BlobService::verify_server_object`].
    #[must_use]
    pub fn with_server_object_frame_idle_timeout(mut self, timeout: Duration) -> Self {
        self.server_object_frame_idle_timeout = timeout;
        self
    }

    /// Sets the [`BlobQuotaGuard`] called by the quota-aware writes and by upload teardown.
    #[must_use]
    pub fn with_quota_guard(mut self, guard: Arc<dyn BlobQuotaGuard>) -> Self {
        self.quota_guard = guard;
        self
    }

    /// Sets the [`BlobScanHook`] run on `complete` after verification, before the blob is ready.
    #[must_use]
    pub fn with_scan_hook(mut self, scan_hook: Arc<dyn BlobScanHook>) -> Self {
        self.scan_hook = scan_hook;
        self
    }

    /// Validates `input`, inserts a pending blob with owner/viewer tuples and `blob.created` audit
    /// row atomically, and returns a presigned PUT URL targeting the staging key.
    pub async fn create(&self, caller: &Caller, input: NewBlob) -> Result<CreatedBlob, BlobError> {
        self.create_inner(caller, input, false).await
    }

    async fn create_inner(
        &self,
        caller: &Caller,
        input: NewBlob,
        reserve_quota: bool,
    ) -> Result<CreatedBlob, BlobError> {
        let validated = validation::validate_new_blob(input, self.config.max_size_bytes)?;
        let org = caller.org()?;
        let subject = caller.subject()?;
        let actor = caller.actor()?;
        let audit_ctx = caller.audit_context()?;

        let blob_id = Uuid::now_v7();
        let upload_ttl_secs = i64::try_from(self.config.upload_ttl.as_secs())
            .map_err(|_| BlobError::Internal("upload ttl overflow".to_owned()))?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let row = sqlx::query(
            "INSERT INTO blobs \
             (id, org_id, sha256, size, content_type, filename, uploaded_by, status, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', now() + ($8 * interval '1 second')) \
             RETURNING id, filename, content_type, size, sha256, status, storage_key, detected_type, \
               trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms, \
               trunc(extract(epoch FROM uploaded_at) * 1000)::bigint AS uploaded_at_ms, \
               trunc(extract(epoch FROM expires_at) * 1000)::bigint AS expires_at_ms, \
               trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms, \
               false AS is_expired",
        )
        .bind(blob_id)
        .bind(caller.org_id)
        .bind(validated.sha256_bytes.as_slice())
        .bind(validated.size_bytes)
        .bind(&validated.content_type)
        .bind(&validated.filename)
        .bind(caller.user_id)
        .bind(upload_ttl_secs)
        .fetch_one(&mut *tx)
        .await?;

        let (stored, now_ms) = row_to_stored_and_now(&row)?;

        if reserve_quota {
            self.quota_guard
                .reserve(
                    &mut tx,
                    caller.org_id,
                    blob_id,
                    validated.size_bytes,
                    self.config.upload_ttl,
                )
                .await?;
        }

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
        PgTupleWriter::write(&mut tx, org, &audit_ctx, &tuples).await?;

        achilles_audit::record(
            &mut tx,
            &AuditEvent {
                org_id: Some(caller.org_id),
                actor,
                request_id: caller.request_id.clone(),
                action: "blob.created".to_owned(),
                object_type: Some("blob".to_owned()),
                object_id: Some(blob_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "filename": validated.filename,
                    "contentType": validated.content_type,
                    "sizeBytes": validated.size_bytes,
                }),
            },
        )
        .await?;

        tx.commit().await?;

        let disposition = content_disposition(&validated.filename);
        let storage_type = mime_policy::storage_content_type(&validated.content_type);
        let checksum_b64 = Base64::encode_string(&validated.sha256_bytes);
        let size_str = validated.size_bytes.to_string();
        let path = self.s3_path(&staging_key(caller.org_id, blob_id));

        let url = sigv4::presign_url(
            &self.creds,
            &sigv4::Request {
                method: "PUT",
                endpoint: &self.config.public_endpoint,
                path: &path,
                query: &[],
                headers: &[
                    ("content-type", storage_type),
                    ("content-disposition", &disposition),
                    ("content-length", &size_str),
                    ("x-amz-checksum-sha256", &checksum_b64),
                ],
            },
            self.config.upload_ttl,
            system_time_from_epoch_ms(now_ms),
        );

        let blob = stored.into_blob()?;
        let expires_at = blob.expires_at.clone();
        let headers = vec![
            ("Content-Type".to_owned(), storage_type.to_owned()),
            ("Content-Disposition".to_owned(), disposition),
            ("x-amz-checksum-sha256".to_owned(), checksum_b64),
        ];

        Ok(CreatedBlob {
            blob,
            upload: UploadTarget {
                url,
                headers,
                expires_at,
            },
        })
    }

    /// Verifies the staged upload in S3, copies it to an immutable final key, streams and verifies
    /// bytes/hash/headers, and transitions the blob to `ready`.
    pub async fn complete(&self, caller: &Caller, id: Uuid) -> Result<Blob, BlobError> {
        let org = caller.org()?;
        let subject = caller.subject()?;
        let actor = caller.actor()?;
        let owner_rel = Relation::new("owner").map_err(BlobError::from)?;

        let row = self.load_row(caller.org_id, id).await?;
        // Built after the lookup: a nil id finds no row and is 404, never an invalid-input 500.
        let blob_ref = blob_object_ref(id)?;
        achilles_perm::require(self.perm.as_ref(), org, &subject, &owner_rel, &blob_ref).await?;

        if row.status == BlobStatus::Ready {
            return row.into_blob();
        }
        if row.is_expired {
            return Err(BlobError::Conflict);
        }

        let staging = staging_key(caller.org_id, id);
        let attempt_id = Uuid::now_v7();
        let final_key = final_key(caller.org_id, id, attempt_id);
        let expected = ExpectedObject {
            size: u64::try_from(row.size_bytes)
                .map_err(|_| BlobError::Internal("negative blob size in database".to_owned()))?,
            sha256: row.sha256_bytes,
            content_type: mime_policy::storage_content_type(&row.content_type).to_owned(),
            disposition: content_disposition(&row.filename),
        };

        let copy_done = AtomicBool::new(false);
        let work = self.complete_work(
            caller, actor, id, &staging, &final_key, &expected, &copy_done,
        );
        // A panic after the copy must not strand the final object: remove this attempt's
        // key unless the row names it, then surface the panic as an internal error. The
        // future is dropped after the panicking poll, so no half-used state survives.
        match achilles_db::outbox::CatchUnwind::wrap(work).await {
            Ok(result) => result,
            Err(_panicked) => {
                self.delete_final_unless_named(caller.org_id, id, &final_key)
                    .await;
                Err(BlobError::Internal("blob completion panicked".to_owned()))
            }
        }
    }

    /// Reads blob metadata if it belongs to `caller.org_id` and `caller` holds `viewer`.
    pub async fn get(&self, caller: &Caller, id: Uuid) -> Result<Blob, BlobError> {
        let org = caller.org()?;
        let subject = caller.subject()?;
        let viewer_rel = Relation::new("viewer").map_err(BlobError::from)?;

        let row = self.load_row(caller.org_id, id).await?;
        // Built after the lookup: a nil id finds no row and is 404, never an invalid-input 500.
        let blob_ref = blob_object_ref(id)?;
        achilles_perm::require(self.perm.as_ref(), org, &subject, &viewer_rel, &blob_ref).await?;
        row.into_blob()
    }

    /// Reads blob metadata and its sniffed media type for `caller`, who must hold `owner` on the
    /// blob. Another org, a missing blob and a blob `caller` does not own are all `NotFound`.
    pub async fn get_owned(&self, caller: &Caller, id: Uuid) -> Result<OwnedBlob, BlobError> {
        let org = caller.org()?;
        let subject = caller.subject()?;
        let owner_rel = Relation::new("owner").map_err(BlobError::from)?;

        let row = self.load_row(caller.org_id, id).await?;
        // Built after the lookup: a nil id finds no row and is 404, never an invalid-input 500.
        let blob_ref = blob_object_ref(id)?;
        achilles_perm::require(self.perm.as_ref(), org, &subject, &owner_rel, &blob_ref)
            .await
            .map_err(|err| match err {
                PermError::Denied => BlobError::NotFound,
                other => BlobError::from(other),
            })?;

        let detected_type = row.detected_type.clone();
        Ok(OwnedBlob {
            blob: row.into_blob()?,
            detected_type,
        })
    }

    /// Cancels an upload owned by `caller`. A `pending` blob loses its row and tuples in the
    /// transaction and its staged object best-effort after commit. A `ready` blob nothing
    /// references is not deleted here: the transaction releases its reservation once (the space
    /// is back at once) and schedules `blob.reclaim`, which deletes the row and object one hour
    /// later; a repeat cancel is the same success and writes nothing (no second job, no
    /// second audit row) while a reclaim for the blob already waits, whoever scheduled it. A
    /// `ready` blob anything references is `Conflict` and nothing changes. Locks run in the
    /// canonical order
    /// (`workspace_org_storage`, then `workspace_upload_reservations`, then `blobs`), and the
    /// status is judged under the blob row lock, so a concurrent attach or completion commits
    /// first or waits: exactly one of them takes effect on the row.
    pub async fn cancel(&self, caller: &Caller, id: Uuid) -> Result<(), BlobError> {
        let org = caller.org()?;
        let subject = caller.subject()?;
        let actor = caller.actor()?;
        let audit_ctx = caller.audit_context()?;
        let owner_rel = Relation::new("owner").map_err(BlobError::from)?;
        let viewer_rel = Relation::new("viewer").map_err(BlobError::from)?;

        // Existence and ownership first, as before: another org and an unknown id are 404, a
        // same-org caller without the owner tuple is 403, under either branch below.
        self.load_row(caller.org_id, id).await?;
        // Built after the lookup: a nil id finds no row and is 404, never an invalid-input 500.
        let blob_ref = blob_object_ref(id)?;
        achilles_perm::require(self.perm.as_ref(), org, &subject, &owner_rel, &blob_ref).await?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        self.quota_guard
            .lock_org_storage(&mut tx, caller.org_id)
            .await?;
        self.quota_guard.release(&mut tx, caller.org_id, id).await?;

        let locked: Option<(String, Option<Uuid>)> = sqlx::query_as(
            "SELECT status, uploaded_by FROM blobs WHERE org_id = $1 AND id = $2 FOR UPDATE",
        )
        .bind(caller.org_id)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((status, uploaded_by)) = locked else {
            // A concurrent pending cancel deleted the row first; cancelling it again is 404,
            // exactly as a pending cancel has always answered.
            return Err(BlobError::NotFound);
        };

        let was_pending = status == "pending";
        let mut write_audit = true;
        if was_pending {
            let deleted = sqlx::query_scalar::<_, Uuid>(
                "DELETE FROM blobs WHERE id = $1 AND org_id = $2 AND status = 'pending' RETURNING id",
            )
            .bind(id)
            .bind(caller.org_id)
            .fetch_optional(&mut *tx)
            .await?;
            if deleted.is_none() {
                return Err(BlobError::NotFound);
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
            PgTupleWriter::delete(&mut tx, org, &audit_ctx, &tuples).await?;
        } else {
            // The uploader check again under the lock, on the column attach judges by: another
            // person's blob reads as unknown here too.
            if uploaded_by != Some(caller.user_id) {
                return Err(BlobError::NotFound);
            }
            if crate::reclaim::blob_still_referenced(&mut tx, caller.org_id, id).await? {
                return Err(BlobError::Conflict);
            }
            // Under the blob row lock, so a concurrent first cancel has already committed its
            // job when this read runs. A waiting reclaim owns the grace period; a repeat
            // cancel writes no second job and no second audit row.
            if crate::reclaim::blob_reclaim_waiting(&mut tx, caller.org_id, id).await? {
                write_audit = false;
            } else {
                crate::reclaim::schedule_cancelled_blob_reclaim(&mut tx, caller.org_id, id).await?;
            }
        }

        if write_audit {
            achilles_audit::record(
                &mut tx,
                &AuditEvent {
                    org_id: Some(caller.org_id),
                    actor,
                    request_id: caller.request_id.clone(),
                    action: "blob.cancelled".to_owned(),
                    object_type: Some("blob".to_owned()),
                    object_id: Some(id),
                    outcome: Outcome::Succeeded,
                    metadata: json!({}),
                },
            )
            .await?;
        }

        // The test seam may report a lost commit response while the transaction settles late;
        // nothing after the commit (the wake, the staging delete) may run on an unknown outcome,
        // because a rolled-back pending cancel must keep its staged object for a retry.
        let commit_result = match &self.commit_seam {
            Some(seam) => seam(tx).await,
            None => tx.commit().await,
        };
        commit_result?;
        if let Some(wake) = &self.outbox_wake {
            wake.notify_one();
        }
        if was_pending {
            self.best_effort_delete(&staging_key(caller.org_id, id))
                .await;
        }
        Ok(())
    }

    /// Issues a presigned GET URL for a ready blob after checking `viewer` and recording
    /// `blob.download_issued`.
    pub async fn download(&self, caller: &Caller, id: Uuid) -> Result<BlobDownload, BlobError> {
        let org = caller.org()?;
        let subject = caller.subject()?;
        let viewer_rel = Relation::new("viewer").map_err(BlobError::from)?;

        let row = self.load_row(caller.org_id, id).await?;
        // Built after the lookup: a nil id finds no row and is 404, never an invalid-input 500.
        let blob_ref = blob_object_ref(id)?;
        achilles_perm::require(self.perm.as_ref(), org, &subject, &viewer_rel, &blob_ref).await?;

        self.issue_download_with_options(
            caller,
            row,
            DownloadOptions {
                disposition: ContentDisposition::Attachment,
                use_detected_type: false,
                share_link_id: None,
                asset_id: None,
                filename: None,
            },
        )
        .await
    }

    /// Issues a presigned GET URL for a ready blob attached to a conversation without checking a
    /// blob permission tuple, recording `blob.download_issued` in the downloader's org.
    pub async fn download_attachment(
        &self,
        downloader: &Caller,
        blob_org_id: Uuid,
        blob_id: Uuid,
    ) -> Result<BlobDownload, BlobError> {
        let _ = downloader.org()?;
        let row = self.load_row(blob_org_id, blob_id).await?;
        self.issue_download_with_options(
            downloader,
            row,
            DownloadOptions {
                disposition: ContentDisposition::Attachment,
                use_detected_type: false,
                share_link_id: None,
                asset_id: None,
                filename: None,
            },
        )
        .await
    }

    async fn load_row(&self, org_id: Uuid, id: Uuid) -> Result<StoredBlob, BlobError> {
        let maybe_row = sqlx::query(
            "SELECT id, filename, content_type, size, sha256, status, storage_key, detected_type, \
               trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms, \
               trunc(extract(epoch FROM uploaded_at) * 1000)::bigint AS uploaded_at_ms, \
               trunc(extract(epoch FROM expires_at) * 1000)::bigint AS expires_at_ms, \
               (expires_at <= now()) AS is_expired \
             FROM blobs \
             WHERE id = $1 AND org_id = $2",
        )
        .bind(id)
        .bind(org_id)
        .fetch_optional(&self.pool)
        .await?;

        let row = maybe_row.ok_or(BlobError::NotFound)?;
        row_to_stored(&row)
    }

    async fn verify_and_copy(
        &self,
        staging: &str,
        final_key: &str,
        expected: &ExpectedObject,
        copy_done: &AtomicBool,
    ) -> VerifyOutcome {
        match self.store.head(staging).await {
            Ok(Some(len)) => {
                if len != expected.size {
                    return VerifyOutcome::Failed {
                        err: BlobError::Conflict,
                        delete_final_key: false,
                    };
                }
            }
            Ok(None) | Err(StoreError::Missing) => return VerifyOutcome::StagingMissing,
            Err(StoreError::Timeout) => {
                return VerifyOutcome::Failed {
                    err: BlobError::Timeout,
                    delete_final_key: false,
                };
            }
            Err(StoreError::Upstream(cause)) => {
                return VerifyOutcome::Failed {
                    err: BlobError::Upstream(cause),
                    delete_final_key: false,
                };
            }
            Err(err @ (StoreError::NoSuchUpload | StoreError::InvalidParts)) => {
                return VerifyOutcome::Failed {
                    err: BlobError::Upstream(err.to_string()),
                    delete_final_key: false,
                };
            }
        }

        match self.store.copy(staging, final_key).await {
            Ok(()) => copy_done.store(true, Ordering::SeqCst),
            Err(StoreError::Missing) => return VerifyOutcome::StagingMissing,
            Err(StoreError::Timeout) => {
                return VerifyOutcome::Failed {
                    err: BlobError::Timeout,
                    delete_final_key: false,
                };
            }
            Err(StoreError::Upstream(cause)) => {
                return VerifyOutcome::Failed {
                    err: BlobError::Upstream(cause),
                    delete_final_key: false,
                };
            }
            Err(err @ (StoreError::NoSuchUpload | StoreError::InvalidParts)) => {
                return VerifyOutcome::Failed {
                    err: BlobError::Upstream(err.to_string()),
                    delete_final_key: false,
                };
            }
        }

        match self.store.read_verified(final_key, expected.size).await {
            Ok(verified) => {
                let matches = verified.length == expected.size
                    && verified.sha256 == expected.sha256
                    && verified.content_type.as_deref() == Some(expected.content_type.as_str())
                    && verified.content_disposition.as_deref()
                        == Some(expected.disposition.as_str());
                if matches {
                    VerifyOutcome::Ready {
                        detected_type: sniff::detect_upload(&verified.prefix),
                    }
                } else {
                    VerifyOutcome::Failed {
                        err: BlobError::Conflict,
                        delete_final_key: true,
                    }
                }
            }
            Err(StoreError::Missing) => VerifyOutcome::Failed {
                err: BlobError::Upstream("copied final object disappeared".to_owned()),
                delete_final_key: false,
            },
            Err(StoreError::Timeout) => VerifyOutcome::Failed {
                err: BlobError::Timeout,
                delete_final_key: true,
            },
            Err(StoreError::Upstream(cause)) => VerifyOutcome::Failed {
                err: BlobError::Upstream(cause),
                delete_final_key: true,
            },
            Err(err @ (StoreError::NoSuchUpload | StoreError::InvalidParts)) => {
                VerifyOutcome::Failed {
                    err: BlobError::Upstream(err.to_string()),
                    delete_final_key: true,
                }
            }
        }
    }

    async fn best_effort_delete(&self, key: &str) {
        let limit = self.config.timeout.min(BEST_EFFORT_DELETE_CAP);
        match tokio::time::timeout(limit, self.store.delete(key)).await {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                tracing::warn!(key, error = %err, "best-effort S3 delete failed");
            }
            Err(_elapsed) => {
                tracing::warn!(key, "best-effort S3 delete timed out");
            }
        }
    }

    fn s3_path(&self, key: &str) -> String {
        format!("/{}/{}", self.config.bucket, key.trim_start_matches('/'))
    }
}

/// What the uploaded object must be, taken from its blob row.
struct ExpectedObject {
    size: u64,
    sha256: [u8; 32],
    content_type: String,
    disposition: String,
}

enum VerifyOutcome {
    Ready {
        detected_type: Option<&'static str>,
    },
    StagingMissing,
    Failed {
        err: BlobError,
        delete_final_key: bool,
    },
}

struct StoredBlob {
    id: Uuid,
    filename: String,
    content_type: String,
    size_bytes: i64,
    sha256_bytes: [u8; 32],
    status: BlobStatus,
    storage_key: Option<String>,
    detected_type: Option<String>,
    created_at_ms: i64,
    uploaded_at_ms: Option<i64>,
    expires_at_ms: i64,
    is_expired: bool,
}

impl StoredBlob {
    fn into_blob(self) -> Result<Blob, BlobError> {
        Ok(Blob {
            id: self.id,
            filename: self.filename,
            content_type: self.content_type,
            size_bytes: self.size_bytes,
            sha256: hex::encode(self.sha256_bytes),
            status: self.status,
            created_at: format_epoch_ms(self.created_at_ms),
            uploaded_at: self.uploaded_at_ms.map(format_epoch_ms),
            expires_at: format_epoch_ms(self.expires_at_ms),
        })
    }
}

fn row_to_stored(row: &sqlx::postgres::PgRow) -> Result<StoredBlob, BlobError> {
    let sha_vec: Vec<u8> = row.try_get("sha256")?;
    let sha256_bytes: [u8; 32] = sha_vec
        .try_into()
        .map_err(|_| BlobError::Internal("blob sha256 column is not 32 bytes".to_owned()))?;
    let status_str: String = row.try_get("status")?;
    let status = BlobStatus::parse(&status_str)?;

    Ok(StoredBlob {
        id: row.try_get("id")?,
        filename: row.try_get("filename")?,
        content_type: row.try_get("content_type")?,
        size_bytes: row.try_get("size")?,
        sha256_bytes,
        status,
        storage_key: row.try_get("storage_key")?,
        detected_type: row.try_get("detected_type")?,
        created_at_ms: row.try_get("created_at_ms")?,
        uploaded_at_ms: row.try_get("uploaded_at_ms")?,
        expires_at_ms: row.try_get("expires_at_ms")?,
        is_expired: row.try_get("is_expired")?,
    })
}

fn row_to_stored_and_now(row: &sqlx::postgres::PgRow) -> Result<(StoredBlob, i64), BlobError> {
    let stored = row_to_stored(row)?;
    let now_ms: i64 = row.try_get("now_ms")?;
    Ok((stored, now_ms))
}

fn blob_object_ref(id: Uuid) -> Result<ObjectRef, BlobError> {
    let obj_type = ObjectType::new("blob").map_err(BlobError::from)?;
    ObjectRef::new(obj_type, id).map_err(BlobError::from)
}

fn system_time_from_epoch_ms(epoch_ms: i64) -> SystemTime {
    let millis = u64::try_from(epoch_ms).unwrap_or(0);
    UNIX_EPOCH + Duration::from_millis(millis)
}

/// Staging key browsers upload to: `uploads/{org_id}/{id}`.
#[must_use]
pub fn staging_key(org_id: Uuid, id: Uuid) -> String {
    format!("uploads/{org_id}/{id}")
}

/// Immutable final key copied to on complete: `blobs/{org_id}/{id}/{attempt_id}`.
#[must_use]
pub fn final_key(org_id: Uuid, id: Uuid, attempt_id: Uuid) -> String {
    format!("blobs/{org_id}/{id}/{attempt_id}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_layouts_and_status_strings_match_spec() {
        let org = Uuid::from_u128(0x0193_b2c4_7a1e_7c3f_9d2a_5e8f_1b6c_4d90);
        let id = Uuid::from_u128(0x0193_b2c4_7a1e_7c3f_9d2a_5e8f_1b6c_4d91);
        let attempt = Uuid::from_u128(0x0193_b2c4_7a1e_7c3f_9d2a_5e8f_1b6c_4d92);

        assert_eq!(staging_key(org, id), format!("uploads/{org}/{id}"));
        assert_eq!(
            final_key(org, id, attempt),
            format!("blobs/{org}/{id}/{attempt}")
        );
        assert_eq!(BlobStatus::Pending.as_str(), "pending");
        assert_eq!(BlobStatus::Ready.as_str(), "ready");
    }
}
