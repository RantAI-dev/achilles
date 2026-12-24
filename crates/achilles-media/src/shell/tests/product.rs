//! The clients our API server calls LiveKit with, against this server.

use std::time::{Duration, Instant};

use achilles_core::config::LiveKitKeys;
use achilles_meetings::livekit::{LiveKitEgressPlane, LiveKitMediaPlane};
use achilles_meetings::{EgressPlane, JoinGrant, MediaError, MediaPlane, RoomConfig};
use crabkit_proto as pb;

use super::{API_KEY, API_SECRET, Server};
use crate::tests::client::{Client as Caller, Wire};
use crate::tests::{ROOM, listening_config};

/// The key of the tests, as our API server holds it.
pub(super) fn keys() -> LiveKitKeys {
    LiveKitKeys {
        api_key: API_KEY.into(),
        api_secret: API_SECRET.into(),
    }
}

fn url(server: &Server) -> String {
    format!("http://{}", server.address)
}

/// Whether the microphone and the camera of `identity` are muted, once both are there.
async fn muted(server: &Server, identity: &str) -> Option<(bool, bool)> {
    let info = server
        .engine
        .get_participant(ROOM.into(), identity.into())
        .await
        .unwrap();
    let of = |kind: pb::TrackType| {
        let track = info.tracks.iter().find(|track| track.r#type == kind as i32);
        track.map(|track| track.muted)
    };
    Some((of(pb::TrackType::Audio)?, of(pb::TrackType::Video)?))
}

/// Somebody whose microphone and camera are on.
async fn speaker(server: &Server, identity: &str) -> Caller {
    let mut caller = Caller::join(&server.engine, identity, Wire::Udp).await;
    caller.publish().await;
    let deadline = Instant::now() + Duration::from_secs(20);
    while muted(server, identity).await.is_none() {
        caller.step().await;
        assert!(Instant::now() < deadline, "never published");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    caller
}

#[tokio::test]
async fn our_api_server_can_do_everything_a_host_asks_for() {
    let server = Server::with_engine(listening_config(), |_| {}).await;
    let plane = LiveKitMediaPlane::new(&url(&server), keys()).unwrap();
    for _ in 0..2 {
        assert_eq!(plane.create_room(ROOM, RoomConfig::default()).await, Ok(()));
    }
    let rooms = server.engine.list_rooms(Vec::new()).await.unwrap();
    assert_eq!(rooms.len(), 1);
    assert_eq!(rooms[0].max_participants, 100);

    let grant = JoinGrant {
        identity: "maya".into(),
        name: "Maya Anggraini".into(),
        metadata: r#"{"meetingId":"m-7"}"#.into(),
    };
    let token = plane.issue_join_token(ROOM, &grant, server.now()).unwrap();
    let path = format!("/rtc/validate?access_token={}", token.token);
    assert_eq!(server.get(&path).await.status, 200);

    let _maya = speaker(&server, "maya").await;
    let _bayu = speaker(&server, "bayu").await;
    assert_eq!(plane.mute_participant(ROOM, "maya").await, Ok(()));
    assert_eq!(muted(&server, "maya").await, Some((true, false)));
    assert_eq!(muted(&server, "bayu").await, Some((false, false)));
    // Everybody except the host, who is `rina` here.
    assert_eq!(plane.mute_all(ROOM, "rina").await, Ok(()));
    assert_eq!(muted(&server, "bayu").await, Some((true, false)));

    // What is gone already is no failure for our API server, and it has to be able to tell.
    let gone = Err(MediaError::NotFound);
    assert_eq!(plane.remove_participant(ROOM, "bayu").await, Ok(()));
    assert_eq!(plane.remove_participant(ROOM, "bayu").await, gone);
    assert_eq!(plane.mute_participant(ROOM, "bayu").await, gone);
    assert_eq!(plane.delete_room(ROOM).await, Ok(()));
    assert_eq!(plane.delete_room(ROOM).await, gone);
    assert_eq!(plane.mute_all(ROOM, "rina").await, Ok(()));
    server.finish().await;
}

/// Nothing records here. Our API server must not take that for a recording.
#[tokio::test]
async fn our_api_server_sees_that_there_is_no_recorder() {
    let server = Server::start(|_| {}).await;
    let plane = LiveKitEgressPlane::new(&url(&server), keys()).unwrap();
    let _rina = server.join("rina").await;
    let started = plane.start(ROOM, "org/meeting/recording.mp4").await;
    assert_eq!(started, Err(MediaError::Upstream(501)));
    assert_eq!(plane.stop("EG_1").await, Err(MediaError::Upstream(501)));
    assert_eq!(plane.list_room(ROOM).await, Err(MediaError::Upstream(501)));
    assert_eq!(plane.list_active().await, Err(MediaError::Upstream(501)));
    for room in [ROOM, "standup"] {
        assert_eq!(plane.has_recorder(room).await, Ok(false));
    }
    server.finish().await;
}
