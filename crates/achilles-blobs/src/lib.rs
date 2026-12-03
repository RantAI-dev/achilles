//! Shared blob storage (docs/ARCHITECTURE.md §4.3, §6.3): the `blobs` table, AWS SigV4 signing and
//! the S3 client. Chat attachments use it in W1; Track E reuses it for raw `.eml` files.

pub mod sigv4;
