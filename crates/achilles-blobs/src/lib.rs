//! Shared blob storage (docs/ARCHITECTURE.md §4.3, §6.3): the `blobs` table, AWS SigV4 signing and
//! the S3 client. Chat attachments use it in W1; Track E reuses it for raw `.eml` files.

mod error;
mod service;
pub mod sigv4;
pub mod sniff;
mod store;
mod validation;

pub use error::BlobError;
pub use service::{
    Blob, BlobDownload, BlobService, BlobStatus, Caller, CreatedBlob, DownloadTarget, NewBlob,
    OwnedBlob, UploadTarget, final_key, staging_key,
};
pub use store::{BoxFuture, ObjectStore, S3ObjectStore, StoreError, VerifiedObject};
pub use validation::content_disposition;
