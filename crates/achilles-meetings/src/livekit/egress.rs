//! `LiveKitEgressPlane` (Twirp JSON over hyper/rustls), `NoopEgressPlane`, and the shared
//! `EgressInfo` wire parser for Twirp answers and LiveKit webhooks.

use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use achilles_core::config::LiveKitKeys;
use serde::Deserialize;
use serde::de::{self, Visitor};
use serde_json::{Value, json};
use uuid::Uuid;

use super::client::TwirpClient;
use crate::{BoxFuture, EgressFile, EgressJob, EgressPlane, EgressStatus, MediaError};

const EGRESS_SERVICE: &str = "livekit.Egress";
const ROOM_SERVICE: &str = "livekit.RoomService";
const EGRESS_START_TIMEOUT: Duration = Duration::from_secs(20);
const EGRESS_RPC_TIMEOUT: Duration = Duration::from_secs(5);
const NS_PER_MS: i64 = 1_000_000;

/// Returns whether a LiveKit participant (from `ListParticipants` or a webhook) is the Egress
/// recorder: `kind` is `EGRESS` or `2`, `permission.hidden` is true, or `identity` starts with
/// `EG_`.
#[must_use]
pub(crate) fn is_recorder_participant(kind: Option<&Value>, hidden: bool, identity: &str) -> bool {
    let is_egress_kind = match kind {
        Some(Value::String(s)) => s == "EGRESS" || s == "2",
        Some(Value::Number(n)) => n.as_u64() == Some(2),
        _ => false,
    };
    is_egress_kind || hidden || identity.starts_with("EG_")
}

const fn default_egress_status() -> EgressStatus {
    EgressStatus::Starting
}

fn de_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn de_opt_i64<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct OptI64Visitor;

    impl Visitor<'_> for OptI64Visitor {
        type Value = Option<i64>;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("null, an integer, or a decimal integer string")
        }

        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
            Ok(Some(v))
        }

        fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
            i64::try_from(v).map(Some).map_err(E::custom)
        }

        fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
            if v.trim().is_empty() {
                return Ok(None);
            }
            v.parse::<i64>().map(Some).map_err(E::custom)
        }
    }

    deserializer.deserialize_any(OptI64Visitor)
}

fn status_from_u64(n: u64) -> EgressStatus {
    match n {
        0 => EgressStatus::Starting,
        1 => EgressStatus::Active,
        2 => EgressStatus::Ending,
        3 => EgressStatus::Complete,
        4 => EgressStatus::Failed,
        5 => EgressStatus::Aborted,
        6 => EgressStatus::LimitReached,
        _ => EgressStatus::Unknown,
    }
}

fn de_status<'de, D>(deserializer: D) -> Result<EgressStatus, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct StatusVisitor;

    impl Visitor<'_> for StatusVisitor {
        type Value = EgressStatus;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("null, an egress status name, or a numeric status code")
        }

        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
            Ok(EgressStatus::Starting)
        }

        fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
            Ok(u64::try_from(v).map_or(EgressStatus::Unknown, status_from_u64))
        }

        fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
            Ok(status_from_u64(v))
        }

        fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
            let status = match v {
                "EGRESS_STARTING" | "STARTING" | "0" => EgressStatus::Starting,
                "EGRESS_ACTIVE" | "ACTIVE" | "1" => EgressStatus::Active,
                "EGRESS_ENDING" | "ENDING" | "2" => EgressStatus::Ending,
                "EGRESS_COMPLETE" | "COMPLETE" | "3" => EgressStatus::Complete,
                "EGRESS_FAILED" | "FAILED" | "4" => EgressStatus::Failed,
                "EGRESS_ABORTED" | "ABORTED" | "5" => EgressStatus::Aborted,
                "EGRESS_LIMIT_REACHED" | "LIMIT_REACHED" | "6" => EgressStatus::LimitReached,
                _ => EgressStatus::Unknown,
            };
            Ok(status)
        }
    }

    deserializer.deserialize_any(StatusVisitor)
}

/// Wire representation shared by Twirp `EgressInfo` responses and LiveKit webhook `egressInfo`
/// objects.
#[derive(Clone, Debug, Deserialize)]
#[serde(default)]
pub(crate) struct EgressInfoWire {
    #[serde(alias = "egressId", deserialize_with = "de_null_default")]
    pub egress_id: String,
    #[serde(alias = "roomName", deserialize_with = "de_null_default")]
    pub room_name: String,
    #[serde(default = "default_egress_status", deserialize_with = "de_status")]
    pub status: EgressStatus,
    #[serde(alias = "roomComposite")]
    pub room_composite: Option<RoomCompositeRequestWire>,
    #[serde(alias = "fileResults", deserialize_with = "de_null_default")]
    pub file_results: Vec<FileInfoWire>,
    pub file: Option<FileInfoWire>,
}

