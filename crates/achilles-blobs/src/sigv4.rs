//! AWS Signature Version 4 for S3, path-style. Contract committed by the lead; the bodies are
//! placeholders until the worker implements them.

use std::time::{Duration, SystemTime};

/// The key pair and region every signature is scoped to.
#[derive(Clone)]
pub struct Credentials {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub region: String,
}

/// One request to sign.
pub struct Request<'a> {
    /// `GET`, `PUT`, `HEAD` or `DELETE`.
    pub method: &'a str,
    /// An origin without a trailing slash, for example `http://localhost:8333`. Its host (and port,
    /// when present) is the signed `host` header.
    pub endpoint: &'a str,
    /// The absolute path, for example `/bucket/uploads/a/b`. Each segment is URI-encoded once.
    pub path: &'a str,
    /// Query parameters, not yet encoded.
    pub query: &'a [(&'a str, &'a str)],
    /// Headers to sign besides `host`, names in any case. The caller sends the same values.
    pub headers: &'a [(&'a str, &'a str)],
}

/// A presigned URL valid for `expires` from `now`, payload `UNSIGNED-PAYLOAD`.
#[must_use]
pub fn presign_url(
    _creds: &Credentials,
    _req: &Request<'_>,
    _expires: Duration,
    _now: SystemTime,
) -> String {
    String::new()
}

/// The headers to add to a bodiless request the server sends itself: `authorization`,
/// `x-amz-date` and `x-amz-content-sha256` (the empty-payload hash), names lowercase.
#[must_use]
pub fn sign_headers(
    _creds: &Credentials,
    _req: &Request<'_>,
    _now: SystemTime,
) -> Vec<(String, String)> {
    Vec::new()
}
