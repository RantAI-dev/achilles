//! Object store abstraction and hyper/rustls S3 implementation.

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use achilles_core::s3_config::S3Config;
use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode, Uri};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use sha2_011::{Digest, Sha256};

use crate::error::BlobError;
use crate::sigv4::{self, Credentials};

#[path = "store/list.rs"]
mod list;
#[path = "store/multipart.rs"]
mod multipart;
#[path = "store/read.rs"]
mod read;

pub use list::{ListedObject, ListedPage};
pub use multipart::{CompletedPart, StoredPart, UnfinishedUpload, UploadMarker, UploadsPage};

/// Boxed future so [`ObjectStore`] stays object-safe without `async-trait`.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
const MAX_LIST_BODY_BYTES: usize = 8 * 1024 * 1024;

/// Errors returned by [`ObjectStore`] implementations.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum StoreError {
    /// Target object (or copy source) does not exist.
    #[error("object missing")]
    Missing,
    /// Per-frame idle timeout or request timeout elapsed.
    #[error("object store timed out")]
    Timeout,
    /// Non-2xx response (including 3xx), transport error, or mid-stream read error.
    #[error("object store upstream error: {0}")]
    Upstream(String),
    /// The multipart upload does not exist: never created, completed or aborted.
    #[error("multipart upload missing")]
    NoSuchUpload,
    /// S3 refused the parts named to complete an upload.
    #[error("multipart parts refused")]
    InvalidParts,
}

/// Metadata and digest computed while streaming an object from the store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedObject {
    pub length: u64,
    pub sha256: [u8; 32],
    /// The first `MEDIA_PROBE_BYTES` bytes of the object, collected across body frames.
    pub prefix: Vec<u8>,
    pub content_type: Option<String>,
    pub content_disposition: Option<String>,
}

/// Abstract S3-compatible object store used by [`crate::BlobService`].
pub trait ObjectStore: Send + Sync {
    /// Returns `Some(content_length)` if `key` exists, or `None` on 404.
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>>;

    /// Server-side copies `from` to `to`, keeping stored metadata.
    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>>;

    /// Streams `key`, computing its SHA-256 and length, stopping after `max_bytes + 1` bytes.
    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>>;

    /// Streams `key` like [`ObjectStore::read_verified`] with an explicit per-frame (and
    /// initial-response) idle timeout. Implementors that track no per-frame timeout may ignore it.
    fn read_verified_stream<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
        _frame_idle_timeout: Duration,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        self.read_verified(key, max_bytes)
    }

    /// Returns at most the first `max` bytes of `key`. Stores that cannot read a range return an
    /// error, like [`ObjectStore::put`].
    fn read_head<'a>(
        &'a self,
        _key: &'a str,
        _max: usize,
    ) -> BoxFuture<'a, Result<Vec<u8>, StoreError>> {
        Box::pin(async {
            Err(StoreError::Upstream(
                "read_head is not supported by this object store".to_owned(),
            ))
        })
    }

    /// Deletes `key`. S3 answers a missing key with success, so a 404 here (no such bucket) is an
    /// error, never "already deleted".
    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>>;

    /// Writes `bytes` to `key` with `content_type`. Stores that cannot write return an error, so
    /// implementors that only read or copy need not change.
    fn put<'a>(
        &'a self,
        _key: &'a str,
        _bytes: Bytes,
        _content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async {
            Err(StoreError::Upstream(
                "put is not supported by this object store".to_owned(),
            ))
        })
    }

    /// Writes `bytes` to `key` with `content_type` and, when set, a stored
    /// `Content-Disposition`. Stores that cannot send the disposition may ignore it and
    /// fall back to [`ObjectStore::put`].
    fn put_with_content_disposition<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
        _content_disposition: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        self.put(key, bytes, content_type)
    }

    /// Lists objects whose keys begin with `prefix`, using `continuation_token` for subsequent
    /// pages. Stores that do not support listing return an error.
    fn list_prefix<'a>(
        &'a self,
        _prefix: &'a str,
        _continuation_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
        Box::pin(async {
            Err(StoreError::Upstream(
                "list_prefix is not supported by this object store".to_owned(),
            ))
        })
    }

    // Like the rest of the trait, no multipart method holds a deadline of its own: the caller
    // bounds them. `complete_multipart` needs a bound of minutes, not the usual request timeout,
    // because S3 may take that long to join a large object before it answers.

    /// Starts a multipart upload of `key`, to be stored with `content_type` and
    /// `content_disposition`, and returns its upload id.
    fn create_multipart<'a>(
        &'a self,
        _key: &'a str,
        _content_type: &'a str,
        _content_disposition: &'a str,
    ) -> BoxFuture<'a, Result<String, StoreError>> {
        unsupported("create_multipart")
    }

    /// Turns `parts`, in part order, into the object at `key`.
    fn complete_multipart<'a>(
        &'a self,
        _key: &'a str,
        _upload_id: &'a str,
        _parts: &'a [CompletedPart],
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        unsupported("complete_multipart")
    }

    /// Drops an upload and its parts. An upload that is already gone counts as success.
    fn abort_multipart<'a>(
        &'a self,
        _key: &'a str,
        _upload_id: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        unsupported("abort_multipart")
    }

    /// The parts S3 holds for an upload, one per part number, in part order.
    fn list_parts<'a>(
        &'a self,
        _key: &'a str,
        _upload_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<StoredPart>, StoreError>> {
        unsupported("list_parts")
    }

    /// One page of the unfinished uploads whose keys begin with `prefix`, after `after`.
    fn list_multipart_uploads<'a>(
        &'a self,
        _prefix: &'a str,
        _after: Option<&'a UploadMarker>,
    ) -> BoxFuture<'a, Result<UploadsPage, StoreError>> {
        unsupported("list_multipart_uploads")
    }
}

