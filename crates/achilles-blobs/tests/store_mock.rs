#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! In-process mock S3 HTTP server tests for [`achilles_blobs::S3ObjectStore`].

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_blobs::{ObjectStore, S3ObjectStore, StoreError};
use achilles_core::config::S3Config;
use sha2_011::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;
use tokio::task::JoinHandle;

#[derive(Clone, Debug)]
struct RecordedRequest {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
}

impl RecordedRequest {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

enum MockResponse {
    Raw(Vec<u8>),
    /// Sends headers + first chunk, then pauses until `stop` is notified (or 10s),
    /// proving callers that cap reads do not consume the full body.
    PartialLargeBody {
        total_len: u64,
        content_type: String,
        first_chunk: Vec<u8>,
        bytes_sent: Arc<AtomicU64>,
        stop: Arc<Notify>,
    },
}

struct MockS3 {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    handle: JoinHandle<()>,
}

impl MockS3 {
    async fn start(responses: Vec<MockResponse>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let queue = Arc::new(Mutex::new(VecDeque::from(responses)));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let reqs_bg = Arc::clone(&requests);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let Some(req) = read_http_request(&mut sock).await else {
                    continue;
                };
                reqs_bg.lock().unwrap().push(req);

                let action = queue.lock().unwrap().pop_front();
                match action {
                    Some(MockResponse::Raw(bytes)) => {
                        let _ = sock.write_all(&bytes).await;
                        let _ = sock.flush().await;
                        let _ = sock.shutdown().await;
                    }
                    Some(MockResponse::PartialLargeBody {
                        total_len,
                        content_type,
                        first_chunk,
                        bytes_sent,
                        stop,
                    }) => {
                        let headers = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {total_len}\r\nContent-Type: {content_type}\r\nConnection: close\r\n\r\n"
                        );
                        if sock.write_all(headers.as_bytes()).await.is_ok()
                            && sock.write_all(&first_chunk).await.is_ok()
                        {
                            bytes_sent.fetch_add(
                                u64::try_from(first_chunk.len()).unwrap_or(u64::MAX),
                                Ordering::SeqCst,
                            );
                            let _ = sock.flush().await;
                        }
                        tokio::select! {
                            () = stop.notified() => {}
                            () = tokio::time::sleep(Duration::from_secs(10)) => {}
                        }
                        let _ = sock.shutdown().await;
                    }
                    None => {
                        let _ = sock
                            .write_all(
                                b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        let _ = sock.shutdown().await;
                    }
                }
            }
        });

        Self {
            addr,
            requests,
            handle,
        }
    }

    fn endpoint(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn host_port(&self) -> String {
        self.addr.to_string()
    }

    fn requests(&self) -> Vec<RecordedRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for MockS3 {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn read_http_request(sock: &mut TcpStream) -> Option<RecordedRequest> {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 1024];
    loop {
        if find_header_end(&buf).is_some() {
            break;
        }
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.len() > 64 * 1024 {
            return None;
        }
    }
    let header_end = find_header_end(&buf)?;
    let raw = std::str::from_utf8(&buf[..header_end]).ok()?;
    let mut lines = raw.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let path = parts.next()?.to_owned();

    let mut headers = Vec::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_owned(), value.trim().to_owned()));
        }
    }

    Some(RecordedRequest {
        method,
        path,
        headers,
    })
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn raw_response(status: &str, headers: &[(&str, &str)], body: &[u8]) -> MockResponse {
    let mut out = format!("HTTP/1.1 {status}\r\nConnection: close\r\n").into_bytes();
    let mut has_content_length = false;
    for &(name, value) in headers {
        if name.eq_ignore_ascii_case("content-length") {
            has_content_length = true;
        }
        out.extend_from_slice(format!("{name}: {value}\r\n").as_bytes());
    }
    if !has_content_length {
        out.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(body);
    MockResponse::Raw(out)
}

fn build_store(endpoint: String, region: &str) -> S3ObjectStore {
    let cfg = S3Config {
        endpoint,
        public_endpoint: "https://blobs.example.test".to_owned(),
        bucket: "achilles-test".to_owned(),
        region: region.to_owned(),
        access_key_id: "test-access-key".to_owned(),
        secret_access_key: "test-secret-key".to_owned(),
        timeout: Duration::from_secs(5),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    };
    S3ObjectStore::new(&cfg).expect("build S3ObjectStore")
}

#[tokio::test]
async fn head_maps_200_404_500_and_never_follows_301_redirect() {
    let second_mock = MockS3::start(vec![raw_response(
        "200 OK",
        &[("Content-Length", "99")],
        b"",
    )])
    .await;
    let redirect_target = format!("{}/redirected-key", second_mock.endpoint());

    let primary_mock = MockS3::start(vec![
        raw_response("200 OK", &[("Content-Length", "4096")], b""),
        raw_response("404 Not Found", &[], b""),
        raw_response("500 Internal Server Error", &[], b""),
        raw_response(
            "301 Moved Permanently",
            &[("Location", &redirect_target)],
            b"",
        ),
    ])
    .await;

    let store = build_store(primary_mock.endpoint(), "us-east-1");

    let len = store.head("uploads/org/b1").await.unwrap();
    assert_eq!(len, Some(4096));

    let missing = store.head("uploads/org/b2").await.unwrap();
    assert_eq!(missing, None);

    let err_500 = store.head("uploads/org/b3").await.unwrap_err();
    assert!(matches!(err_500, StoreError::Upstream(_)), "{err_500:?}");

    let err_301 = store.head("uploads/org/b4").await.unwrap_err();
    assert!(matches!(err_301, StoreError::Upstream(_)), "{err_301:?}");
    assert!(
        second_mock.requests().is_empty(),
        "redirects must never be followed, got {:?}",
        second_mock.requests()
    );

    let recorded = primary_mock.requests();
    assert_eq!(recorded.len(), 4);
    assert_eq!(recorded[0].method, "HEAD");
    assert_eq!(recorded[0].path, "/achilles-test/uploads/org/b1");
    assert_eq!(
        recorded[0].header("host"),
        Some(primary_mock.host_port().as_str())
    );
}

#[tokio::test]
async fn copy_maps_statuses_xml_codes_and_signs_expected_headers() {
    let mock =
        MockS3::start(vec![
        raw_response("200 OK", &[], b""),
        raw_response("404 Not Found", &[], b""),
        raw_response(
            "400 Bad Request",
            &[("Content-Type", "application/xml")],
            b"<Error><Code>NoSuchKey</Code><Message>Missing source</Message></Error>",
        ),
        raw_response(
            "400 Bad Request",
            &[("Content-Type", "application/xml")],
            b"<Error><Code>InvalidArgument</Code><Message>Invalid copy source</Message></Error>",
        ),
        raw_response(
            "400 Bad Request",
            &[("Content-Type", "application/xml")],
            b"<Error><Code>AccessDenied</Code><Message>Denied</Message></Error>",
        ),
        raw_response("403 Forbidden", &[], b"<Error><Code>AccessDenied</Code></Error>"),
    ])
        .await;

    let store = build_store(mock.endpoint(), "eu-central-1");
    let staging = "uploads/org-1/blob-1";
    let final_key = "blobs/org-1/blob-1/attempt-1";

    store.copy(staging, final_key).await.unwrap();
    assert_eq!(
        store.copy(staging, final_key).await,
        Err(StoreError::Missing)
    );
    assert_eq!(
        store.copy(staging, final_key).await,
        Err(StoreError::Missing)
    );
    assert_eq!(
        store.copy(staging, final_key).await,
        Err(StoreError::Missing)
    );

    let err_400_denied = store.copy(staging, final_key).await.unwrap_err();
    assert!(
        matches!(err_400_denied, StoreError::Upstream(_)),
        "{err_400_denied:?}"
    );

    let err_403 = store.copy(staging, final_key).await.unwrap_err();
    assert!(matches!(err_403, StoreError::Upstream(_)), "{err_403:?}");

    let recorded = mock.requests();
    assert_eq!(recorded.len(), 6);
    let first = &recorded[0];
    assert_eq!(first.method, "PUT");
    assert_eq!(first.path, format!("/achilles-test/{final_key}"));
    assert_eq!(
        first.header("x-amz-copy-source"),
        Some(format!("/achilles-test/{staging}").as_str())
    );
    assert_eq!(first.header("content-length"), Some("0"));
    assert_eq!(first.header("host"), Some(mock.host_port().as_str()));
    assert_ne!(first.header("host"), Some("blobs.example.test"));

    let auth = first
        .header("authorization")
        .expect("authorization header must be sent");
    assert!(
        auth.starts_with("AWS4-HMAC-SHA256 Credential=test-access-key/"),
        "{auth}"
    );
    assert!(
        auth.contains("/eu-central-1/s3/aws4_request,"),
        "credential scope must use configured region: {auth}"
    );
}

#[tokio::test]
async fn read_verified_hashes_exact_body_caps_oversized_and_rejects_mid_stream_reset() {
    let payload = b"exact payload bytes for sha256 verification";
    let expected_sha: [u8; 32] = Sha256::digest(payload).into();
    let disposition = "attachment; filename=\"report.txt\"; filename*=UTF-8''report.txt";

    let ten_mib: u64 = 10 * 1024 * 1024;
    let first_chunk = vec![b'X'; 16 * 1024];
    let bytes_sent = Arc::new(AtomicU64::new(0));
    let stop = Arc::new(Notify::new());

    // Simulate a mid-body connection reset: 100 bytes declared, only 12 sent before closing.
    let mut reset_raw =
        b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\npartial-body"
            .to_vec();
    let _ = &mut reset_raw;

    let mock = MockS3::start(vec![
        raw_response(
            "200 OK",
            &[
                ("Content-Type", "text/plain"),
                ("Content-Disposition", disposition),
            ],
            payload,
        ),
        MockResponse::PartialLargeBody {
            total_len: ten_mib,
            content_type: "application/octet-stream".to_owned(),
            first_chunk,
            bytes_sent: Arc::clone(&bytes_sent),
            stop: Arc::clone(&stop),
        },
        MockResponse::Raw(reset_raw),
    ])
    .await;

    let store = build_store(mock.endpoint(), "us-east-1");

    // 1. Exact body of N bytes returns length N, sha256, Content-Type, and Content-Disposition.
    let n = u64::try_from(payload.len()).unwrap();
    let verified = store.read_verified("blobs/o/b/a1", n).await.unwrap();
    assert_eq!(verified.length, n);
    assert_eq!(verified.sha256, expected_sha);
    assert_eq!(verified.content_type.as_deref(), Some("text/plain"));
    assert_eq!(verified.content_disposition.as_deref(), Some(disposition));

    // 2. Body longer than max_bytes stops at max_bytes + 1 without reading the 10 MiB body.
    let max_bytes = 1024_u64;
    let capped = tokio::time::timeout(
        Duration::from_secs(2),
        store.read_verified("blobs/o/b/a2", max_bytes),
    )
    .await
    .expect("read_verified must return promptly without draining 10 MiB")
    .unwrap();
    assert_eq!(capped.length, max_bytes + 1);
    assert_eq!(
        capped.content_type.as_deref(),
        Some("application/octet-stream")
    );
    assert!(
        bytes_sent.load(Ordering::SeqCst) < ten_mib,
        "mock sent {} bytes out of {ten_mib}",
        bytes_sent.load(Ordering::SeqCst)
    );
    stop.notify_one();

    // 3. Mid-body close / reset returns Upstream error, never a short VerifiedObject.
    let reset_err = store.read_verified("blobs/o/b/a3", 100).await.unwrap_err();
    assert!(
        matches!(reset_err, StoreError::Upstream(_)),
        "{reset_err:?}"
    );
}

#[tokio::test]
async fn delete_204_succeeds_and_sends_signed_delete() {
    let mock = MockS3::start(vec![raw_response("204 No Content", &[], b"")]).await;
    let store = build_store(mock.endpoint(), "ap-southeast-3");

    store.delete("uploads/org-2/blob-9").await.unwrap();

    let recorded = mock.requests();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].method, "DELETE");
    assert_eq!(recorded[0].path, "/achilles-test/uploads/org-2/blob-9");
    assert_eq!(recorded[0].header("host"), Some(mock.host_port().as_str()));
    let auth = recorded[0].header("authorization").unwrap();
    assert!(auth.contains("/ap-southeast-3/s3/aws4_request,"), "{auth}");
}