impl Default for EgressInfoWire {
    fn default() -> Self {
        Self {
            egress_id: String::new(),
            room_name: String::new(),
            status: default_egress_status(),
            room_composite: None,
            file_results: Vec::new(),
            file: None,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct RoomCompositeRequestWire {
    #[serde(alias = "fileOutputs", deserialize_with = "de_null_default")]
    pub file_outputs: Vec<EncodedFileOutputWire>,
    pub file: Option<EncodedFileOutputWire>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct EncodedFileOutputWire {
    #[serde(deserialize_with = "de_null_default")]
    pub filepath: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct FileInfoWire {
    #[serde(deserialize_with = "de_null_default")]
    pub filename: String,
    #[serde(deserialize_with = "de_null_default")]
    pub location: String,
    #[serde(deserialize_with = "de_opt_i64")]
    pub size: Option<i64>,
    #[serde(deserialize_with = "de_opt_i64")]
    pub duration: Option<i64>,
}

impl From<FileInfoWire> for EgressFile {
    fn from(wire: FileInfoWire) -> Self {
        Self {
            filename: wire.filename,
            location: wire.location,
            size_bytes: wire.size.unwrap_or(0),
            duration_ms: wire.duration.map(|ns| ns / NS_PER_MS),
        }
    }
}

impl From<EgressInfoWire> for EgressJob {
    fn from(wire: EgressInfoWire) -> Self {
        let asked_key = wire
            .room_composite
            .and_then(|rc| {
                rc.file_outputs
                    .into_iter()
                    .next()
                    .or(rc.file)
                    .map(|out| out.filepath)
            })
            .filter(|s| !s.is_empty());

        let first_file = wire.file_results.into_iter().next().or(wire.file);
        let file_name_fallback = first_file
            .as_ref()
            .map(|f| f.filename.clone())
            .filter(|s| !s.is_empty());

        Self {
            egress_id: wire.egress_id,
            room_name: wire.room_name,
            requested_key: asked_key.or(file_name_fallback),
            status: wire.status,
            file: first_file.map(EgressFile::from),
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ListEgressResponse {
    #[serde(deserialize_with = "de_null_default")]
    items: Vec<EgressInfoWire>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ListParticipantsResponse {
    #[serde(deserialize_with = "de_null_default")]
    participants: Vec<ParticipantInfoWire>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ParticipantInfoWire {
    #[serde(deserialize_with = "de_null_default")]
    identity: String,
    kind: Option<Value>,
    permission: Option<ParticipantPermissionWire>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ParticipantPermissionWire {
    #[serde(deserialize_with = "de_null_default")]
    hidden: bool,
}

/// Real LiveKit Egress plane speaking Twirp JSON over HTTP/HTTPS.
pub struct LiveKitEgressPlane {
    twirp: TwirpClient,
    start_timeout: Duration,
    rpc_timeout: Duration,
    /// Page Egress loads in place of its built-in template, sent as `custom_base_url`.
    template_url: Option<String>,
}

impl fmt::Debug for LiveKitEgressPlane {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LiveKitEgressPlane")
            .field("url", &self.twirp.url())
            .field("keys", &self.twirp.keys())
            .finish_non_exhaustive()
    }
}

impl LiveKitEgressPlane {
    /// Builds a LiveKit Egress client targeting `url` with an explicit ring TLS provider.
    pub fn new(url: &str, keys: LiveKitKeys) -> Result<Self, MediaError> {
        Self::with_timeouts(url, keys, EGRESS_START_TIMEOUT, EGRESS_RPC_TIMEOUT)
    }

    pub(crate) fn with_timeouts(
        url: &str,
        keys: LiveKitKeys,
        start_timeout: Duration,
        rpc_timeout: Duration,
    ) -> Result<Self, MediaError> {
        Ok(Self {
            twirp: TwirpClient::new(url, keys)?,
            start_timeout,
            rpc_timeout,
            template_url: None,
        })
    }

    /// Sets the page Egress loads in place of its built-in template. `None` leaves
    /// `custom_base_url` out of the start request.
    #[must_use]
    pub fn with_template_url(mut self, template_url: Option<String>) -> Self {
        self.template_url = template_url;
        self
    }
}

impl EgressPlane for LiveKitEgressPlane {
    fn start<'a>(
        &'a self,
        room: &'a str,
        storage_key: &'a str,
    ) -> BoxFuture<'a, Result<EgressJob, MediaError>> {
        Box::pin(async move {
            let mut body = json!({
                "room_name": room,
                "layout": "speaker",
                "audio_only": false,
                "video_only": false,
                "advanced": {
                    "width": 1280,
                    "height": 720,
                    "framerate": 20,
                    "video_codec": "H264_MAIN",
                    "video_bitrate": 1200,
                    "audio_codec": "AAC",
                    "audio_bitrate": 128,
                },
                "file_outputs": [{
                    "file_type": "MP4",
                    "filepath": storage_key,
                    "disable_manifest": true,
                }],
            });
            if let (Some(template_url), Some(fields)) = (&self.template_url, body.as_object_mut()) {
                fields.insert("custom_base_url".to_owned(), json!(template_url));
            }
            let info: EgressInfoWire = self
                .twirp
                .post_twirp_json(
                    EGRESS_SERVICE,
                    "StartRoomCompositeEgress",
                    body,
                    json!({ "roomRecord": true, "roomAdmin": true, "room": room }),
                    self.start_timeout,
                )
                .await?;
            Ok(EgressJob::from(info))
        })
    }

    fn stop<'a>(&'a self, egress_id: &'a str) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            match self
                .twirp
                .post_twirp(
                    EGRESS_SERVICE,
                    "StopEgress",
                    json!({ "egress_id": egress_id }),
                    json!({ "roomRecord": true, "roomAdmin": true }),
                    self.rpc_timeout,
                )
                .await
            {
                Ok(()) | Err(MediaError::NotFound | MediaError::Upstream(412)) => Ok(()),
                Err(err) => Err(err),
            }
        })
    }

    fn list_room<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<Vec<EgressJob>, MediaError>> {
        Box::pin(async move {
            let resp: ListEgressResponse = self
                .twirp
                .post_twirp_json(
                    EGRESS_SERVICE,
                    "ListEgress",
                    json!({ "room_name": room }),
                    json!({ "roomRecord": true, "roomList": true, "roomAdmin": true }),
                    self.rpc_timeout,
                )
                .await?;
            Ok(resp.items.into_iter().map(EgressJob::from).collect())
        })
    }

    fn list_active<'a>(&'a self) -> BoxFuture<'a, Result<Vec<EgressJob>, MediaError>> {
        Box::pin(async move {
            let resp: ListEgressResponse = self
                .twirp
                .post_twirp_json(
                    EGRESS_SERVICE,
                    "ListEgress",
                    json!({ "active": true }),
                    json!({ "roomRecord": true, "roomList": true, "roomAdmin": true }),
                    self.rpc_timeout,
                )
                .await?;
            Ok(resp.items.into_iter().map(EgressJob::from).collect())
        })
    }

    fn has_recorder<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<bool, MediaError>> {
        Box::pin(async move {
            match self
                .twirp
                .post_twirp_json::<ListParticipantsResponse>(
                    ROOM_SERVICE,
                    "ListParticipants",
                    json!({ "room": room }),
                    json!({ "roomAdmin": true, "room": room }),
                    self.rpc_timeout,
                )
                .await
            {
                Ok(resp) => Ok(resp.participants.iter().any(|p| {
                    let hidden = p.permission.as_ref().is_some_and(|perm| perm.hidden);
                    is_recorder_participant(p.kind.as_ref(), hidden, &p.identity)
                })),
                Err(MediaError::NotFound) => Ok(false),
                Err(err) => Err(err),
            }
        })
    }
}

/// Development/test egress plane keeping started jobs in memory until a webhook finishes them.
#[derive(Clone, Debug, Default)]
pub struct NoopEgressPlane {
    jobs: Arc<Mutex<Vec<EgressJob>>>,
}

impl NoopEgressPlane {
    /// Creates an empty in-memory egress plane.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

impl EgressPlane for NoopEgressPlane {
    fn start<'a>(
        &'a self,
        room: &'a str,
        storage_key: &'a str,
    ) -> BoxFuture<'a, Result<EgressJob, MediaError>> {
        let room = room.to_owned();
        let storage_key = storage_key.to_owned();
        Box::pin(async move {
            let job = EgressJob {
                egress_id: format!("EG_noop_{}", Uuid::now_v7().simple()),
                room_name: room,
                requested_key: Some(storage_key),
                status: EgressStatus::Active,
                file: None,
            };
            self.jobs
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(job.clone());
            Ok(job)
        })
    }

    fn stop<'a>(&'a self, egress_id: &'a str) -> BoxFuture<'a, Result<(), MediaError>> {
        let egress_id = egress_id.to_owned();
        Box::pin(async move {
            let mut jobs = self.jobs.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(job) = jobs.iter_mut().find(|j| j.egress_id == egress_id) {
                job.status = EgressStatus::Ending;
            }
            Ok(())
        })
    }

    fn list_room<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<Vec<EgressJob>, MediaError>> {
        let room = room.to_owned();
        Box::pin(async move {
            let jobs = self.jobs.lock().unwrap_or_else(PoisonError::into_inner);
            Ok(jobs
                .iter()
                .filter(|j| j.room_name == room)
                .cloned()
                .collect())
        })
    }

    fn list_active<'a>(&'a self) -> BoxFuture<'a, Result<Vec<EgressJob>, MediaError>> {
        Box::pin(async move {
            let jobs = self.jobs.lock().unwrap_or_else(PoisonError::into_inner);
            Ok(jobs
                .iter()
                .filter(|j| !j.status.is_terminal())
                .cloned()
                .collect())
        })
    }