fn unsupported<'a, T: Send + 'a>(operation: &str) -> BoxFuture<'a, Result<T, StoreError>> {
    let cause = format!("{operation} is not supported by this object store");
    Box::pin(async move { Err(StoreError::Upstream(cause)) })
}

/// Real S3 client over `hyper`, `hyper-util`, and `hyper-rustls` (ring + webpki-roots).
/// Redirects are never followed.
pub struct S3ObjectStore {
    client: Client<HttpsConnector<HttpConnector>, Full<Bytes>>,
    endpoint: String,
    bucket: String,
    creds: Credentials,
}

impl fmt::Debug for S3ObjectStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3ObjectStore")
            .field("endpoint", &self.endpoint)
            .field("bucket", &self.bucket)
            .field("creds", &self.creds)
            .finish_non_exhaustive()
    }
}

impl S3ObjectStore {
    /// Builds an S3 client targeting `config.endpoint` with an explicit ring TLS provider.
    pub fn new(config: &S3Config) -> Result<Self, BlobError> {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let tls_config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|err| BlobError::Internal(format!("tls config failed: {err}")))?
            .with_root_certificates(roots)
            .with_no_client_auth();

        let connector = HttpsConnectorBuilder::new()
            .with_tls_config(tls_config)
            .https_or_http()
            .enable_http1()
            .build();

        let client = Client::builder(TokioExecutor::new()).build(connector);
        let endpoint = config.endpoint.trim_end_matches('/').to_owned();
        // Verify the endpoint parses as a URI so runtime calls cannot fail on a malformed base.
        let _uri: Uri = endpoint
            .parse()
            .map_err(|err| BlobError::Internal(format!("invalid s3 endpoint uri: {err}")))?;

