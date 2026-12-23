//! An in-process S3 server that follows R2's multipart rules. It computes every SigV4 signature
//! itself, for headers and for query strings, and keeps everything in memory.

#![allow(dead_code, reason = "each test target uses its own part of the mock")]

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_blobs::sigv4::{self, Credentials};
use achilles_core::s3_config::S3Config;
use achilles_core::time::{days_from_civil, format_epoch_ms};
use percent_encoding::percent_decode_str;
use sha2_011::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

pub const BUCKET: &str = "r2-mock";
pub const REGION: &str = "auto";
pub const ACCESS_KEY_ID: &str = "r2-mock-key";
pub const SECRET_ACCESS_KEY: &str = "r2-mock-secret";

#[derive(Clone, Copy, Debug)]
pub struct Options {
    /// The least a part before the last may hold. R2's is 5 MiB; a test may lower it to stay fast.
    pub min_part_size: u64,
    /// Entries per page of the two multipart listings.
    pub page_size: usize,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            min_part_size: 5 * 1024 * 1024,
            page_size: 1_000,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Object {
    pub bytes: Vec<u8>,
    pub content_type: Option<String>,
    pub content_disposition: Option<String>,
}

struct Upload {
    key: String,
    content_type: Option<String>,
    content_disposition: Option<String>,
    initiated_ms: i64,
    /// Part number to its bytes and the time it arrived.
    parts: BTreeMap<u32, (Vec<u8>, i64)>,
}

#[derive(Default)]
struct State {
    objects: HashMap<String, Object>,
    uploads: BTreeMap<String, Upload>,
    created: u64,
    delay: Duration,
    drop_answers: u32,
    unavailable: u32,
    canned: VecDeque<(u16, String)>,
    /// The request line and headers of everything received.
    requests: Vec<String>,
    error_codes: Vec<String>,
}

/// One request as received, or one answer as read by [`send`].
#[derive(Debug)]
pub struct Message {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Message {
    #[must_use]
    pub fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }

    #[must_use]
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

struct Received {
    method: String,
    path: String,
    query: Vec<(String, String)>,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Received {
    fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }

    fn query(&self, name: &str) -> Option<&str> {
        header(&self.query, name)
    }
}

fn header<'a>(pairs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    pairs
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

enum Signature {
    Valid,
    Expired,
    Refused,
}

pub struct R2Mock {
    endpoint: String,
    state: Arc<Mutex<State>>,
    server: JoinHandle<()>,
}

impl Drop for R2Mock {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl R2Mock {
    pub async fn start(options: Options) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(Mutex::new(State::default()));
        let shared = Arc::clone(&state);
        let server = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                tokio::spawn(serve(socket, Arc::clone(&shared), options));
            }
        });
        Self {
            endpoint,
            state,
            server,
        }
    }

    #[must_use]
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    /// Settings that point a store or a service at this mock.
    #[must_use]
    pub fn config(&self) -> S3Config {
        S3Config {
            endpoint: self.endpoint.clone(),
            public_endpoint: self.endpoint.clone(),
            bucket: BUCKET.to_owned(),
            region: REGION.to_owned(),
            access_key_id: ACCESS_KEY_ID.to_owned(),
            secret_access_key: SECRET_ACCESS_KEY.to_owned(),
            timeout: Duration::from_secs(30),
            upload_ttl: Duration::from_secs(900),
            download_ttl: Duration::from_secs(300),
            max_size_bytes: 26_214_400,
        }
    }

    #[must_use]
    pub fn credentials(&self) -> Credentials {
        credentials()
    }

    /// Holds back every later answer by `delay`.
    pub fn delay_answers(&self, delay: Duration) {
        self.state().delay = delay;
    }

    /// Does the work of the next `count` requests and closes the connection without answering.
    pub fn drop_next_answers(&self, count: u32) {
        self.state().drop_answers = count;
    }

    /// Answers `503` to the next `count` requests without doing their work.
    pub fn unavailable_for(&self, count: u32) {
        self.state().unavailable = count;
    }

    /// Answers the next request with `status` and `body` as given, without doing its work.
    pub fn answer_next(&self, status: u16, body: &str) {
        self.state().canned.push_back((status, body.to_owned()));
    }

    #[must_use]
    pub fn object(&self, key: &str) -> Option<Object> {
        self.state().objects.get(key).cloned()
    }

    /// The ids of the uploads neither completed nor aborted.
    #[must_use]
    pub fn unfinished(&self) -> Vec<String> {
        self.state().uploads.keys().cloned().collect()
    }

    #[must_use]
    pub fn requests(&self) -> Vec<String> {
        self.state().requests.clone()
    }

    /// The S3 error code of each refusal so far.
    #[must_use]
    pub fn error_codes(&self) -> Vec<String> {
        self.state().error_codes.clone()
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }
}

