//! `LiveKitMediaPlane` (Twirp JSON over hyper/rustls) and `NoopMediaPlane`.

use std::collections::hash_map::RandomState;
use std::fmt;
use std::hash::{BuildHasher, Hasher};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_core::config::LiveKitKeys;
use bytes::Bytes;
use http::{HeaderValue, Method, Request, StatusCode, Uri};
use http_body_util::{BodyExt, Full};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use uuid::Uuid;

use super::jwt;
use crate::{BoxFuture, JoinGrant, JoinToken, MediaError, MediaPlane, RoomConfig};

const RPC_TIMEOUT: Duration = Duration::from_secs(5);
const MUTE_ALL_DEADLINE: Duration = Duration::from_secs(15);
const ROOM_SERVICE: &str = "livekit.RoomService";
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
const MAX_RESPONSE_BODY_BYTES: usize = 1024 * 1024;

static NOOP_FALLBACK_KEYS: OnceLock<LiveKitKeys> = OnceLock::new();

#[derive(Deserialize)]
struct TwirpErrorBody {
    code: Option<String>,
}

/// Shared Twirp JSON HTTP/TLS transport for LiveKit services.
pub(super) struct TwirpClient {
    client: Client<HttpsConnector<HttpConnector>, Full<Bytes>>,
    url: String,
    keys: LiveKitKeys,
}

impl TwirpClient {
    pub(super) fn new(url: &str, keys: LiveKitKeys) -> Result<Self, MediaError> {
        let trimmed = url.trim_end_matches('/').to_owned();
        let uri: Uri = trimmed
            .parse()
            .map_err(|err| MediaError::Transport(format!("invalid livekit url: {err}")))?;
        let scheme = uri.scheme_str();
        if !matches!(scheme, Some("http" | "https")) || uri.authority().is_none() {
            return Err(MediaError::Transport(
                "livekit url must be an http or https origin".to_owned(),
            ));
        }

        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let tls_config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|err| MediaError::Transport(format!("tls config failed: {err}")))?
            .with_root_certificates(roots)
            .with_no_client_auth();

        let connector = HttpsConnectorBuilder::new()
            .with_tls_config(tls_config)
            .https_or_http()
            .enable_http1()
            .build();
        let client = Client::builder(TokioExecutor::new()).build(connector);