        Ok(Self {
            client,
            endpoint,
            bucket: config.bucket.clone(),
            creds: Credentials {
                access_key_id: config.access_key_id.clone(),
                secret_access_key: config.secret_access_key.clone(),
                region: config.region.clone(),
            },
        })
    }

    fn object_path(&self, key: &str) -> String {
        let trimmed = key.trim_start_matches('/');
        format!("/{}/{}", self.bucket, trimmed)
    }

    fn bucket_path(&self) -> String {
        format!("/{}", self.bucket.trim_start_matches('/'))
    }

    async fn put_inner(
        &self,
        key: &str,
        bytes: Bytes,
        content_type: &str,
        content_disposition: Option<&str>,
    ) -> Result<(), StoreError> {
        let path = self.object_path(key);
        let length = bytes.len().to_string();
        let mut headers: Vec<(&str, &str)> = vec![
            ("content-type", content_type),
            ("content-length", length.as_str()),
        ];
        if let Some(disposition) = content_disposition {
            headers.push(("content-disposition", disposition));
        }
        let res = self
            .send_signed_body(Method::PUT, &path, &[], &headers, bytes)
            .await?;
        let status = res.status();
        if status.is_success() {
            return Ok(());
        }
        // The error body names the cause for the log; it is never returned to a client.
        let _body = read_bounded_body(res.into_body(), MAX_ERROR_BODY_BYTES).await?;
        Err(StoreError::Upstream(format!("PUT returned {status}")))
    }

    async fn send_signed(
        &self,
        method: Method,
        path: &str,
        extra_headers: &[(&str, &str)],
    ) -> Result<http::Response<Incoming>, StoreError> {
        self.send_signed_body(method, path, &[], extra_headers, Bytes::new())
            .await
    }

    async fn send_signed_query(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        extra_headers: &[(&str, &str)],
    ) -> Result<http::Response<Incoming>, StoreError> {
        self.send_signed_body(method, path, query, extra_headers, Bytes::new())
            .await
    }

    async fn send_signed_body(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        extra_headers: &[(&str, &str)],
        body: Bytes,
    ) -> Result<http::Response<Incoming>, StoreError> {
        let payload_sha256 = hex::encode(Sha256::digest(&body));
        let sig_req = sigv4::Request {
            method: method.as_str(),
            endpoint: &self.endpoint,
            path,
            query,
            headers: extra_headers,
        };
        let signed_headers = sigv4::sign_headers_with_payload(
            &self.creds,
            &sig_req,
            SystemTime::now(),
            &payload_sha256,
        );
        let encoded_path = sigv4::encode_path(path);
        let encoded_query = sigv4::encode_query(query);
        let uri_str = if encoded_query.is_empty() {
            format!("{}{encoded_path}", self.endpoint)
        } else {
            format!("{}{encoded_path}?{encoded_query}", self.endpoint)
        };
        let full_uri: Uri = uri_str
            .parse()
            .map_err(|err| StoreError::Upstream(format!("invalid request uri: {err}")))?;

        // A bodiless PUT (CopyObject) or POST (CreateMultipartUpload) needs an explicit length:
        // AWS S3 answers 411 without one, and hyper sends no Content-Length for an empty body. A
        // request with bytes names its length in `extra_headers`, so it is not sent twice.
        let needs_zero_length = matches!(method, Method::PUT | Method::POST) && body.is_empty();
        let mut builder = Request::builder().method(method).uri(full_uri);
        if needs_zero_length {
            builder = builder.header(http::header::CONTENT_LENGTH, HeaderValue::from_static("0"));
        }
        for &(name, value) in extra_headers {
            let hdr_name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|err| StoreError::Upstream(format!("invalid header name: {err}")))?;
            let hdr_value = HeaderValue::from_str(value)
                .map_err(|err| StoreError::Upstream(format!("invalid header value: {err}")))?;
            builder = builder.header(hdr_name, hdr_value);
        }
        for (name, value) in signed_headers {
            let hdr_name = HeaderName::from_bytes(name.as_bytes()).map_err(|err| {
                StoreError::Upstream(format!("invalid signed header name: {err}"))
            })?;
            let hdr_value = HeaderValue::from_str(&value).map_err(|err| {
                StoreError::Upstream(format!("invalid signed header value: {err}"))
            })?;
            builder = builder.header(hdr_name, hdr_value);
        }

        let request = builder
            .body(Full::new(body))
            .map_err(|err| StoreError::Upstream(format!("build request failed: {err}")))?;

        self.client
            .request(request)
            .await
            .map_err(|err| StoreError::Upstream(format!("s3 transport error: {err}")))
    }
}