fn credentials() -> Credentials {
    Credentials {
        access_key_id: ACCESS_KEY_ID.to_owned(),
        secret_access_key: SECRET_ACCESS_KEY.to_owned(),
        region: REGION.to_owned(),
    }
}

/// Sends one request and reads the whole answer: a test's stand-in for the browser.
pub async fn send(method: &str, url: &str, headers: &[(&str, &str)], body: &[u8]) -> Message {
    let (host, target) = url
        .strip_prefix("http://")
        .unwrap()
        .split_once('/')
        .unwrap();
    let mut head = format!(
        "{method} /{target} HTTP/1.1\r\nhost: {host}\r\nconnection: close\r\ncontent-length: {}\r\n",
        body.len()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let mut socket = TcpStream::connect(host).await.unwrap();
    socket.write_all(head.as_bytes()).await.unwrap();
    socket.write_all(body).await.unwrap();
    let mut raw = Vec::new();
    socket.read_to_end(&mut raw).await.unwrap();
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8_lossy(&raw[..end]).into_owned();
    let mut lines = head.split("\r\n");
    let status = lines.next().unwrap().split(' ').nth(1).unwrap();
    Message {
        status: status.parse().unwrap(),
        headers: parse_headers(lines),
        body: raw[end + 4..].to_vec(),
    }
}

fn parse_headers<'a>(lines: impl Iterator<Item = &'a str>) -> Vec<(String, String)> {
    lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_owned()))
        .collect()
}

async fn read_request(socket: &mut TcpStream) -> Option<(String, Received)> {
    let mut raw = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    let end = loop {
        if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            break end;
        }
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        raw.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&raw[..end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut request_line = lines.next()?.split(' ');
    let method = request_line.next()?.to_owned();
    let target = request_line.next()?;
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let decode = |raw: &str| percent_decode_str(raw).decode_utf8_lossy().into_owned();
    let query = query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            (decode(name), decode(value))
        })
        .collect();
    let headers = parse_headers(lines);
    let length: usize = header(&headers, "content-length").map_or(0, |v| v.parse().unwrap_or(0));
    let mut body = raw.split_off(end + 4);
    while body.len() < length {
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(length);
    let request = Received {
        method,
        path: decode(path),
        query,
        headers,
        body,
    };
    Some((head, request))
}

async fn serve(mut socket: TcpStream, state: Arc<Mutex<State>>, options: Options) {
    let Some((head, request)) = read_request(&mut socket).await else {
        return;
    };
    let (answer, cors, delay, dropped) = {
        let mut state = state.lock().unwrap();
        state.requests.push(head);
        let (answer, cors) = if state.unavailable > 0 {
            state.unavailable -= 1;
            (state.refuse(503, "ServiceUnavailable"), true)
        } else if let Some((status, body)) = state.canned.pop_front() {
            (answer(status, body.into_bytes()), true)
        } else {
            match signature(&request) {
                Signature::Valid => (state.handle(&request, options), true),
                // R2 sends no CORS header with this one, so a browser sees only a network error.
                Signature::Expired => (state.refuse(403, "AccessDenied"), false),
                Signature::Refused => (state.refuse(403, "SignatureDoesNotMatch"), true),
            }
        };
        let dropped = state.drop_answers > 0;
        state.drop_answers = state.drop_answers.saturating_sub(1);
        (answer, cors, state.delay, dropped)
    };
    tokio::time::sleep(delay).await;
    if dropped {
        return;
    }
    let mut head = format!("HTTP/1.1 {} Mock\r\nconnection: close\r\n", answer.status);
    if answer.header("content-length").is_none() {
        head.push_str(&format!("content-length: {}\r\n", answer.body.len()));
    }
    if cors {
        head.push_str("access-control-allow-origin: *\r\naccess-control-expose-headers: ETag\r\n");
    }
    for (name, value) in &answer.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let _ = socket.write_all(head.as_bytes()).await;
    if request.method != "HEAD" {
        let _ = socket.write_all(&answer.body).await;
    }
    let _ = socket.shutdown().await;
}

