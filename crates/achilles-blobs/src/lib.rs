//! Shared blob storage (docs/ARCHITECTURE.md §4.3, §6.3): the `blobs` table, AWS SigV4 signing and
//! the S3 client. Chat attachments use it in W1; Track E reuses it for raw `.eml` files.

mod cleanup;
mod delete_object;
mod egress_gc;
mod error;
mod export_gc;
pub mod guards;
pub mod image_dims;
pub mod mime_policy;
pub mod multipart;
mod orphan_keys;
mod pass_lock;
mod rate_limit;
mod reclaim;
mod service;
pub mod sigv4;
pub mod sniff;
mod store;
mod unknown_uploads;
mod validation;
mod verifier;

pub use cleanup::{
    PENDING_CLEANUP_INTERVAL, PendingCleanupReport, UPLOADS_SWEEP_INTERVAL, UploadsSweepReport,
    run_pending_cleanup_loop, run_pending_cleanup_once, run_uploads_sweep_loop,
    run_uploads_sweep_once,
};
pub use delete_object::{
    BLOB_DELETE_OBJECT_JOB, BLOB_DELETE_OBJECT_RECOVERY_MAX_AGE, BlobDeleteObjectHandler,
};
pub use egress_gc::{
    ActiveEgressKeys, EGRESS_GC_INTERVAL, EGRESS_GC_MIN_AGE, EGRESS_PREFIX, EgressGcConfig,
    EgressGcDeps, EgressGcReport, NoActiveEgressKeys, run_egress_gc_loop, run_egress_gc_once,
    run_egress_gc_once_with_config,
};
pub use error::BlobError;
pub use export_gc::{
    EXPORT_GC_INTERVAL, EXPORT_GC_MIN_AGE, EXPORT_PREFIX, ExportGcConfig, ExportGcDeps,
    ExportGcReport, run_export_gc_loop, run_export_gc_once, run_export_gc_once_with_config,
};
pub use guards::{BlobQuotaGuard, BlobScanHook, NoQuota, NoScan, ReadyBlob, lock_ready_blob};
pub use orphan_keys::{
    BlobCleanupConfig, BlobCleanupDeps, ORPHAN_DRAIN_INTERVAL, OrphanDrainReport,
    drain_orphan_keys, enqueue_orphan_key, run_orphan_drain_loop, run_orphan_drain_once,
};
pub use rate_limit::{
    EXPORT_DOWNLOAD_LIMIT, EXPORT_LIMIT_WINDOW, EXPORT_MAX_KEYS, EXPORT_PUT_LIMIT, ExportLimiter,
};
pub use reclaim::{
    BLOB_RECLAIM_GRACE_SECS, BLOB_RECLAIM_JOB, BlobReclaimHandler, blob_still_referenced,
    register_job_handlers, register_job_handlers_with_quota_guard, schedule_blob_reclaim,
    schedule_blob_reclaims,
};
pub use service::{
    Blob, BlobDownload, BlobService, BlobStatus, Caller, CommitSeam, CreatedBlob, DownloadOptions,
    DownloadTarget, EXPORT_DOWNLOAD_TTL, ExportObject, MAX_SERVER_OBJECT_BYTES,
    MultipartExpiryReport, MultipartState, MultipartUpload, NewBlob, NewMultipartUpload,
    NewServerObject, OwnedBlob, PartUrl, PartUrls, RasterImage, SERVER_OBJECT_FRAME_IDLE_TIMEOUT,
    SERVER_OBJECT_STREAM_TIMEOUT, UploadTarget, UploadedPart, VerifiedServerObject, export_key,
    final_key, is_raster_type, raster_image_of, run_multipart_expiry_once, staging_key,
};
pub use store::{
    BoxFuture, CompletedPart, ListedObject, ListedPage, ObjectStore, S3ObjectStore, StoreError,
    StoredPart, UnfinishedUpload, UploadMarker, UploadsPage, VerifiedObject,
};
pub use unknown_uploads::{
    UNKNOWN_UPLOADS_SWEEP_INTERVAL, UnknownUploadsSweepReport, run_unknown_uploads_sweep_loop,
    run_unknown_uploads_sweep_once,
};
pub use validation::{
    ContentDisposition, check_new_blob, content_disposition, content_disposition_for,
};
pub use verifier::{FailReason, VerifierConfig, VerifierStats, VerifyStep, run_multipart_verifier};