impl ObjectStore for S3ObjectStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async move {
            let path = self.object_path(key);
            let res = self.send_signed(Method::HEAD, &path, &[]).await?;
            let status = res.status();
            if status == StatusCode::NOT_FOUND {
                return Ok(None);
            }
            if !status.is_success() {
                return Err(StoreError::Upstream(format!("HEAD returned {status}")));
            }
            let len = parse_content_length(res.headers())?;
            Ok(Some(len))
        })
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let copy_source = sigv4::encode_path(&self.object_path(from));
            let dest_path = self.object_path(to);
            let res = self
                .send_signed(
                    Method::PUT,
                    &dest_path,
                    &[("x-amz-copy-source", copy_source.as_str())],
                )
                .await?;
            let status = res.status();
            let body = read_bounded_body(res.into_body(), MAX_ERROR_BODY_BYTES).await?;
            if status == StatusCode::NOT_FOUND {
                return Err(StoreError::Missing);
            }
            if status == StatusCode::BAD_REQUEST {
                if is_missing_s3_code(&body) {
                    return Err(StoreError::Missing);
                }
                return Err(StoreError::Upstream("COPY returned 400".to_owned()));
            }
            if !status.is_success() {
                return Err(StoreError::Upstream(format!("COPY returned {status}")));
            }
            if let Some(code) = extract_s3_error_code(&body) {
                if matches!(code, "NoSuchKey" | "InvalidArgument") {
                    return Err(StoreError::Missing);
                }
                return Err(StoreError::Upstream(format!("COPY error code {code}")));
            }
            Ok(())
        })
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(self.read_verified_inner(key, max_bytes, None))
    }

    fn read_verified_stream<'a>(
        &'a self,
        key: &'a str,
        max_bytes: u64,
        frame_idle_timeout: Duration,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(self.read_verified_inner(key, max_bytes, Some(frame_idle_timeout)))
    }

    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(self.put_inner(key, bytes, content_type, None))
    }

    fn read_head<'a>(
        &'a self,
        key: &'a str,
        max: usize,
    ) -> BoxFuture<'a, Result<Vec<u8>, StoreError>> {
        Box::pin(self.read_head_inner(key, max))
    }

    fn put_with_content_disposition<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
        content_disposition: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(self.put_inner(key, bytes, content_type, content_disposition))
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let path = self.object_path(key);
            let res = self.send_signed(Method::DELETE, &path, &[]).await?;
            let status = res.status();
            if status.is_success() {
                Ok(())
            } else {
                Err(StoreError::Upstream(format!("DELETE returned {status}")))
            }
        })
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        continuation_token: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
        Box::pin(async move {
            let path = self.bucket_path();
            let res = match continuation_token {
                Some(token) => {
                    self.send_signed_query(
                        Method::GET,
                        &path,
                        &[
                            ("list-type", "2"),
                            ("prefix", prefix),
                            ("continuation-token", token),
                        ],
                        &[],
                    )
                    .await?
                }
                None => {
                    self.send_signed_query(
                        Method::GET,
                        &path,
                        &[("list-type", "2"), ("prefix", prefix)],
                        &[],
                    )
                    .await?
                }
            };
            let status = res.status();
            if !status.is_success() {
                let _body = read_bounded_body(res.into_body(), MAX_ERROR_BODY_BYTES).await?;
                return Err(StoreError::Upstream(format!("LIST returned {status}")));
            }
            let body = read_xml_body(res.into_body(), MAX_LIST_BODY_BYTES).await?;
            list::parse_list_objects_v2(&body)
        })
    }

    fn create_multipart<'a>(
        &'a self,
        key: &'a str,
        content_type: &'a str,
        content_disposition: &'a str,
    ) -> BoxFuture<'a, Result<String, StoreError>> {
        Box::pin(self.create_multipart_inner(key, content_type, content_disposition))
    }

    fn complete_multipart<'a>(
        &'a self,
        key: &'a str,
        upload_id: &'a str,
        parts: &'a [CompletedPart],
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(self.complete_multipart_inner(key, upload_id, parts))
    }

    fn abort_multipart<'a>(
        &'a self,
        key: &'a str,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(self.abort_multipart_inner(key, upload_id))
    }

    fn list_parts<'a>(
        &'a self,
        key: &'a str,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<StoredPart>, StoreError>> {
        Box::pin(self.list_parts_inner(key, upload_id))
    }

    fn list_multipart_uploads<'a>(
        &'a self,
        prefix: &'a str,
        after: Option<&'a UploadMarker>,
    ) -> BoxFuture<'a, Result<UploadsPage, StoreError>> {
        Box::pin(self.list_multipart_uploads_inner(prefix, after))
    }
}