fn answer(status: u16, body: Vec<u8>) -> Message {
    Message {
        status,
        headers: Vec::new(),
        body,
    }
}

pub fn parse_amz_date(raw: &str) -> Option<SystemTime> {
    let field = |from: usize, to: usize| raw.get(from..to)?.parse::<i64>().ok();
    let days = days_from_civil(field(0, 4)?, field(4, 6)?, field(6, 8)?);
    let secs = days * 86_400 + field(9, 11)? * 3_600 + field(11, 13)? * 60 + field(13, 15)?;
    Some(UNIX_EPOCH + Duration::from_secs(u64::try_from(secs).ok()?))
}

fn signature(request: &Received) -> Signature {
    let check = || -> Option<Signature> {
        let endpoint = format!("http://{}", request.header("host")?);
        let presigned = request.query("X-Amz-Signature");
        let authorization = request.header("authorization");
        let signed = match presigned {
            Some(_) => request.query("X-Amz-SignedHeaders")?,
            None => {
                let (_, rest) = authorization?.split_once("SignedHeaders=")?;
                rest.split_once(',')?.0
            }
        };
        let mut headers = Vec::new();
        for name in signed.split(';') {
            if !matches!(name, "host" | "x-amz-date" | "x-amz-content-sha256") {
                headers.push((name, request.header(name)?));
            }
        }
        let query: Vec<(&str, &str)> = request
            .query
            .iter()
            .filter(|(name, _)| !name.starts_with("X-Amz-"))
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        let to_sign = sigv4::Request {
            method: &request.method,
            endpoint: &endpoint,
            path: &request.path,
            query: &query,
            headers: &headers,
        };
        let valid = if let Some(signature) = presigned {
            let date = parse_amz_date(request.query("X-Amz-Date")?)?;
            let expires = Duration::from_secs(request.query("X-Amz-Expires")?.parse().ok()?);
            if SystemTime::now() > date + expires {
                return Some(Signature::Expired);
            }
            sigv4::presign_url(&credentials(), &to_sign, expires, date)
                .ends_with(&format!("&X-Amz-Signature={signature}"))
        } else {
            let date = parse_amz_date(request.header("x-amz-date")?)?;
            let payload = request.header("x-amz-content-sha256")?;
            if payload != hex::encode(Sha256::digest(&request.body)) {
                return Some(Signature::Refused);
            }
            sigv4::sign_headers_with_payload(&credentials(), &to_sign, date, payload)
                .iter()
                .any(|(name, value)| {
                    name == "authorization" && Some(value.as_str()) == authorization
                })
        };
        Some(if valid {
            Signature::Valid
        } else {
            Signature::Refused
        })
    };
    check().unwrap_or(Signature::Refused)
}

fn now_ms() -> i64 {
    let elapsed = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    i64::try_from(elapsed.as_millis()).unwrap()
}

fn etag(bytes: &[u8]) -> String {
    format!("\"{}\"", &hex::encode(Sha256::digest(bytes))[..32])
}

fn escape(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn leaf<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let (_, rest) = xml.split_once(&format!("<{tag}>"))?;
    Some(rest.split_once(&format!("</{tag}>"))?.0)
}

fn xml(root: &str, inner: &str) -> Message {
    let body = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <{root} xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">{inner}</{root}>"
    );
    answer(200, body.into_bytes())
}

impl State {
    fn refuse(&mut self, status: u16, code: &str) -> Message {
        self.error_codes.push(code.to_owned());
        let body = format!("<Error><Code>{code}</Code><Message>mock</Message></Error>");
        answer(status, body.into_bytes())
    }

    fn handle(&mut self, request: &Received, options: Options) -> Message {
        let path = request.path.trim_start_matches('/');
        let (bucket, key) = path.split_once('/').unwrap_or((path, ""));
        if bucket != BUCKET {
            return self.refuse(404, "NoSuchBucket");
        }
        let upload_id = request.query("uploadId");
        let creating = request.query("uploads").is_some();
        match (request.method.as_str(), upload_id) {
            ("GET", None) if key.is_empty() && creating => self.list_uploads(request, options),
            _ if key.is_empty() => self.refuse(501, "NotImplemented"),
            ("POST", None) if creating => self.create(key, request),
            ("PUT", Some(id)) => self.put_part(key, id, request),
            ("POST", Some(id)) => self.complete(key, id, request, options),
            ("DELETE", Some(id)) => self.abort(key, id),
            ("GET", Some(id)) => self.list_parts(key, id, request, options),
            ("PUT", None) if request.header("x-amz-copy-source").is_none() => {
                self.objects.insert(
                    key.to_owned(),
                    Object {
                        bytes: request.body.clone(),
                        content_type: request.header("content-type").map(str::to_owned),
                        content_disposition: request
                            .header("content-disposition")
                            .map(str::to_owned),
                    },
                );
                answer(200, Vec::new())
            }
            ("GET" | "HEAD", None) => self.read(key, request),
            ("DELETE", None) => {
                self.objects.remove(key);
                answer(204, Vec::new())
            }
            _ => self.refuse(501, "NotImplemented"),
        }
    }

