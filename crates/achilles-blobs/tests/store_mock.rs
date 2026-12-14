#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! In-process mock S3 HTTP server tests for [`achilles_blobs::S3ObjectStore`].

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_blobs::{ListedObject, ListedPage, ObjectStore, S3ObjectStore, StoreError};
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
    /// Delays before headers and/or between body chunks to test per-frame idle timeouts.
    Trickle {
        header_delay: Duration,
        headers: String,
        chunks: Vec<(Duration, Vec<u8>)>,
    },
    /// Streams `total_len` bytes without holding the body in memory: `first_chunk`, then
    /// `repeat_chunk` repeated (the last write truncated to land exactly on `total_len`).
    Streamed {
        total_len: u64,
        content_type: String,
        first_chunk: Vec<u8>,
        repeat_chunk: Vec<u8>,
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
                let queue = Arc::clone(&queue);
                let reqs_bg = Arc::clone(&reqs_bg);
                tokio::spawn(async move {
                    let Some(req) = read_http_request(&mut sock).await else {
                        return;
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
                        Some(MockResponse::Trickle {
                            header_delay,
                            headers,
                            chunks,
                        }) => {
                            if !header_delay.is_zero() {
                                tokio::time::sleep(header_delay).await;
                            }
                            if sock.write_all(headers.as_bytes()).await.is_ok() {
                                let _ = sock.flush().await;
                                for (delay, data) in chunks {
                                    if !delay.is_zero() {
                                        tokio::time::sleep(delay).await;
                                    }
                                    if sock.write_all(&data).await.is_err() {
                                        break;
                                    }
                                    let _ = sock.flush().await;
                                }
                            }
                            let _ = sock.shutdown().await;
                        }
                        Some(MockResponse::Streamed {
                            total_len,
                            content_type,
                            first_chunk,
                            repeat_chunk,
                        }) => {
                            let headers = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {total_len}\r\nContent-Type: {content_type}\r\nConnection: close\r\n\r\n"
                            );
                            if sock.write_all(headers.as_bytes()).await.is_ok() {
                                let mut remaining = total_len;
                                let mut first = true;
                                while remaining > 0 {
                                    let chunk: &[u8] =
                                        if first { &first_chunk } else { &repeat_chunk };
                                    first = false;
                                    let take = usize::try_from(
                                        u64::try_from(chunk.len())
                                            .unwrap_or(u64::MAX)
                                            .min(remaining),
                                    )
                                    .unwrap_or(usize::MAX);
                                    if sock.write_all(&chunk[..take]).await.is_err() {
                                        break;
                                    }
                                    remaining -= u64::try_from(take).unwrap_or(u64::MAX);
                                }
                                let _ = sock.flush().await;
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
                });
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

#[tokio::test]
async fn read_verified_maps_404_to_missing_and_5xx_to_upstream() {
    let mock = MockS3::start(vec![
        raw_response(
            "404 Not Found",
            &[],
            b"<Error><Code>NoSuchKey</Code></Error>",
        ),
        raw_response("500 Internal Server Error", &[], b""),
        raw_response("503 Service Unavailable", &[], b""),
    ])
    .await;
    let store = build_store(mock.endpoint(), "us-east-1");

    assert_eq!(
        store.read_verified("egress/missing.mp4", 1024).await,
        Err(StoreError::Missing)
    );
    assert!(matches!(
        store.read_verified("egress/err500.mp4", 1024).await,
        Err(StoreError::Upstream(_))
    ));
    assert!(matches!(
        store.read_verified("egress/err503.mp4", 1024).await,
        Err(StoreError::Upstream(_))
    ));
}

#[tokio::test]
async fn read_verified_enforces_per_frame_idle_timeout_while_allowing_trickle() {
    let trickle_chunks: Vec<(Duration, Vec<u8>)> = (0..5)
        .map(|i| (Duration::from_millis(45), vec![b'A' + i; 16]))
        .collect();
    let expected_trickle: Vec<u8> = (0..5).flat_map(|i| vec![b'A' + i; 16]).collect();
    let expected_sha: [u8; 32] = Sha256::digest(&expected_trickle).into();

    let mock = MockS3::start(vec![
        // 1. Stalled before headers arrive.
        MockResponse::Trickle {
            header_delay: Duration::from_millis(450),
            headers: "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n"
                .to_owned(),
            chunks: vec![(Duration::ZERO, b"late".to_vec())],
        },
        // 2. Headers arrive promptly, first frame arrives, then second frame stalls past idle.
        MockResponse::Trickle {
            header_delay: Duration::ZERO,
            headers: "HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n"
                .to_owned(),
            chunks: vec![
                (Duration::ZERO, b"hello".to_vec()),
                (Duration::from_millis(450), b"world".to_vec()),
            ],
        },
        // 3. Slow trickling stream: 5 * 45ms = 225ms > 150ms idle timeout, each gap < 150ms.
        MockResponse::Trickle {
            header_delay: Duration::from_millis(20),
            headers: format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: video/mp4\r\nConnection: close\r\n\r\n",
                expected_trickle.len()
            ),
            chunks: trickle_chunks,
        },
        // 4. A 200ms pause: plain read_verified applies no per-frame idle timeout, so it must
        //    succeed where a 150ms frame timeout (as used by read_verified_stream) would fail.
        MockResponse::Trickle {
            header_delay: Duration::ZERO,
            headers: "HTTP/1.1 200 OK\r\nContent-Length: 8\r\nContent-Type: video/mp4\r\nConnection: close\r\n\r\n"
                .to_owned(),
            chunks: vec![(Duration::from_millis(200), b"slowdown".to_vec())],
        },
    ])
    .await;

    let store = build_store(mock.endpoint(), "us-east-1");

    assert_eq!(
        store
            .read_verified_stream("egress/stall-head.mp4", 1024, Duration::from_millis(150))
            .await,
        Err(StoreError::Timeout)
    );
    assert_eq!(
        store
            .read_verified_stream("egress/stall-body.mp4", 1024, Duration::from_millis(150))
            .await,
        Err(StoreError::Timeout)
    );

    let ok = store
        .read_verified_stream("egress/trickle.mp4", 1024, Duration::from_millis(150))
        .await
        .unwrap();
    assert_eq!(ok.length, expected_trickle.len() as u64);
    assert_eq!(ok.sha256, expected_sha);
    assert_eq!(ok.content_type.as_deref(), Some("video/mp4"));

    // BlobService::complete goes through read_verified, which must keep waiting past any
    // server-object frame timeout instead of inheriting one.
    let slow = store
        .read_verified("egress/slow-pause.mp4", 1024)
        .await
        .unwrap();
    let expected_slow_sha: [u8; 32] = Sha256::digest(b"slowdown").into();
    assert_eq!(slow.length, 8);
    assert_eq!(slow.sha256, expected_slow_sha);
    assert_eq!(slow.content_type.as_deref(), Some("video/mp4"));
}

#[tokio::test]
async fn list_prefix_signs_query_pages_unescapes_xml_and_rejects_malformed_or_oversized() {
    let page1_xml = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
        "<ListBucketResult xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">",
        "<Name>achilles-test</Name>",
        "<Prefix>egress/</Prefix>",
        "<IsTruncated>true</IsTruncated>",
        "<NextContinuationToken>tok&amp;1&lt;next&gt;</NextContinuationToken>",
        "<Contents>",
        "<Key>egress/a&amp;b&lt;c&gt;&quot;d&apos;e&#32;&#x2F;1.mp4</Key>",
        "<LastModified>2026-12-03T10:00:00.000Z</LastModified>",
        "<Size>1234</Size>",
        "</Contents>",
        "<Contents>",
        "<Key>egress/2.mp4</Key>",
        "<LastModified>2026-12-03T10:00:00+00:00</LastModified>",
        "<Size>0</Size>",
        "</Contents>",
        "</ListBucketResult>",
    );
    let page2_xml = concat!(
        "<ListBucketResult>",
        "<IsTruncated>false</IsTruncated>",
        "<Contents>",
        "<Key>egress/3.mp4</Key>",
        "<LastModified>2026-12-03T10:00:00.45-00:00</LastModified>",
        "<Size>4294967296</Size>",
        "</Contents>",
        "</ListBucketResult>",
    );
    let empty_xml = "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>";
    let missing_token_xml = "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>";
    let truncated_xml = "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a</Key>";
    let oversized_body = vec![b' '; 8 * 1024 * 1024 + 1];

    let mock = MockS3::start(vec![
        raw_response(
            "200 OK",
            &[("Content-Type", "application/xml")],
            page1_xml.as_bytes(),
        ),
        raw_response(
            "200 OK",
            &[("Content-Type", "application/xml")],
            page2_xml.as_bytes(),
        ),
        raw_response(
            "200 OK",
            &[("Content-Type", "application/xml")],
            empty_xml.as_bytes(),
        ),
        raw_response("503 Service Unavailable", &[], b"busy"),
        raw_response(
            "200 OK",
            &[("Content-Type", "application/xml")],
            missing_token_xml.as_bytes(),
        ),
        raw_response(
            "200 OK",
            &[("Content-Type", "application/xml")],
            truncated_xml.as_bytes(),
        ),
        raw_response(
            "200 OK",
            &[("Content-Type", "application/xml")],
            &oversized_body,
        ),
    ])
    .await;

    let store = build_store(mock.endpoint(), "us-east-1");

    let page1 = store.list_prefix("egress/", None).await.unwrap();
    assert_eq!(
        page1,
        ListedPage {
            objects: vec![
                ListedObject {
                    key: "egress/a&b<c>\"d'e /1.mp4".to_owned(),
                    last_modified_ms: 1_796_292_000_000,
                    size: 1234,
                },
                ListedObject {
                    key: "egress/2.mp4".to_owned(),
                    last_modified_ms: 1_796_292_000_000,
                    size: 0,
                },
            ],
            next_continuation_token: Some("tok&1<next>".to_owned()),
        }
    );

    let page2 = store
        .list_prefix("egress/", page1.next_continuation_token.as_deref())
        .await
        .unwrap();
    assert_eq!(
        page2,
        ListedPage {
            objects: vec![ListedObject {
                key: "egress/3.mp4".to_owned(),
                last_modified_ms: 1_796_292_000_450,
                size: 4_294_967_296,
            }],
            next_continuation_token: None,
        }
    );

    let empty = store.list_prefix("empty/", None).await.unwrap();
    assert_eq!(
        empty,
        ListedPage {
            objects: vec![],
            next_continuation_token: None,
        }
    );

    for label in ["503", "missing-token", "truncated-xml", "oversized"] {
        let err = store.list_prefix("bad/", None).await.unwrap_err();
        assert!(matches!(err, StoreError::Upstream(_)), "{label}: {err:?}");
    }

    let recorded = mock.requests();
    assert_eq!(recorded[0].method, "GET");
    assert_eq!(
        recorded[0].path,
        "/achilles-test?list-type=2&prefix=egress%2F"
    );
    assert!(
        recorded[0]
            .header("authorization")
            .unwrap()
            .starts_with("AWS4-HMAC-SHA256 ")
    );
    assert_eq!(recorded[1].method, "GET");
    assert_eq!(
        recorded[1].path,
        "/achilles-test?continuation-token=tok%261%3Cnext%3E&list-type=2&prefix=egress%2F"
    );
}

#[cfg(target_os = "linux")]
fn proc_memory_kb() -> (u64, u64) {
    let status = std::fs::read_to_string("/proc/self/status").expect("read /proc/self/status");
    let mut rss_kb = 0u64;
    let mut hwm_kb = 0u64;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            rss_kb = rest
                .split_whitespace()
                .next()
                .expect("VmRSS value")
                .parse()
                .expect("VmRSS parses");
        }
        if let Some(rest) = line.strip_prefix("VmHWM:") {
            hwm_kb = rest
                .split_whitespace()
                .next()
                .expect("VmHWM value")
                .parse()
                .expect("VmHWM parses");
        }
    }
    (rss_kb, hwm_kb)
}