        Ok(Self {
            client,
            url: trimmed,
            keys,
        })
    }

    pub(super) fn url(&self) -> &str {
        &self.url
    }

    pub(super) fn keys(&self) -> &LiveKitKeys {
        &self.keys
    }

    pub(super) async fn post_twirp(
        &self,
        service: &str,
        method_name: &str,
        body_json: serde_json::Value,
        video_grant: serde_json::Value,
        timeout: Duration,
    ) -> Result<(), MediaError> {
        self.post_twirp_raw(service, method_name, body_json, video_grant, timeout, None)
            .await
            .map(|_| ())
    }

    pub(super) async fn post_twirp_json<T: DeserializeOwned>(
        &self,
        service: &str,
        method_name: &str,
        body_json: serde_json::Value,
        video_grant: serde_json::Value,
        timeout: Duration,
    ) -> Result<T, MediaError> {
        let bytes = self
            .post_twirp_raw(
                service,
                method_name,
                body_json,
                video_grant,
                timeout,
                Some(MAX_RESPONSE_BODY_BYTES),
            )
            .await?;
        serde_json::from_slice(&bytes)
            .map_err(|err| MediaError::Transport(format!("twirp response parse: {err}")))
    }

    async fn post_twirp_raw(
        &self,
        service: &str,
        method_name: &str,
        body_json: serde_json::Value,
        video_grant: serde_json::Value,
        timeout: Duration,
        max_success_bytes: Option<usize>,
    ) -> Result<Vec<u8>, MediaError> {
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs().cast_signed())
            .unwrap_or(0);
        let token = jwt::issue_server_token(&self.keys, &video_grant, now_secs)?;

        let full_uri: Uri = format!("{}/twirp/{service}/{method_name}", self.url)
            .parse()
            .map_err(|err| MediaError::Transport(format!("invalid request uri: {err}")))?;
        let body_bytes = serde_json::to_vec(&body_json)
            .map_err(|err| MediaError::Transport(format!("twirp body serialize: {err}")))?;
        let auth_value = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|err| MediaError::Transport(format!("invalid auth header: {err}")))?;

        let req = Request::builder()
            .method(Method::POST)
            .uri(full_uri)
            .header(http::header::CONTENT_TYPE, "application/json")
            .header(http::header::AUTHORIZATION, auth_value)
            .body(Full::new(Bytes::from(body_bytes)))
            .map_err(|err| MediaError::Transport(format!("build request: {err}")))?;

        tokio::time::timeout(timeout, self.send_and_read(req, max_success_bytes))
            .await
            .map_err(|_| MediaError::Timeout)?
    }

    async fn send_and_read(
        &self,
        req: Request<Full<Bytes>>,
        max_success_bytes: Option<usize>,
    ) -> Result<Vec<u8>, MediaError> {
        let resp = self
            .client
            .request(req)
            .await
            .map_err(|err| MediaError::Transport(err.to_string()))?;
        let status = resp.status();
        if status.is_success() {
            let Some(limit) = max_success_bytes else {
                return Ok(Vec::new());
            };
            let mut body = resp.into_body();
            let mut buf = Vec::new();
            while let Some(frame) = body.frame().await {
                let frame = frame.map_err(|err| MediaError::Transport(err.to_string()))?;
                if let Ok(data) = frame.into_data() {
                    if buf.len().saturating_add(data.len()) > limit {
                        return Err(MediaError::Transport(
                            "twirp response body exceeded 1 MiB".to_owned(),
                        ));
                    }
                    buf.extend_from_slice(&data);
                }
            }
            return Ok(buf);
        }
        if status == StatusCode::NOT_FOUND {
            return Err(MediaError::NotFound);
        }

        let mut body = resp.into_body();
        let mut buf = Vec::new();
        while let Some(frame) = body.frame().await {
            let frame = frame.map_err(|err| MediaError::Transport(err.to_string()))?;
            if let Ok(data) = frame.into_data() {
                let remaining = MAX_ERROR_BODY_BYTES.saturating_sub(buf.len());
                if remaining == 0 {
                    break;
                }
                let take = data.len().min(remaining);
                if let Some(slice) = data.get(..take) {
                    buf.extend_from_slice(slice);
                }
            }
        }

        if let Ok(twirp_err) = serde_json::from_slice::<TwirpErrorBody>(&buf)
            && twirp_err.code.as_deref() == Some("not_found")
        {
            return Err(MediaError::NotFound);
        }

        Err(MediaError::Upstream(status.as_u16()))
    }
}

/// Real LiveKit media plane speaking Twirp JSON over HTTP/HTTPS.
pub struct LiveKitMediaPlane {
    twirp: TwirpClient,
    rpc_timeout: Duration,
    mute_all_deadline: Duration,
}

impl fmt::Debug for LiveKitMediaPlane {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LiveKitMediaPlane")
            .field("url", &self.twirp.url())
            .field("keys", &self.twirp.keys())
            .finish_non_exhaustive()
    }
}

impl LiveKitMediaPlane {
    /// Builds a LiveKit client targeting `url` with an explicit ring TLS provider.
    pub fn new(url: &str, keys: LiveKitKeys) -> Result<Self, MediaError> {
        Self::with_timeouts(url, keys, RPC_TIMEOUT, MUTE_ALL_DEADLINE)
    }

    #[cfg(test)]
    pub(super) fn with_timeout(
        url: &str,
        keys: LiveKitKeys,
        rpc_timeout: Duration,
    ) -> Result<Self, MediaError> {
        Self::with_timeouts(url, keys, rpc_timeout, rpc_timeout)
    }

    pub(super) fn with_timeouts(
        url: &str,
        keys: LiveKitKeys,
        rpc_timeout: Duration,
        mute_all_deadline: Duration,
    ) -> Result<Self, MediaError> {
        Ok(Self {
            twirp: TwirpClient::new(url, keys)?,
            rpc_timeout,
            mute_all_deadline,
        })
    }

    pub(super) fn mute_all_deadline(&self) -> Duration {
        self.mute_all_deadline
    }