    fn create(&mut self, key: &str, request: &Received) -> Message {
        if request.header("content-length").is_none() {
            return self.refuse(411, "MissingContentLength");
        }
        self.created += 1;
        // Ids are opaque: these carry characters a client must encode.
        let id = format!("upload+{:04}/=", self.created);
        self.uploads.insert(
            id.clone(),
            Upload {
                key: key.to_owned(),
                content_type: request.header("content-type").map(str::to_owned),
                content_disposition: request.header("content-disposition").map(str::to_owned),
                initiated_ms: now_ms(),
                parts: BTreeMap::new(),
            },
        );
        xml(
            "InitiateMultipartUploadResult",
            &format!(
                "<Bucket>{BUCKET}</Bucket><Key>{}</Key><UploadId>{id}</UploadId>",
                escape(key)
            ),
        )
    }

    fn upload(&mut self, key: &str, id: &str) -> Option<&mut Upload> {
        self.uploads.get_mut(id).filter(|upload| upload.key == key)
    }

    fn put_part(&mut self, key: &str, id: &str, request: &Received) -> Message {
        let number = request.query("partNumber").and_then(|n| n.parse().ok());
        let Some(number @ 1..=10_000u32) = number else {
            return self.refuse(400, "InvalidArgument");
        };
        let Some(upload) = self.upload(key, id) else {
            return self.refuse(404, "NoSuchUpload");
        };
        upload
            .parts
            .insert(number, (request.body.clone(), now_ms()));
        let mut answer = answer(200, Vec::new());
        answer
            .headers
            .push(("etag".to_owned(), etag(&request.body)));
        answer
    }

    fn complete(&mut self, key: &str, id: &str, request: &Received, options: Options) -> Message {
        let text = String::from_utf8_lossy(&request.body).into_owned();
        let named: Option<Vec<(u32, String)>> = text
            .split("<Part>")
            .skip(1)
            .map(|block| {
                let number = leaf(block, "PartNumber")?.parse().ok()?;
                let etag = leaf(block, "ETag")?
                    .replace("&quot;", "\"")
                    .replace("&lt;", "<")
                    .replace("&gt;", ">")
                    .replace("&amp;", "&");
                Some((number, etag))
            })
            .collect();
        let Some(upload) = self.upload(key, id) else {
            return self.refuse(404, "NoSuchUpload");
        };
        let Some(named) = named.filter(|named| !named.is_empty()) else {
            return self.refuse(400, "MalformedXML");
        };
        if !named.windows(2).all(|pair| pair[0].0 < pair[1].0) {
            return self.refuse(400, "InvalidPartOrder");
        }
        let mut chosen = Vec::new();
        for (number, tag) in &named {
            match upload.parts.get(number) {
                Some((bytes, _)) if etag(bytes) == *tag => chosen.push(bytes),
                _ => return self.refuse(400, "InvalidPart"),
            }
        }
        let (_, before_last) = chosen.split_last().unwrap();
        if before_last
            .iter()
            .any(|part| (part.len() as u64) < options.min_part_size)
        {
            return self.refuse(400, "EntityTooSmall");
        }
        if !before_last.windows(2).all(|p| p[0].len() == p[1].len()) {
            return self.refuse(400, "InvalidArgument");
        }
        let object = Object {
            bytes: chosen.into_iter().flatten().copied().collect(),
            content_type: upload.content_type.clone(),
            content_disposition: upload.content_disposition.clone(),
        };
        let tag = escape(&etag(&object.bytes));
        self.objects.insert(key.to_owned(), object);
        self.uploads.remove(id);
        xml(
            "CompleteMultipartUploadResult",
            &format!("<Key>{}</Key><ETag>{tag}</ETag>", escape(key)),
        )
    }

