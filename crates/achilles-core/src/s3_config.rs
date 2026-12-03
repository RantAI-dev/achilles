//! S3 and blob settings (`ACHILLES_S3_*`, `ACHILLES_BLOB_*`), part of [`crate::config::Config`].

use std::fmt;
use std::time::Duration;

/// Validated S3 settings. Present only when the four required variables are set.
#[derive(Clone, PartialEq, Eq)]
pub struct S3Config {
    /// Origin the server itself calls, for example `http://seaweedfs:8333`.
    pub endpoint: String,
    /// Origin presigned URLs name, the one browsers reach. Never the web origin.
    pub public_endpoint: String,
    pub bucket: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    /// Deadline for the whole S3 sequence of one complete (HEAD, COPY, streamed GET). Best-effort
    /// deletes have their own limit of at most 2 s.
    pub timeout: Duration,
    pub upload_ttl: Duration,
    pub download_ttl: Duration,
    pub max_size_bytes: u64,
}

impl fmt::Debug for S3Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3Config")
            .field("endpoint", &self.endpoint)
            .field("public_endpoint", &self.public_endpoint)
            .field("bucket", &self.bucket)
            .field("region", &self.region)
            .field("access_key_id", &"<redacted>")
            .field("secret_access_key", &"<redacted>")
            .field("timeout", &self.timeout)
            .field("upload_ttl", &self.upload_ttl)
            .field("download_ttl", &self.download_ttl)
            .field("max_size_bytes", &self.max_size_bytes)
            .finish()
    }
}