    pub(super) async fn post_twirp(
        &self,
        method_name: &str,
        body_json: serde_json::Value,
        video_grant: serde_json::Value,
    ) -> Result<(), MediaError> {
        self.twirp
            .post_twirp(
                ROOM_SERVICE,
                method_name,
                body_json,
                video_grant,
                self.rpc_timeout,
            )
            .await
    }

    pub(super) async fn post_twirp_json<T: DeserializeOwned>(
        &self,
        method_name: &str,
        body_json: serde_json::Value,
        video_grant: serde_json::Value,
    ) -> Result<T, MediaError> {
        self.twirp
            .post_twirp_json(
                ROOM_SERVICE,
                method_name,
                body_json,
                video_grant,
                self.rpc_timeout,
            )
            .await
    }
}

impl MediaPlane for LiveKitMediaPlane {
    fn create_room<'a>(
        &'a self,
        room: &'a str,
        config: RoomConfig,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            let body = json!({
                "name": room,
                "emptyTimeout": config.empty_timeout_secs,
                "departureTimeout": config.departure_timeout_secs,
                "maxParticipants": config.max_participants,
            });
            self.post_twirp("CreateRoom", body, json!({ "roomCreate": true }))
                .await
        })
    }

    fn delete_room<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            self.post_twirp(
                "DeleteRoom",
                json!({ "room": room }),
                json!({ "roomCreate": true }),
            )
            .await
        })
    }

    fn remove_participant<'a>(
        &'a self,
        room: &'a str,
        identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            self.post_twirp(
                "RemoveParticipant",
                json!({ "room": room, "identity": identity }),
                json!({ "roomAdmin": true, "room": room }),
            )
            .await
        })
    }

    fn mute_participant<'a>(
        &'a self,
        room: &'a str,
        identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(super::mute::mute_participant(self, room, identity))
    }

    fn mute_all<'a>(
        &'a self,
        room: &'a str,
        keep_identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(super::mute::mute_all(self, room, keep_identity))
    }

    fn issue_join_token(
        &self,
        room: &str,
        grant: &JoinGrant,
        now_secs: i64,
    ) -> Result<JoinToken, MediaError> {
        jwt::issue_join_token(self.twirp.keys(), room, grant, now_secs)
    }
}

/// Development/test media plane whose RPCs succeed locally without a LiveKit server.
#[derive(Clone, Debug)]
pub struct NoopMediaPlane {
    keys: LiveKitKeys,
}

impl NoopMediaPlane {
    /// Uses `keys` when provided, or a random per-process secret with issuer `"noop"`.
    #[must_use]
    pub fn new(keys: Option<LiveKitKeys>) -> Self {
        let keys = keys.unwrap_or_else(|| {
            NOOP_FALLBACK_KEYS
                .get_or_init(|| {
                    let h1 = RandomState::new().build_hasher().finish();
                    let h2 = RandomState::new().build_hasher().finish();
                    let secret = format!("{}{h1:016x}{h2:016x}", Uuid::now_v7().simple());
                    LiveKitKeys {
                        api_key: "noop".to_owned(),
                        api_secret: secret,
                    }
                })
                .clone()
        });
        Self { keys }
    }
}

