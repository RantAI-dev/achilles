//! Twirp `mute_participant` and `mute_all` adapters for [`LiveKitMediaPlane`].

use serde::Deserialize;
use serde_json::{Value, json};

use super::client::LiveKitMediaPlane;
use crate::MediaError;

#[derive(Deserialize, Default)]
#[serde(default)]
struct ListParticipantsResponse {
    participants: Vec<ParticipantInfo>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ParticipantInfo {
    identity: String,
    tracks: Vec<TrackInfo>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct TrackInfo {
    sid: String,
    #[serde(rename = "type")]
    kind: Option<Value>,
    source: Option<Value>,
    muted: bool,
}

fn is_audio_kind(kind: Option<&Value>) -> bool {
    match kind {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s == "AUDIO",
        Some(Value::Number(n)) => n.as_u64() == Some(0),
        Some(_) => false,
    }
}

fn is_screen_share_audio(source: Option<&Value>) -> bool {
    match source {
        Some(Value::String(s)) => s == "SCREEN_SHARE_AUDIO",
        Some(Value::Number(n)) => n.as_u64() == Some(4),
        _ => false,
    }
}

fn is_unmuted_audio_track(track: &TrackInfo) -> bool {
    !track.muted
        && !track.sid.is_empty()
        && is_audio_kind(track.kind.as_ref())
        && !is_screen_share_audio(track.source.as_ref())
}

async fn mute_tracks(
    plane: &LiveKitMediaPlane,
    room: &str,
    identity: &str,
    tracks: &[TrackInfo],
) -> Result<(), MediaError> {
    let grant = json!({ "roomAdmin": true, "room": room });
    for track in tracks {
        if !is_unmuted_audio_track(track) {
            continue;
        }
        match plane
            .post_twirp(
                "MutePublishedTrack",
                json!({
                    "room": room,
                    "identity": identity,
                    "trackSid": track.sid,
                    "muted": true,
                }),
                grant.clone(),
            )
            .await
        {
            Ok(()) | Err(MediaError::NotFound) => {}
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

pub(super) async fn mute_participant(
    plane: &LiveKitMediaPlane,
    room: &str,
    identity: &str,
) -> Result<(), MediaError> {
    let info: ParticipantInfo = plane
        .post_twirp_json(
            "GetParticipant",
            json!({ "room": room, "identity": identity }),
            json!({ "roomAdmin": true, "room": room }),
        )
        .await?;
    mute_tracks(plane, room, identity, &info.tracks).await
}

pub(super) async fn mute_all(
    plane: &LiveKitMediaPlane,
    room: &str,
    keep_identity: &str,
) -> Result<(), MediaError> {
    tokio::time::timeout(plane.mute_all_deadline(), async {
        let list: ListParticipantsResponse = match plane
            .post_twirp_json(
                "ListParticipants",
                json!({ "room": room }),
                json!({ "roomAdmin": true, "room": room }),
            )
            .await
        {
            Ok(list) => list,
            Err(MediaError::NotFound) => return Ok(()),
            Err(err) => return Err(err),
        };
        for participant in list.participants {
            if participant.identity == keep_identity {
                continue;
            }
            mute_tracks(plane, room, &participant.identity, &participant.tracks).await?;
        }
        Ok(())
    })
    .await
    .map_err(|_| MediaError::Timeout)?
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use achilles_core::config::LiveKitKeys;
    use base64ct::{Base64UrlUnpadded, Encoding};
    use hmac::{KeyInit, Mac};
    use http::StatusCode;
    use serde_json::{Value, json};
    use sha2_011::Sha256;
    use tokio::net::TcpListener;

    use super::*;
    use crate::MediaPlane;

    struct CapturedRequest {
        path: String,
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
    async fn mute_participant_filters_tracks_and_sends_expected_twirp_calls() {
        let (url, captured) = start_stub(|req| match req.path.as_str() {
            "/twirp/livekit.RoomService/GetParticipant" => ok_json(json!({
                "identity": "u_1",
                "tracks": [
                    { "sid": "TR_str", "type": "AUDIO", "source": "MICROPHONE", "muted": false },
                    { "sid": "TR_num", "type": 0, "source": 2, "muted": false },
                    { "sid": "TR_absent", "muted": false },
                    { "sid": "TR_vid_str", "type": "VIDEO", "source": "CAMERA", "muted": false },
                    { "sid": "TR_vid_num", "type": 1, "source": 1, "muted": false },
                    { "sid": "TR_ss_str", "type": "AUDIO", "source": "SCREEN_SHARE_AUDIO", "muted": false },
                    { "sid": "TR_ss_num", "type": 0, "source": 4, "muted": false },
                    { "sid": "TR_muted", "type": "AUDIO", "source": "MICROPHONE", "muted": true }
                ]
            })),
            "/twirp/livekit.RoomService/MutePublishedTrack" => ok_json(json!({})),
            other => panic!("unexpected path: {other}"),
        })
        .await;

        let keys = test_keys();
        let plane = LiveKitMediaPlane::new(&url, keys.clone()).unwrap();
        plane.mute_participant("m_123", "u_1").await.unwrap();

        let reqs = captured.lock().unwrap();
        assert_eq!(reqs.len(), 4);
        assert_eq!(reqs[0].path, "/twirp/livekit.RoomService/GetParticipant");
        assert_eq!(reqs[0].body, json!({ "room": "m_123", "identity": "u_1" }));
        let claims =
            decode_and_verify_bearer(reqs[0].authorization.as_deref().unwrap(), &keys.api_secret);
        assert_eq!(
            claims["video"],
            json!({ "roomAdmin": true, "room": "m_123" })
        );

        let muted_sids: Vec<&str> = reqs[1..]
            .iter()
            .map(|r| {
                assert_eq!(r.path, "/twirp/livekit.RoomService/MutePublishedTrack");
                assert_eq!(r.body["room"], "m_123");
                assert_eq!(r.body["identity"], "u_1");
                assert_eq!(r.body["muted"], true);
                r.body["trackSid"].as_str().unwrap()
            })
            .collect();
        assert_eq!(muted_sids, vec!["TR_str", "TR_num", "TR_absent"]);
    }

    #[tokio::test]
    async fn mute_all_skips_keep_identity_and_filters_tracks() {
        let (url, captured) = start_stub(|req| match req.path.as_str() {
            "/twirp/livekit.RoomService/ListParticipants" => ok_json(json!({
                "participants": [
                    {
                        "identity": "host_1",
                        "tracks": [
                            { "sid": "TR_host", "type": "AUDIO", "muted": false }
                        ]
                    },
                    {
                        "identity": "guest_1",
                        "tracks": [
                            { "sid": "TR_g1_mic", "type": "AUDIO", "source": "MICROPHONE", "muted": false },
                            { "sid": "TR_g1_ss", "type": 0, "source": 4, "muted": false },
                            { "sid": "TR_g1_vid", "type": "VIDEO", "muted": false }
                        ]
                    },
                    {
                        "identity": "guest_2",
                        "tracks": [
                            { "sid": "TR_g2_mic", "muted": false }
                        ]
                    }
                ]
            })),
            "/twirp/livekit.RoomService/MutePublishedTrack" => ok_json(json!({})),
            other => panic!("unexpected path: {other}"),
        })
        .await;

        let keys = test_keys();
        let plane = LiveKitMediaPlane::new(&url, keys.clone()).unwrap();
        plane.mute_all("m_room", "host_1").await.unwrap();

        let reqs = captured.lock().unwrap();
        assert_eq!(reqs.len(), 3);
        assert_eq!(reqs[0].path, "/twirp/livekit.RoomService/ListParticipants");
        assert_eq!(reqs[0].body, json!({ "room": "m_room" }));
        assert_eq!(
            reqs[1].body,
            json!({ "room": "m_room", "identity": "guest_1", "trackSid": "TR_g1_mic", "muted": true })
        );
        assert_eq!(
            reqs[2].body,
            json!({ "room": "m_room", "identity": "guest_2", "trackSid": "TR_g2_mic", "muted": true })
        );
    }

    #[tokio::test]
    async fn mute_not_found_and_error_handling() {
        // GetParticipant not_found -> MediaError::NotFound
        let (url_gp_nf, _) = start_stub(|_| StubResponse {
            status: StatusCode::BAD_REQUEST,
            body: r#"{"code":"not_found","msg":"participant not found"}"#.to_owned(),
            delay: Duration::ZERO,
        })
        .await;
        let plane_gp_nf = LiveKitMediaPlane::new(&url_gp_nf, test_keys()).unwrap();
        assert_eq!(
            plane_gp_nf.mute_participant("m_1", "u_1").await,
            Err(MediaError::NotFound)
        );

        // ListParticipants not_found -> Ok(())
        let (url_lp_nf, _) = start_stub(|_| StubResponse {
            status: StatusCode::NOT_FOUND,
            body: String::new(),
            delay: Duration::ZERO,
        })
        .await;
        let plane_lp_nf = LiveKitMediaPlane::new(&url_lp_nf, test_keys()).unwrap();
        assert_eq!(plane_lp_nf.mute_all("m_1", "host").await, Ok(()));

        // Mid-loop MutePublishedTrack not_found is skipped
        let (url_mid_nf, captured_mid) = start_stub(|req| match req.path.as_str() {
            "/twirp/livekit.RoomService/GetParticipant" => ok_json(json!({
                "identity": "u_1",
                "tracks": [
                    { "sid": "TR_gone", "type": "AUDIO", "muted": false },
                    { "sid": "TR_ok", "type": "AUDIO", "muted": false }
                ]
            })),
            "/twirp/livekit.RoomService/MutePublishedTrack" => {
                if req.body["trackSid"] == "TR_gone" {
                    StubResponse {
                        status: StatusCode::BAD_REQUEST,
                        body: r#"{"code":"not_found"}"#.to_owned(),
                        delay: Duration::ZERO,
                    }
                } else {
                    ok_json(json!({}))
                }
            }
            other => panic!("unexpected path: {other}"),
        })
        .await;
        let plane_mid = LiveKitMediaPlane::new(&url_mid_nf, test_keys()).unwrap();
        assert_eq!(plane_mid.mute_participant("m_1", "u_1").await, Ok(()));
        assert_eq!(captured_mid.lock().unwrap().len(), 3);

        // Upstream 500
        let (url_500, _) = start_stub(|_| StubResponse {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            body: r#"{"code":"internal","msg":"boom"}"#.to_owned(),
            delay: Duration::ZERO,
        })
        .await;
        let plane_500 = LiveKitMediaPlane::new(&url_500, test_keys()).unwrap();
        assert_eq!(
            plane_500.mute_participant("m_1", "u_1").await,
            Err(MediaError::Upstream(500))
        );
        assert_eq!(
            plane_500.mute_all("m_1", "host").await,
            Err(MediaError::Upstream(500))
        );
    }

    #[tokio::test]
    async fn mute_respects_timeout_and_one_mib_response_cap() {
        // Overall mute_all deadline
        let (url_slow, _) = start_stub(|req| match req.path.as_str() {
            "/twirp/livekit.RoomService/ListParticipants" => ok_json(json!({
                "participants": [
                    { "identity": "u_1", "tracks": [{ "sid": "TR_1", "muted": false }] },
                    { "identity": "u_2", "tracks": [{ "sid": "TR_2", "muted": false }] },
                    { "identity": "u_3", "tracks": [{ "sid": "TR_3", "muted": false }] }
                ]
            })),
            "/twirp/livekit.RoomService/MutePublishedTrack" => StubResponse {
                status: StatusCode::OK,
                body: "{}".to_owned(),
                delay: Duration::from_millis(30),
            },
            other => panic!("unexpected path: {other}"),
        })
        .await;
        let plane_slow = LiveKitMediaPlane::with_timeouts(
            &url_slow,
            test_keys(),
            Duration::from_millis(200),
            Duration::from_millis(45),
        )
        .unwrap();
        assert_eq!(
            plane_slow.mute_all("m_1", "host").await,
            Err(MediaError::Timeout)
        );

        // Response body over 1 MiB is rejected
        let oversized = format!(
            r#"{{"identity":"u_1","tracks":[],"pad":"{}"}}"#,
            "a".repeat(1024 * 1024 + 32)
        );
        let (url_big, _) = start_stub(move |_| StubResponse {
            status: StatusCode::OK,
            body: oversized.clone(),
            delay: Duration::ZERO,
        })
        .await;
        let plane_big = LiveKitMediaPlane::new(&url_big, test_keys()).unwrap();
        assert!(matches!(
            plane_big.mute_participant("m_1", "u_1").await,
            Err(MediaError::Transport(_))
        ));
    }
}
