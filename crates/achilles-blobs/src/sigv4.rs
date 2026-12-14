//! AWS Signature Version 4 for S3, path-style.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_core::time::civil_from_days;
use hmac::{Hmac, KeyInit, Mac};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use sha2_011::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

/// Empty-body SHA-256 hex digest sent in `x-amz-content-sha256` on server-to-S3 bodiless requests.
pub(crate) const EMPTY_SHA256: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// SigV4 unreserved characters stay unencoded (`A-Z a-z 0-9 - . _ ~`).
const SIGV4_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// The key pair and region every signature is scoped to.
#[derive(Clone)]
pub struct Credentials {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub region: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("access_key_id", &"<redacted>")
            .field("secret_access_key", &"<redacted>")
            .field("region", &self.region)
            .finish()
    }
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
    creds: &Credentials,
    req: &Request<'_>,
    expires: Duration,
    now: SystemTime,
) -> String {
    let (date_stamp, amz_date) = format_amz_dates(now);
    let scope = format!("{date_stamp}/{}/s3/aws4_request", creds.region);
    let credential = format!("{}/{scope}", creds.access_key_id);
    let expires_secs = expires.as_secs().to_string();

    let (canonical_headers, signed_headers) = canonicalize_headers(req.endpoint, req.headers, &[]);
    let extra_query = [
        ("X-Amz-Algorithm", "AWS4-HMAC-SHA256"),
        ("X-Amz-Credential", credential.as_str()),
        ("X-Amz-Date", amz_date.as_str()),
        ("X-Amz-Expires", expires_secs.as_str()),
        ("X-Amz-SignedHeaders", signed_headers.as_str()),
    ];
    let canonical_query = canonicalize_query(req.query, &extra_query);
    let canonical_uri = encode_path(req.path);

    let canonical_request = format!(
        "{}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\nUNSIGNED-PAYLOAD",
        req.method
    );
    let signature =
        sign_canonical_request(creds, &date_stamp, &amz_date, &scope, &canonical_request);
    let base_endpoint = req.endpoint.trim_end_matches('/');
    format!("{base_endpoint}{canonical_uri}?{canonical_query}&X-Amz-Signature={signature}")
}

/// The headers to add to a bodiless request the server sends itself: `authorization`,
/// `x-amz-date` and `x-amz-content-sha256` (the empty-payload hash), names lowercase.
#[must_use]
pub fn sign_headers(
    creds: &Credentials,
    req: &Request<'_>,
    now: SystemTime,
) -> Vec<(String, String)> {
    sign_headers_with_payload(creds, req, now, EMPTY_SHA256)
}

/// Like [`sign_headers`], for a body whose SHA-256 hex digest is `payload_sha256`.
#[must_use]
pub fn sign_headers_with_payload(
    creds: &Credentials,
    req: &Request<'_>,
    now: SystemTime,
    payload_sha256: &str,
) -> Vec<(String, String)> {
    let (date_stamp, amz_date) = format_amz_dates(now);
    let scope = format!("{date_stamp}/{}/s3/aws4_request", creds.region);
    let credential = format!("{}/{scope}", creds.access_key_id);

    let amz_headers = [
        ("x-amz-date", amz_date.as_str()),
        ("x-amz-content-sha256", payload_sha256),
    ];
    let (canonical_headers, signed_headers) =
        canonicalize_headers(req.endpoint, req.headers, &amz_headers);
    let canonical_query = canonicalize_query(req.query, &[]);
    let canonical_uri = encode_path(req.path);

    let canonical_request = format!(
        "{}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_sha256}",
        req.method
    );
    let signature =
        sign_canonical_request(creds, &date_stamp, &amz_date, &scope, &canonical_request);
    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={credential}, SignedHeaders={signed_headers}, Signature={signature}"
    );

    vec![
        ("x-amz-date".to_owned(), amz_date),
        ("x-amz-content-sha256".to_owned(), payload_sha256.to_owned()),
        ("authorization".to_owned(), authorization),
    ]
}

/// URI-encodes and canonicalizes query parameters in SigV4 order.
pub(crate) fn encode_query(pairs: &[(&str, &str)]) -> String {
    canonicalize_query(pairs, &[])
}