impl MediaPlane for NoopMediaPlane {
    fn create_room<'a>(
        &'a self,
        _room: &'a str,
        _config: RoomConfig,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn delete_room<'a>(&'a self, _room: &'a str) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn remove_participant<'a>(
        &'a self,
        _room: &'a str,
        _identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn mute_participant<'a>(
        &'a self,
        _room: &'a str,
        _identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn mute_all<'a>(
        &'a self,
        _room: &'a str,
        _keep_identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn issue_join_token(
        &self,
        room: &str,
        grant: &JoinGrant,
        now_secs: i64,
    ) -> Result<JoinToken, MediaError> {
        jwt::issue_join_token(&self.keys, room, grant, now_secs)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use super::*;
    use base64ct::{Base64UrlUnpadded, Encoding};
    use hmac::{KeyInit, Mac};
    use serde_json::Value;
    use sha2_011::Sha256;
    use tokio::net::TcpListener;

    struct CapturedRequest {
        path: String,
        content_type: Option<String>,
        authorization: Option<String>,
        body: Value,
    }

    fn test_keys() -> LiveKitKeys {
        LiveKitKeys {
            api_key: "APIstubkey".to_owned(),
            api_secret: "stub-secret-0123456789abcdef-0123456789".to_owned(),
        }
    }

    fn decode_and_verify_bearer(auth: &str, secret: &str) -> Value {
        let token = auth.strip_prefix("Bearer ").expect("Bearer prefix");
        let parts: Vec<&str> = token.split('.').collect();
        assert_eq!(parts.len(), 3);
        let mut mac = hmac::Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("{}.{}", parts[0], parts[1]).as_bytes());
        let sig = Base64UrlUnpadded::decode_vec(parts[2]).unwrap();
        mac.verify_slice(&sig).expect("valid server jwt signature");
        serde_json::from_slice(&Base64UrlUnpadded::decode_vec(parts[1]).unwrap()).unwrap()
    }

    async fn read_some(stream: &tokio::net::TcpStream, buf: &mut [u8]) -> usize {
        loop {
            stream.readable().await.unwrap();
            match stream.try_read(buf) {
                Ok(n) => return n,
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                Err(e) => panic!("tcp read failed: {e}"),
            }
        }
    }

    async fn write_all_raw(stream: &tokio::net::TcpStream, mut data: &[u8]) {
        while !data.is_empty() {
            stream.writable().await.unwrap();
            match stream.try_write(data) {
                Ok(n) => data = &data[n..],
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                Err(_) => break,
            }
        }
    }

    async fn read_http_request(stream: &tokio::net::TcpStream) -> CapturedRequest {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            let n = read_some(stream, &mut tmp).await;
            assert!(n > 0, "unexpected EOF before headers");
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };

        let head = std::str::from_utf8(&buf[..header_end]).unwrap();
        let mut lines = head.split("\r\n");
        let request_line = lines.next().unwrap();
        let path = request_line.split_whitespace().nth(1).unwrap().to_owned();
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
            }
        }
        let content_len: usize = headers
            .get("content-length")
            .map(|v| v.parse().unwrap())
            .unwrap_or(0);

        while buf.len() < header_end + content_len {
            let n = read_some(stream, &mut tmp).await;
            assert!(n > 0, "unexpected EOF before body");
            buf.extend_from_slice(&tmp[..n]);
        }

        let body: Value =
            serde_json::from_slice(&buf[header_end..header_end + content_len]).unwrap();
        CapturedRequest {
            path,
            content_type: headers.remove("content-type"),
            authorization: headers.remove("authorization"),
            body,
        }
    }

    async fn start_stub(
        status: StatusCode,
        response_body: &'static str,
        delay: Duration,
    ) -> (String, Arc<Mutex<Vec<CapturedRequest>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let captured_clone = Arc::clone(&captured);

        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let captured = Arc::clone(&captured_clone);
                tokio::spawn(async move {
                    let req = read_http_request(&stream).await;
                    captured.lock().unwrap().push(req);
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    let resp = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        status.as_u16(),
                        status.canonical_reason().unwrap_or("OK"),
                        response_body.len(),
                        response_body
                    );
                    write_all_raw(&stream, resp.as_bytes()).await;
                });
            }
        });

        (format!("http://{addr}"), captured)
    }

    #[tokio::test]
    async fn twirp_rpcs_send_expected_paths_headers_tokens_and_bodies() {
        let (url, captured) = start_stub(StatusCode::OK, "{}", Duration::ZERO).await;
        let keys = test_keys();
        let plane = LiveKitMediaPlane::new(&url, keys.clone()).unwrap();

        plane
            .create_room("m_123", RoomConfig::default())
            .await
            .unwrap();
        plane.delete_room("m_123").await.unwrap();
        plane.remove_participant("m_123", "part_456").await.unwrap();

        let reqs = captured.lock().unwrap();
        assert_eq!(reqs.len(), 3);

        // CreateRoom
        assert_eq!(reqs[0].path, "/twirp/livekit.RoomService/CreateRoom");
        assert_eq!(reqs[0].content_type.as_deref(), Some("application/json"));
        assert_eq!(
            reqs[0].body,
            json!({
                "name": "m_123",
                "emptyTimeout": 60,
                "departureTimeout": 20,
                "maxParticipants": 100
            })
        );
        let c0 =
            decode_and_verify_bearer(reqs[0].authorization.as_deref().unwrap(), &keys.api_secret);
        assert_eq!(c0["iss"], keys.api_key);
        assert_eq!(c0["video"], json!({ "roomCreate": true }));
        assert_eq!(
            c0["exp"].as_i64().unwrap() - c0["nbf"].as_i64().unwrap(),
            60
        );

        // DeleteRoom
        assert_eq!(reqs[1].path, "/twirp/livekit.RoomService/DeleteRoom");
        assert_eq!(reqs[1].content_type.as_deref(), Some("application/json"));
        assert_eq!(reqs[1].body, json!({ "room": "m_123" }));
        let c1 =
            decode_and_verify_bearer(reqs[1].authorization.as_deref().unwrap(), &keys.api_secret);
        assert_eq!(c1["iss"], keys.api_key);
        assert_eq!(c1["video"], json!({ "roomCreate": true }));

        // RemoveParticipant
        assert_eq!(reqs[2].path, "/twirp/livekit.RoomService/RemoveParticipant");
        assert_eq!(reqs[2].content_type.as_deref(), Some("application/json"));
        assert_eq!(
            reqs[2].body,
            json!({ "room": "m_123", "identity": "part_456" })
        );
        let c2 =
            decode_and_verify_bearer(reqs[2].authorization.as_deref().unwrap(), &keys.api_secret);
        assert_eq!(c2["iss"], keys.api_key);
        assert_eq!(c2["video"], json!({ "roomAdmin": true, "room": "m_123" }));
    }

    #[tokio::test]
    async fn twirp_maps_404_twirp_not_found_upstream_and_timeout() {
        let (url_404, _) = start_stub(StatusCode::NOT_FOUND, "", Duration::ZERO).await;
        let p404 = LiveKitMediaPlane::new(&url_404, test_keys()).unwrap();
        assert_eq!(p404.delete_room("m_1").await, Err(MediaError::NotFound));

        let (url_twirp_nf, _) = start_stub(
            StatusCode::BAD_REQUEST,
            r#"{"code":"not_found","msg":"room does not exist"}"#,
            Duration::ZERO,
        )
        .await;
        let p_nf = LiveKitMediaPlane::new(&url_twirp_nf, test_keys()).unwrap();
        assert_eq!(
            p_nf.remove_participant("m_1", "u_1").await,
            Err(MediaError::NotFound)
        );

        let (url_500, _) = start_stub(
            StatusCode::INTERNAL_SERVER_ERROR,
            r#"{"code":"internal","msg":"boom"}"#,
            Duration::ZERO,
        )
        .await;
        let p500 = LiveKitMediaPlane::new(&url_500, test_keys()).unwrap();
        assert_eq!(
            p500.create_room("m_1", RoomConfig::default()).await,
            Err(MediaError::Upstream(500))
        );

        let (url_slow, _) = start_stub(StatusCode::OK, "{}", Duration::from_millis(250)).await;
        let p_slow =
            LiveKitMediaPlane::with_timeout(&url_slow, test_keys(), Duration::from_millis(40))
                .unwrap();
        assert_eq!(
            p_slow.create_room("m_1", RoomConfig::default()).await,
            Err(MediaError::Timeout)
        );
    }

    #[tokio::test]
    async fn noop_rpcs_succeed_and_fallback_keys_use_noop_issuer() {
        let noop = NoopMediaPlane::new(None);
        noop.create_room("m_1", RoomConfig::default())
            .await
            .unwrap();
        noop.delete_room("m_1").await.unwrap();
        noop.remove_participant("m_1", "u_1").await.unwrap();

        let tok = noop
            .issue_join_token(
                "m_1",
                &JoinGrant {
                    identity: "u_1".to_owned(),
                    name: "User".to_owned(),
                    metadata: "{}".to_owned(),
                },
                1_700_000_000,
            )
            .unwrap();
        let claims_b64 = tok.token.split('.').nth(1).unwrap();
        let claims: Value =
            serde_json::from_slice(&Base64UrlUnpadded::decode_vec(claims_b64).unwrap()).unwrap();
        assert_eq!(claims["iss"], "noop");
    }
}