fn parse_content_length(headers: &HeaderMap) -> Result<u64, StoreError> {
    let raw = headers
        .get(http::header::CONTENT_LENGTH)
        .ok_or_else(|| StoreError::Upstream("HEAD missing content-length".to_owned()))?
        .to_str()
        .map_err(|_| StoreError::Upstream("HEAD non-ascii content-length".to_owned()))?;
    raw.trim()
        .parse::<u64>()
        .map_err(|_| StoreError::Upstream("HEAD invalid content-length".to_owned()))
}

async fn read_bounded_body(mut body: Incoming, max_bytes: usize) -> Result<Vec<u8>, StoreError> {
    let mut out = Vec::new();
    // Checked before each wait: a server that sends the maximum and stalls is not waited for.
    while out.len() < max_bytes {
        let Some(frame_res) = body.frame().await else {
            break;
        };
        let frame = frame_res
            .map_err(|err| StoreError::Upstream(format!("response stream error: {err}")))?;
        if let Some(chunk) = frame.data_ref() {
            let take = max_bytes.saturating_sub(out.len()).min(chunk.len());
            if let Some(slice) = chunk.get(..take) {
                out.extend_from_slice(slice);
            }
        }
    }
    Ok(out)
}

async fn read_xml_body(mut body: Incoming, max_bytes: usize) -> Result<Vec<u8>, StoreError> {
    let mut out = Vec::new();
    while let Some(frame_res) = body.frame().await {
        let frame =
            frame_res.map_err(|err| StoreError::Upstream(format!("XML stream error: {err}")))?;
        if let Some(chunk) = frame.data_ref() {
            if out.len().saturating_add(chunk.len()) > max_bytes {
                return Err(StoreError::Upstream(
                    "XML response exceeded size limit".to_owned(),
                ));
            }
            out.extend_from_slice(chunk);
        }
    }
    Ok(out)
}

fn is_missing_s3_code(body: &[u8]) -> bool {
    matches!(
        extract_s3_error_code(body),
        Some("NoSuchKey" | "InvalidArgument")
    )
}