#[tokio::test]
async fn read_verified_streams_multi_megabyte_body_with_flat_memory() {
    const CHUNK: usize = 64 * 1024;
    const TOTAL: u64 = 32 * 1024 * 1024;
    const CAPPED_MAX: u64 = 1024 * 1024;

    // Deterministic 64 KiB chunks: hashing them one by one precomputes the expected
    // digest without ever materialising the 32 MiB body the server streams.
    let pattern_chunk = |header: bool| {
        let mut chunk = vec![0u8; CHUNK];
        for (i, byte) in chunk.iter_mut().enumerate() {
            *byte = ((i % 251) + 1) as u8;
        }
        if header {
            chunk[0..4].copy_from_slice(&[0, 0, 0, 0x18]);
            chunk[4..8].copy_from_slice(b"ftyp");
            chunk[8..12].copy_from_slice(b"isom");
        }
        chunk
    };
    let first_chunk = pattern_chunk(true);
    let repeat_chunk = pattern_chunk(false);
    let chunk_count = usize::try_from(TOTAL / CHUNK as u64).unwrap();
    let mut hasher = Sha256::new();
    hasher.update(&first_chunk);
    for _ in 1..chunk_count {
        hasher.update(&repeat_chunk);
    }
    let expected_sha: [u8; 32] = hasher.finalize().into();

    let mock = MockS3::start(vec![
        MockResponse::Streamed {
            total_len: TOTAL,
            content_type: "video/mp4".to_owned(),
            first_chunk: first_chunk.clone(),
            repeat_chunk: repeat_chunk.clone(),
        },
        MockResponse::Streamed {
            total_len: TOTAL,
            content_type: "video/mp4".to_owned(),
            first_chunk,
            repeat_chunk,
        },
    ])
    .await;
    let store = build_store(mock.endpoint(), "us-east-1");

    // One byte over the cap reports max + 1 promptly, stopping early on a 32 MiB stream.
    let capped = tokio::time::timeout(
        Duration::from_secs(10),
        store.read_verified("egress/capped.mp4", CAPPED_MAX),
    )
    .await
    .expect("capped read must return promptly")
    .unwrap();
    assert_eq!(capped.length, CAPPED_MAX + 1);

    #[cfg(target_os = "linux")]
    let (rss_before, hwm_before) = proc_memory_kb();

    let verified = store
        .read_verified("egress/stream.mp4", TOTAL)
        .await
        .unwrap();
    assert_eq!(verified.length, TOTAL);
    assert_eq!(verified.sha256, expected_sha);
    assert_eq!(
        achilles_blobs::sniff::detect(&verified.prefix),
        Some("video/mp4")
    );

    // Peak RSS growth across the 32 MiB stream stays below the body size: a buffering
    // reader would grow by at least 32 MiB here.
    #[cfg(target_os = "linux")]
    {
        let (rss_after, hwm_after) = proc_memory_kb();
        let growth_kb = hwm_after.saturating_sub(hwm_before);
        assert!(
            growth_kb < 32 * 1024,
            "peak RSS grew {growth_kb} KiB (VmRSS {rss_before} -> {rss_after} KiB, VmHWM {hwm_before} -> {hwm_after} KiB) while streaming 32 MiB"
        );
    }
}