/// URI-encodes each path segment once using the SigV4 unreserved set.
pub(crate) fn encode_path(path: &str) -> String {
    if path.is_empty() {
        return "/".to_owned();
    }
    let mut out = String::with_capacity(path.len());
    for (idx, segment) in path.split('/').enumerate() {
        if idx > 0 {
            out.push('/');
        }
        for chunk in utf8_percent_encode(segment, SIGV4_ENCODE_SET) {
            out.push_str(chunk);
        }
    }
    out
}

fn format_amz_dates(now: SystemTime) -> (String, String) {
    let elapsed = now.duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO);
    let total_secs = elapsed.as_secs();
    let days = i64::try_from(total_secs / 86_400).unwrap_or(i64::MAX);
    let (year, month, day) = civil_from_days(days);
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let date_stamp = format!("{year:04}{month:02}{day:02}");
    let amz_date = format!("{date_stamp}T{hour:02}{minute:02}{second:02}Z");
    (date_stamp, amz_date)
}

fn endpoint_host(endpoint: &str) -> &str {
    let without_scheme = endpoint
        .split_once("://")
        .map_or(endpoint, |(_, rest)| rest);
    without_scheme.trim_end_matches('/')
}

fn canonicalize_headers(
    endpoint: &str,
    headers: &[(&str, &str)],
    extra: &[(&str, &str)],
) -> (String, String) {
    let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    map.insert("host".to_owned(), vec![trimall(endpoint_host(endpoint))]);
    for &(name, value) in headers.iter().chain(extra.iter()) {
        let lower = name.to_ascii_lowercase();
        let entry = map.entry(lower).or_default();
        if !entry.is_empty() && name.eq_ignore_ascii_case("host") {
            // Caller-supplied host overrides default if present.
            entry.clear();
        }
        entry.push(trimall(value));
    }

    let mut canonical = String::new();
    let mut signed = String::new();
    for (idx, (name, values)) in map.iter().enumerate() {
        if idx > 0 {
            signed.push(';');
        }
        signed.push_str(name);
        let joined = values.join(",");
        let _ = writeln!(canonical, "{name}:{joined}");
    }
    (canonical, signed)
}

/// SigV4 Trimall: trims leading/trailing whitespace and collapses sequential spaces to one space.
fn trimall(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut prev_space = false;
    for ch in value.trim().chars() {
        if ch == ' ' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out
}

fn encode_query_component(value: &str) -> String {
    utf8_percent_encode(value, SIGV4_ENCODE_SET).to_string()
}

fn canonicalize_query(base: &[(&str, &str)], extra: &[(&str, &str)]) -> String {
    let mut pairs: Vec<(String, String)> = base
        .iter()
        .chain(extra.iter())
        .map(|&(k, v)| (encode_query_component(k), encode_query_component(v)))
        .collect();
    pairs.sort();

    let mut out = String::new();
    for (idx, (k, v)) in pairs.iter().enumerate() {
        if idx > 0 {
            out.push('&');
        }
        let _ = write!(out, "{k}={v}");
    }
    out
}

fn sign_canonical_request(
    creds: &Credentials,
    date_stamp: &str,
    amz_date: &str,
    scope: &str,
    canonical_request: &str,
) -> String {
    let hashed_request = hex::encode(Sha256::digest(canonical_request.as_bytes()));
    let string_to_sign = format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{hashed_request}");

    let mut secret_prefixed = String::with_capacity(4 + creds.secret_access_key.len());
    secret_prefixed.push_str("AWS4");
    secret_prefixed.push_str(&creds.secret_access_key);

    let k_date = hmac_sha256(secret_prefixed.as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, creds.region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let sig = hmac_sha256(&k_signing, string_to_sign.as_bytes());
    hex::encode(sig)
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    // HMAC accepts keys of any length, so `new_from_slice` cannot fail in practice.
    let Ok(mut mac) = HmacSha256::new_from_slice(key) else {
        return [0u8; 32];
    };
    mac.update(data);
    mac.finalize().into_bytes().into()
}