fn extract_s3_error_code(body: &[u8]) -> Option<&str> {
    let text = std::str::from_utf8(body).ok()?;
    let start = text.find("<Code>")? + "<Code>".len();
    let rest = text.get(start..)?;
    let end = rest.find("</Code>")?;
    let code = rest.get(..end)?.trim();
    // It goes into logs. A stand-in, not `None`: a code that cannot be read is still an error.
    let is_token = (1..=64).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'));
    Some(if is_token { code } else { "unreadable" })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::sniff::MEDIA_PROBE_BYTES;

    #[test]
    fn parses_s3_missing_error_codes() {
        assert_eq!(
            extract_s3_error_code(b"<Error><Code>NoSuchKey</Code></Error>"),
            Some("NoSuchKey")
        );
        assert_eq!(
            extract_s3_error_code(
                b"<Error><Code>InvalidArgument</Code><Message>x</Message></Error>"
            ),
            Some("InvalidArgument")
        );
        assert!(is_missing_s3_code(b"<Error><Code>NoSuchKey</Code></Error>"));
        assert!(is_missing_s3_code(
            b"<Error><Code>InvalidArgument</Code></Error>"
        ));
        assert!(!is_missing_s3_code(
            b"<Error><Code>AccessDenied</Code></Error>"
        ));
        assert!(!is_missing_s3_code(b"not xml"));
    }

    #[test]
    fn an_odd_error_code_stays_an_error_without_its_text() {
        let long = "A".repeat(65);
        for odd in ["", "two words", "a\nb", long.as_str()] {
            let body = format!("<Error><Code>{odd}</Code></Error>");
            assert_eq!(extract_s3_error_code(body.as_bytes()), Some("unreadable"));
        }
    }

    #[test]
    fn constructs_s3_object_store_without_global_crypto_provider() {
        let cfg = S3Config {
            endpoint: "https://s3.example.test".to_owned(),
            public_endpoint: "https://s3.example.test".to_owned(),
            bucket: "achilles-test".to_owned(),
            region: "us-east-1".to_owned(),
            access_key_id: "key".to_owned(),
            secret_access_key: "secret-value".to_owned(),
            timeout: std::time::Duration::from_secs(30),
            upload_ttl: std::time::Duration::from_secs(900),
            download_ttl: std::time::Duration::from_secs(300),
            max_size_bytes: 26_214_400,
        };
        let store = S3ObjectStore::new(&cfg).expect("construct S3ObjectStore");
        let dbg = format!("{store:?}");
        assert!(!dbg.contains("secret-value"), "{dbg}");
    }

    async fn serve_once(response: &'static [u8]) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let _ = sock.write_all(response).await;
                let _ = sock.shutdown().await;
            }
        });
        format!("http://{addr}")
    }

    fn test_store(endpoint: String) -> S3ObjectStore {
        S3ObjectStore::new(&S3Config {
            endpoint: endpoint.clone(),
            public_endpoint: endpoint,
            bucket: "b".to_owned(),
            region: "us-east-1".to_owned(),
            access_key_id: "k".to_owned(),
            secret_access_key: "s".to_owned(),
            timeout: std::time::Duration::from_secs(5),
            upload_ttl: std::time::Duration::from_secs(900),
            download_ttl: std::time::Duration::from_secs(300),
            max_size_bytes: 1024,
        })
        .unwrap()
    }

    #[tokio::test]
    async fn never_follows_redirects_and_maps_copy_400_missing() {
        let redirect_ep = serve_once(
            b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/other\r\nContent-Length: 0\r\n\r\n",
        )
        .await;
        assert!(matches!(
            test_store(redirect_ep).head("k").await,
            Err(StoreError::Upstream(_))
        ));

        let missing_copy_ep = serve_once(
            b"HTTP/1.1 400 Bad Request\r\nContent-Length: 43\r\n\r\n<Error><Code>InvalidArgument</Code></Error>",
        )
        .await;
        assert_eq!(
            test_store(missing_copy_ep).copy("from", "to").await,
            Err(StoreError::Missing)
        );
    }

    #[tokio::test]
    async fn read_verified_stops_at_max_plus_one_and_reports_truncated_stream() {
        let ep = serve_once(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 64\r\n\r\nAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        )
        .await;
        let verified = test_store(ep).read_verified("k", 10).await.unwrap();
        assert_eq!(verified.length, 11);
        assert_eq!(verified.content_type.as_deref(), Some("text/plain"));

        let body: String = (0..100)
            .map(|i| char::from(b'a' + (i % 26) as u8))
            .collect();
        let response = format!("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{body}");
        let ep = serve_once(Box::leak(response.into_boxed_str()).as_bytes()).await;
        let verified = test_store(ep).read_verified("k", 1000).await.unwrap();
        assert_eq!(
            verified.prefix,
            body.as_bytes()
                .get(..MEDIA_PROBE_BYTES.min(body.len()))
                .unwrap()
        );

        // Declared Content-Length 20 but server closes after 5 bytes -> mid-stream read error.
        let truncated_ep = serve_once(b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\nhello").await;
        assert!(matches!(
            test_store(truncated_ep).read_verified("k", 20).await,
            Err(StoreError::Upstream(_))
        ));
    }

    /// Serves one request with `response` and yields the raw bytes the client sent.
    async fn capture_one(response: &'static [u8]) -> (String, tokio::task::JoinHandle<Vec<u8>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let n = sock.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(chunk.get(..n).unwrap_or_default());
                if request_complete(&raw) {
                    break;
                }
            }
            let _ = sock.write_all(response).await;
            let _ = sock.shutdown().await;
            raw
        });
        (format!("http://{addr}"), handle)
    }

    /// True once the headers and the `Content-Length` bytes of the body have arrived.
    fn request_complete(raw: &[u8]) -> bool {
        let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
            return false;
        };
        let head = String::from_utf8_lossy(raw.get(..end).unwrap_or_default()).to_ascii_lowercase();
        let length = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .and_then(|value| value.trim().parse::<usize>().ok())
            .unwrap_or(0);
        raw.len() >= end + 4 + length
    }

    #[tokio::test]
    async fn put_sends_the_bytes_with_their_digest_and_type() {
        let body = b"RIFF\x00\x00\x00\x00WEBPVP8 demo".to_vec();
        let (ep, captured) = capture_one(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n").await;
        test_store(ep)
            .put("blobs/o/i/a", Bytes::from(body.clone()), "image/webp")
            .await
            .unwrap();

        let raw = captured.await.unwrap();
        let head = String::from_utf8_lossy(&raw).to_string();
        assert!(
            head.starts_with("PUT /b/blobs/o/i/a HTTP/1.1\r\n"),
            "{head}"
        );
        assert!(head.contains("content-type: image/webp\r\n"), "{head}");
        assert!(
            head.contains(&format!("content-length: {}\r\n", body.len())),
            "{head}"
        );
        let digest = hex::encode(Sha256::digest(&body));
        assert!(
            head.contains(&format!("x-amz-content-sha256: {digest}\r\n")),
            "the signed payload hash is the body's digest: {head}"
        );
        assert!(head.contains("authorization: AWS4-HMAC-SHA256 "), "{head}");
        assert!(raw.ends_with(&body), "the body follows the headers");
    }

    #[tokio::test]
    async fn read_head_stops_at_its_maximum_when_the_server_ignores_the_range() {
        let (ep, captured) =
            capture_one(b"HTTP/1.1 200 OK\r\nContent-Length: 16\r\n\r\n0123456789abcdef").await;
        let head = test_store(ep).read_head("k", 10).await.unwrap();
        assert_eq!(head, b"0123456789");
        let sent = String::from_utf8(captured.await.unwrap()).unwrap();
        assert!(sent.contains("range: bytes=0-9\r\n"), "{sent}");
    }

    #[tokio::test]
    async fn read_head_returns_at_its_maximum_without_waiting_for_more() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // Ignores the range, sends exactly the maximum and then stalls with the socket open.
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 64\r\n\r\n0123456789")
                .await;
            std::future::pending::<()>().await;
        });
        let store = test_store(format!("http://{addr}"));
        let read = store.read_head("k", 10);
        let head = tokio::time::timeout(std::time::Duration::from_secs(2), read).await;
        server.abort();
        assert_eq!(
            head.expect("the read waited for more"),
            Ok(b"0123456789".to_vec())
        );
    }

    #[tokio::test]
    async fn put_maps_a_refused_write_to_upstream() {
        let (ep, _captured) =
            capture_one(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n").await;
        let err = test_store(ep)
            .put("k", Bytes::from_static(b"x"), "image/webp")
            .await
            .unwrap_err();
        assert!(matches!(err, StoreError::Upstream(_)), "{err:?}");
    }

    struct ReadOnly;

    impl ObjectStore for ReadOnly {
        fn head<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
            Box::pin(async { Ok(None) })
        }

        fn copy<'a>(
            &'a self,
            _from: &'a str,
            _to: &'a str,
        ) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async { Err(StoreError::Missing) })
        }

        fn read_verified<'a>(
            &'a self,
            _key: &'a str,
            _max_bytes: u64,
        ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
            Box::pin(async { Err(StoreError::Missing) })
        }

        fn delete<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async { Ok(()) })
        }
    }

    #[tokio::test]
    async fn default_put_reports_unsupported_without_writing() {
        let err = ReadOnly
            .put("k", Bytes::from_static(b"x"), "image/webp")
            .await
            .unwrap_err();
        assert_eq!(
            err,
            StoreError::Upstream("put is not supported by this object store".to_owned())
        );
    }
}