    fn abort(&mut self, key: &str, id: &str) -> Message {
        if self.upload(key, id).is_none() {
            return self.refuse(404, "NoSuchUpload");
        }
        self.uploads.remove(id);
        answer(204, Vec::new())
    }

    fn list_parts(&mut self, key: &str, id: &str, request: &Received, options: Options) -> Message {
        let marker: u32 = request
            .query("part-number-marker")
            .and_then(|m| m.parse().ok())
            .unwrap_or(0);
        let Some(upload) = self.upload(key, id) else {
            return self.refuse(404, "NoSuchUpload");
        };
        let after: Vec<_> = upload.parts.range(marker.saturating_add(1)..).collect();
        let truncated = after.len() > options.page_size;
        let mut inner = format!("<IsTruncated>{truncated}</IsTruncated>");
        for (number, (bytes, sent_ms)) in after.iter().take(options.page_size) {
            inner.push_str(&format!(
                "<Part><PartNumber>{number}</PartNumber><LastModified>{}</LastModified>\
                 <ETag>{}</ETag><Size>{}</Size></Part>",
                format_epoch_ms(*sent_ms),
                escape(&etag(bytes)),
                bytes.len()
            ));
        }
        if truncated && let Some((last, _)) = after.get(options.page_size - 1) {
            inner.push_str(&format!(
                "<NextPartNumberMarker>{last}</NextPartNumberMarker>"
            ));
        }
        xml("ListPartsResult", &inner)
    }

    fn list_uploads(&mut self, request: &Received, options: Options) -> Message {
        let prefix = request.query("prefix").unwrap_or("");
        let key_marker = request.query("key-marker");
        let id_marker = request.query("upload-id-marker");
        let mut matching: Vec<(&str, &str, i64)> = self
            .uploads
            .iter()
            .filter(|(_, upload)| upload.key.starts_with(prefix))
            .map(|(id, upload)| (upload.key.as_str(), id.as_str(), upload.initiated_ms))
            .filter(|(key, id, _)| match (key_marker, id_marker) {
                (Some(after_key), Some(after_id)) => (*key, *id) > (after_key, after_id),
                (Some(after_key), None) => *key > after_key,
                // R2 reads the id marker only beside a key marker.
                (None, _) => true,
            })
            .collect();
        matching.sort_unstable();
        let truncated = matching.len() > options.page_size;
        matching.truncate(options.page_size);
        let mut inner = format!("<IsTruncated>{truncated}</IsTruncated>");
        if truncated && let Some((key, id, _)) = matching.last() {
            inner.push_str(&format!(
                "<NextKeyMarker>{}</NextKeyMarker><NextUploadIdMarker>{id}</NextUploadIdMarker>",
                escape(key)
            ));
        }
        for (key, id, initiated_ms) in matching {
            inner.push_str(&format!(
                "<Upload><Key>{}</Key><UploadId>{id}</UploadId><Initiated>{}</Initiated></Upload>",
                escape(key),
                format_epoch_ms(initiated_ms)
            ));
        }
        xml("ListMultipartUploadsResult", &inner)
    }

    fn read(&mut self, key: &str, request: &Received) -> Message {
        let Some(object) = self.objects.get(key).cloned() else {
            return self.refuse(404, "NoSuchKey");
        };
        let total = object.bytes.len();
        let range = request.header("range").and_then(|raw| {
            let (first, last) = raw.strip_prefix("bytes=")?.split_once('-')?;
            let first: usize = first.parse().ok()?;
            let last: usize = last
                .parse()
                .unwrap_or(usize::MAX)
                .min(total.checked_sub(1)?);
            (first <= last).then_some((first, last))
        });
        let mut message = match range {
            Some((first, last)) => {
                let mut partial = answer(206, object.bytes[first..=last].to_vec());
                partial.headers.push((
                    "content-range".to_owned(),
                    format!("bytes {first}-{last}/{total}"),
                ));
                partial
            }
            None => answer(200, object.bytes),
        };
        if request.method == "HEAD" {
            message
                .headers
                .push(("content-length".to_owned(), message.body.len().to_string()));
        }
        for (name, override_name, stored) in [
            ("content-type", "response-content-type", object.content_type),
            (
                "content-disposition",
                "response-content-disposition",
                object.content_disposition,
            ),
        ] {
            if let Some(value) = request.query(override_name).map(str::to_owned).or(stored) {
                message.headers.push((name.to_owned(), value));
            }
        }
        message
    }
}