    fn has_recorder<'a>(&'a self, room: &'a str) -> BoxFuture<'a, Result<bool, MediaError>> {
        let room = room.to_owned();
        Box::pin(async move {
            let jobs = self.jobs.lock().unwrap_or_else(PoisonError::into_inner);
            Ok(jobs.iter().any(|j| j.room_name == room))
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use base64ct::{Base64UrlUnpadded, Encoding};
    use hmac::{KeyInit, Mac};
    use http::StatusCode;
    use serde_json::{Value, json};
    use sha2_011::Sha256;
    use tokio::net::TcpListener;

    use super::*;

    struct CapturedRequest {
        path: String,
        content_type: Option<String>,
        authorization: Option<String>,
        body: Value,
    }

    struct StubResponse {
        status: StatusCode,
        body: String,
        delay: Duration,
    }

    fn ok_json(body: Value) -> StubResponse {
        StubResponse {
            status: StatusCode::OK,
            body: body.to_string(),
            delay: Duration::ZERO,
        }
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

    async fn start_stub<F>(handler: F) -> (String, Arc<Mutex<Vec<CapturedRequest>>>)
    where
        F: Fn(&CapturedRequest) -> StubResponse + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let captured_clone = Arc::clone(&captured);
        let handler = Arc::new(handler);

        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let captured = Arc::clone(&captured_clone);
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let req = read_http_request(&stream).await;
                    let resp_spec = handler(&req);
                    captured.lock().unwrap().push(req);
                    if !resp_spec.delay.is_zero() {
                        tokio::time::sleep(resp_spec.delay).await;
                    }
                    let resp = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_spec.status.as_u16(),
                        resp_spec.status.canonical_reason().unwrap_or("OK"),
                        resp_spec.body.len(),
                        resp_spec.body
                    );
                    write_all_raw(&stream, resp.as_bytes()).await;
                });
            }
        });

        (format!("http://{addr}"), captured)
    }

    #[tokio::test]
    async fn egress_rpcs_send_expected_paths_bodies_and_grants() {
        let (url, captured) = start_stub(|req| match req.path.as_str() {
            "/twirp/livekit.Egress/StartRoomCompositeEgress" => ok_json(json!({
                "egressId": "EG_start_1",
                "roomName": "m_123",
                "status": "EGRESS_STARTING"
            })),
            "/twirp/livekit.Egress/StopEgress" => ok_json(json!({
                "egressId": "EG_start_1",
                "status": "EGRESS_ENDING"
            })),
            "/twirp/livekit.Egress/ListEgress" => {
                if req.body.get("room_name").is_some() {
                    ok_json(json!({
                        "items": [{
                            "egressId": "EG_room_1",
                            "roomName": "m_123",
                            "status": "EGRESS_COMPLETE",
                            "fileResults": [{
                                "filename": "egress/o/r.mp4",
                                "location": "https://s3.local/egress/o/r.mp4",
                                "size": "2048",
                                "duration": "1500000000"
                            }]
                        }]
                    }))
                } else {
                    ok_json(json!({
                        "items": [{
                            "egress_id": "EG_active_1",
                            "room_name": "m_999",
                            "status": 1
                        }]
                    }))
                }
            }
            "/twirp/livekit.RoomService/ListParticipants" => ok_json(json!({
                "participants": [
                    { "identity": "550e8400-e29b-41d4-a716-446655440000", "kind": "STANDARD", "permission": { "hidden": false } },
                    { "identity": "EG_active_1", "kind": "EGRESS", "permission": { "hidden": true } }
                ]
            })),
            other => panic!("unexpected path: {other}"),
        })
        .await;

        let keys = test_keys();
        let plane = LiveKitEgressPlane::new(&url, keys.clone()).unwrap();

        let started = plane.start("m_123", "egress/o/r.mp4").await.unwrap();
        assert_eq!(started.egress_id, "EG_start_1");
        assert_eq!(started.status, EgressStatus::Starting);

        plane.stop("EG_start_1").await.unwrap();

        let room_jobs = plane.list_room("m_123").await.unwrap();
        assert_eq!(room_jobs.len(), 1);
        assert_eq!(room_jobs[0].egress_id, "EG_room_1");
        assert!(room_jobs[0].status.is_terminal());
        assert_eq!(
            room_jobs[0].requested_key.as_deref(),
            Some("egress/o/r.mp4")
        );
        assert_eq!(
            room_jobs[0].finished_file().unwrap(),
            &EgressFile {
                filename: "egress/o/r.mp4".to_owned(),
                location: "https://s3.local/egress/o/r.mp4".to_owned(),
                size_bytes: 2048,
                duration_ms: Some(1500),
            }
        );

        let active_jobs = plane.list_active().await.unwrap();
        assert_eq!(active_jobs.len(), 1);
        assert_eq!(active_jobs[0].egress_id, "EG_active_1");
        assert_eq!(active_jobs[0].status, EgressStatus::Active);

        assert!(plane.has_recorder("m_123").await.unwrap());

        let reqs = captured.lock().unwrap();
        assert_eq!(reqs.len(), 5);

        // StartRoomCompositeEgress
        assert_eq!(
            reqs[0].path,
            "/twirp/livekit.Egress/StartRoomCompositeEgress"
        );
        assert_eq!(reqs[0].content_type.as_deref(), Some("application/json"));
        assert_eq!(
            reqs[0].body,
            json!({
                "room_name": "m_123",
                "layout": "speaker",
                "audio_only": false,
                "video_only": false,
                "advanced": {
                    "width": 1280,
                    "height": 720,
                    "framerate": 20,
                    "video_codec": "H264_MAIN",
                    "video_bitrate": 1200,
                    "audio_codec": "AAC",
                    "audio_bitrate": 128,
                },
                "file_outputs": [{
                    "file_type": "MP4",
                    "filepath": "egress/o/r.mp4",
                    "disable_manifest": true,
                }],
            })
        );
        let c0 =
            decode_and_verify_bearer(reqs[0].authorization.as_deref().unwrap(), &keys.api_secret);
        assert_eq!(c0["iss"], keys.api_key);
        assert_eq!(
            c0["video"],
            json!({ "roomRecord": true, "roomAdmin": true, "room": "m_123" })
        );

        // StopEgress
        assert_eq!(reqs[1].path, "/twirp/livekit.Egress/StopEgress");
        assert_eq!(reqs[1].body, json!({ "egress_id": "EG_start_1" }));
        let c1 =
            decode_and_verify_bearer(reqs[1].authorization.as_deref().unwrap(), &keys.api_secret);
        assert_eq!(
            c1["video"],
            json!({ "roomRecord": true, "roomAdmin": true })
        );

        // ListEgress (room)
        assert_eq!(reqs[2].path, "/twirp/livekit.Egress/ListEgress");
        assert_eq!(reqs[2].body, json!({ "room_name": "m_123" }));
        let c2 =
            decode_and_verify_bearer(reqs[2].authorization.as_deref().unwrap(), &keys.api_secret);
        assert_eq!(
            c2["video"],
            json!({ "roomRecord": true, "roomList": true, "roomAdmin": true })
        );

        // ListEgress (active)
        assert_eq!(reqs[3].path, "/twirp/livekit.Egress/ListEgress");
        assert_eq!(reqs[3].body, json!({ "active": true }));
        let c3 =
            decode_and_verify_bearer(reqs[3].authorization.as_deref().unwrap(), &keys.api_secret);
        assert_eq!(
            c3["video"],
            json!({ "roomRecord": true, "roomList": true, "roomAdmin": true })
        );

        // ListParticipants
        assert_eq!(reqs[4].path, "/twirp/livekit.RoomService/ListParticipants");
        assert_eq!(reqs[4].body, json!({ "room": "m_123" }));
        let c4 =
            decode_and_verify_bearer(reqs[4].authorization.as_deref().unwrap(), &keys.api_secret);
        assert_eq!(c4["video"], json!({ "roomAdmin": true, "room": "m_123" }));
    }

    #[test]
    fn wire_parser_handles_camel_snake_numeric_absent_and_unfinished_files() {
        // camelCase with roomComposite requested key, numeric string sizes, unknown fields
        let camel: EgressInfoWire = serde_json::from_value(json!({
            "egressId": "EG_1",
            "roomName": "room_1",
            "status": "EGRESS_LIMIT_REACHED",
            "extraUnknownField": { "nested": 123 },
            "roomComposite": {
                "fileOutputs": [{ "filepath": "egress/org/rec1.mp4", "disableManifest": true }]
            },
            "fileResults": [{
                "filename": "fallback.mp4",
                "location": "https://s3.example/egress/org/rec1.mp4",
                "size": "4294967296",
                "duration": "14400000000000"
            }]
        }))
        .unwrap();
        let job_camel = EgressJob::from(camel);
        assert_eq!(job_camel.egress_id, "EG_1");
        assert_eq!(job_camel.room_name, "room_1");
        assert_eq!(job_camel.status, EgressStatus::LimitReached);
        assert!(job_camel.status.is_terminal());
        assert_eq!(
            job_camel.requested_key.as_deref(),
            Some("egress/org/rec1.mp4")
        );
        assert_eq!(
            job_camel.finished_file(),
            Some(&EgressFile {
                filename: "fallback.mp4".to_owned(),
                location: "https://s3.example/egress/org/rec1.mp4".to_owned(),
                size_bytes: 4_294_967_296,
                duration_ms: Some(14_400_000),
            })
        );

        // snake_case with numeric status and number fields
        for (raw_status, expected) in [
            (json!(0), EgressStatus::Starting),
            (json!(1), EgressStatus::Active),
            (json!(2), EgressStatus::Ending),
            (json!(3), EgressStatus::Complete),
            (json!(4), EgressStatus::Failed),
            (json!(5), EgressStatus::Aborted),
            (json!(6), EgressStatus::LimitReached),
            (json!(99), EgressStatus::Unknown),
            (json!("EGRESS_FUTURE"), EgressStatus::Unknown),
        ] {
            let wire: EgressInfoWire = serde_json::from_value(json!({
                "egress_id": "EG_2",
                "room_name": "room_2",
                "status": raw_status,
            }))
            .unwrap();
            let job = EgressJob::from(wire);
            assert_eq!(job.status, expected);
        }

        // Absent status defaults to Starting (protojson omits 0); no files -> file is None
        let absent: EgressInfoWire = serde_json::from_value(json!({
            "egress_id": "EG_3",
            "room_name": "room_3",
            "file_results": null
        }))
        .unwrap();
        let job_absent = EgressJob::from(absent);
        assert_eq!(job_absent.status, EgressStatus::Starting);
        assert!(!job_absent.status.is_terminal());
        assert!(job_absent.file.is_none());
        assert!(job_absent.finished_file().is_none());
        assert!(job_absent.requested_key.is_none());

        // Size 0 is NOT finished even with non-empty location
        let zero_size: EgressInfoWire = serde_json::from_value(json!({
            "egressId": "EG_4",
            "roomName": "room_4",
            "status": "EGRESS_COMPLETE",
            "fileResults": [{
                "filename": "egress/o/zero.mp4",
                "location": "https://s3.example/zero.mp4",
                "size": 0,
                "duration": 5_000_000_000_i64
            }]
        }))
        .unwrap();
        let job_zero = EgressJob::from(zero_size);
        assert!(job_zero.file.is_some());
        assert_eq!(job_zero.file.as_ref().unwrap().size_bytes, 0);
        assert!(job_zero.finished_file().is_none());
        assert_eq!(job_zero.requested_key.as_deref(), Some("egress/o/zero.mp4"));

        // Empty location is NOT finished even with size > 0
        let empty_loc: EgressInfoWire = serde_json::from_value(json!({
            "egress_id": "EG_5",
            "room_name": "room_5",
            "status": "EGRESS_FAILED",
            "file_results": [{
                "filename": "egress/o/empty.mp4",
                "location": "",
                "size": 1024
            }]
        }))
        .unwrap();
        let job_empty_loc = EgressJob::from(empty_loc);
        assert!(job_empty_loc.file.is_some());
        assert!(job_empty_loc.finished_file().is_none());
    }

    #[tokio::test]
    async fn stop_treats_412_and_404_as_done() {
        let (url_412, _) = start_stub(|_| StubResponse {
            status: StatusCode::PRECONDITION_FAILED,
            body: r#"{"code":"failed_precondition","msg":"egress already ended"}"#.to_owned(),
            delay: Duration::ZERO,
        })
        .await;
        let plane_412 = LiveKitEgressPlane::new(&url_412, test_keys()).unwrap();
        assert_eq!(plane_412.stop("EG_ended").await, Ok(()));

        let (url_404, _) = start_stub(|_| StubResponse {
            status: StatusCode::NOT_FOUND,
            body: String::new(),
            delay: Duration::ZERO,
        })
        .await;
        let plane_404 = LiveKitEgressPlane::new(&url_404, test_keys()).unwrap();
        assert_eq!(plane_404.stop("EG_missing").await, Ok(()));

        let (url_twirp_nf, _) = start_stub(|_| StubResponse {
            status: StatusCode::BAD_REQUEST,
            body: r#"{"code":"not_found","msg":"egress does not exist"}"#.to_owned(),
            delay: Duration::ZERO,
        })
        .await;
        let plane_twirp_nf = LiveKitEgressPlane::new(&url_twirp_nf, test_keys()).unwrap();
        assert_eq!(plane_twirp_nf.stop("EG_missing").await, Ok(()));
    }

    #[tokio::test]
    async fn has_recorder_checks_kind_hidden_and_eg_prefix_and_maps_not_found_to_false() {
        // Pure unit checks for is_recorder_participant, including UUID identity
        let uuid_id = "550e8400-e29b-41d4-a716-446655440000";
        assert!(!is_recorder_participant(
            Some(&json!("STANDARD")),
            false,
            uuid_id
        ));
        assert!(is_recorder_participant(
            Some(&json!("EGRESS")),
            false,
            uuid_id
        ));
        assert!(is_recorder_participant(Some(&json!(2)), false, uuid_id));
        assert!(is_recorder_participant(None, true, uuid_id));
        assert!(is_recorder_participant(None, false, "EG_abc"));

        // Kind number 2
        let (url_kind_num, _) = start_stub(|_| {
            ok_json(json!({
                "participants": [{ "identity": "550e8400-e29b-41d4-a716-446655440000", "kind": 2 }]
            }))
        })
        .await;
        assert!(
            LiveKitEgressPlane::new(&url_kind_num, test_keys())
                .unwrap()
                .has_recorder("r_1")
                .await
                .unwrap()
        );

        // Hidden permission only
        let (url_hidden, _) = start_stub(|_| {
            ok_json(json!({
                "participants": [{
                    "identity": "550e8400-e29b-41d4-a716-446655440000",
                    "permission": { "hidden": true }
                }]
            }))
        })
        .await;
        assert!(
            LiveKitEgressPlane::new(&url_hidden, test_keys())
                .unwrap()
                .has_recorder("r_1")
                .await
                .unwrap()
        );

        // EG_ prefix only
        let (url_prefix, _) = start_stub(|_| {
            ok_json(json!({
                "participants": [{ "identity": "EG_12345" }]
            }))
        })
        .await;
        assert!(
            LiveKitEgressPlane::new(&url_prefix, test_keys())
                .unwrap()
                .has_recorder("r_1")
                .await
                .unwrap()
        );

        // Only regular participants -> false
        let (url_none, _) = start_stub(|_| {
            ok_json(json!({
                "participants": [{
                    "identity": "550e8400-e29b-41d4-a716-446655440000",
                    "kind": "STANDARD",
                    "permission": { "hidden": false }
                }]
            }))
        })
        .await;
        assert!(
            !LiveKitEgressPlane::new(&url_none, test_keys())
                .unwrap()
                .has_recorder("r_1")
                .await
                .unwrap()
        );

        // Room not found -> false
        let (url_nf, _) = start_stub(|_| StubResponse {
            status: StatusCode::BAD_REQUEST,
            body: r#"{"code":"not_found","msg":"room does not exist"}"#.to_owned(),
            delay: Duration::ZERO,
        })
        .await;
        assert!(
            !LiveKitEgressPlane::new(&url_nf, test_keys())
                .unwrap()
                .has_recorder("r_missing")
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn start_sends_custom_base_url_only_when_a_template_url_is_set() {
        let (url, captured) = start_stub(|req| match req.path.as_str() {
            "/twirp/livekit.Egress/StartRoomCompositeEgress" => ok_json(json!({
                "egressId": "EG_template_1",
                "roomName": "m_456",
                "status": "EGRESS_STARTING"
            })),
            other => panic!("unexpected path: {other}"),
        })
        .await;
        let keys = test_keys();

        let with_template = LiveKitEgressPlane::new(&url, keys.clone())
            .unwrap()
            .with_template_url(Some("http://web:8080/recording-template.html".to_owned()));
        with_template
            .start("m_456", "egress/o/t.mp4")
            .await
            .unwrap();

        let without_template = LiveKitEgressPlane::new(&url, keys).unwrap();
        without_template
            .start("m_456", "egress/o/t.mp4")
            .await
            .unwrap();

        let reqs = captured.lock().unwrap();
        assert_eq!(reqs.len(), 2);
        assert_eq!(
            reqs[0].body["custom_base_url"],
            json!("http://web:8080/recording-template.html")
        );
        assert_eq!(reqs[0].body["layout"], json!("speaker"));
        assert!(
            reqs[1].body.get("custom_base_url").is_none(),
            "an unset template URL must not send custom_base_url: {}",
            reqs[1].body
        );
        assert_eq!(reqs[1].body["layout"], json!("speaker"));
    }

    #[tokio::test]
    async fn start_timeout_and_error_body_redaction() {
        let (url_slow, _) = start_stub(|_| StubResponse {
            status: StatusCode::OK,
            body: r#"{"egressId":"EG_late"}"#.to_owned(),
            delay: Duration::from_millis(250),
        })
        .await;
        let slow = LiveKitEgressPlane::with_timeouts(
            &url_slow,
            test_keys(),
            Duration::from_millis(40),
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(
            slow.start("r_1", "egress/o/r.mp4").await,
            Err(MediaError::Timeout)
        );

        let secret_marker = "SECRET_UPSTREAM_SQL_TRACE_9876";
        let (url_err, _) = start_stub(move |_| StubResponse {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            body: format!(r#"{{"code":"internal","msg":"{secret_marker}"}}"#),
            delay: Duration::ZERO,
        })
        .await;
        let plane_err = LiveKitEgressPlane::new(&url_err, test_keys()).unwrap();

        let err_start = plane_err.start("r_1", "egress/o/r.mp4").await.unwrap_err();
        assert_eq!(err_start, MediaError::Upstream(500));
        assert!(!format!("{err_start} {err_start:?}").contains(secret_marker));

        let err_stop = plane_err.stop("EG_1").await.unwrap_err();
        assert_eq!(err_stop, MediaError::Upstream(500));
        assert!(!format!("{err_stop} {err_stop:?}").contains(secret_marker));

        let err_list_room = plane_err.list_room("r_1").await.unwrap_err();
        assert_eq!(err_list_room, MediaError::Upstream(500));
        assert!(!format!("{err_list_room} {err_list_room:?}").contains(secret_marker));

        let err_list_active = plane_err.list_active().await.unwrap_err();
        assert_eq!(err_list_active, MediaError::Upstream(500));
        assert!(!format!("{err_list_active} {err_list_active:?}").contains(secret_marker));

        let err_has_rec = plane_err.has_recorder("r_1").await.unwrap_err();
        assert_eq!(err_has_rec, MediaError::Upstream(500));
        assert!(!format!("{err_has_rec} {err_has_rec:?}").contains(secret_marker));
    }

    #[tokio::test]
    async fn noop_egress_tracks_jobs_in_memory_until_stopped_and_beyond() {
        let noop = NoopEgressPlane::new();

        assert!(noop.list_room("r_1").await.unwrap().is_empty());
        assert!(noop.list_active().await.unwrap().is_empty());
        assert!(!noop.has_recorder("r_1").await.unwrap());

        let job = noop.start("r_1", "egress/o/rec.mp4").await.unwrap();
        assert!(job.egress_id.starts_with("EG_noop_"));
        assert_eq!(job.room_name, "r_1");
        assert_eq!(job.requested_key.as_deref(), Some("egress/o/rec.mp4"));
        assert_eq!(job.status, EgressStatus::Active);
        assert!(!job.status.is_terminal());

        assert_eq!(noop.list_room("r_1").await.unwrap(), vec![job.clone()]);
        assert_eq!(noop.list_active().await.unwrap(), vec![job.clone()]);
        assert!(noop.has_recorder("r_1").await.unwrap());
        assert!(!noop.has_recorder("r_other").await.unwrap());

        noop.stop(&job.egress_id).await.unwrap();

        let room_after = noop.list_room("r_1").await.unwrap();
        assert_eq!(room_after.len(), 1);
        assert_eq!(room_after[0].egress_id, job.egress_id);
        assert_eq!(room_after[0].status, EgressStatus::Ending);

        let active_after = noop.list_active().await.unwrap();
        assert_eq!(active_after.len(), 1);
        assert_eq!(active_after[0].status, EgressStatus::Ending);
        assert!(noop.has_recorder("r_1").await.unwrap());

        // Stopping an unknown id is a no-op success.
        noop.stop("EG_noop_missing").await.unwrap();
    }
}
