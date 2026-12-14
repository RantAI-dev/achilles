//! Shared blob storage (docs/ARCHITECTURE.md §4.3, §6.3): the `blobs` table, AWS SigV4 signing and
//! the S3 client. Chat attachments use it in W1; Track E reuses it for raw `.eml` files.

mod error;
mod reclaim;
mod service;
pub mod sigv4;
pub mod sniff;
mod store;
mod validation;

pub use error::BlobError;
pub use reclaim::{
    BLOB_RECLAIM_GRACE_SECS, BLOB_RECLAIM_JOB, BlobReclaimHandler, register_job_handlers,
    schedule_blob_reclaim,
};
pub use service::{
    Blob, BlobDownload, BlobService, BlobStatus, Caller, CreatedBlob, DownloadTarget,
    MAX_SERVER_OBJECT_BYTES, NewBlob, NewServerObject, OwnedBlob, SERVER_OBJECT_STREAM_TIMEOUT,
    UploadTarget, VerifiedServerObject, final_key, staging_key,
};
pub use store::{
    BoxFuture, ListedObject, ListedPage, ObjectStore, S3ObjectStore, StoreError, VerifiedObject,
};
pub use validation::{ContentDisposition, content_disposition, content_disposition_for};
