//! Clients over real sockets, against the router with a running engine.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

mod api;
mod api_limits;
mod closing;
mod joining;
mod limits;
mod pings;
mod places;
mod product;
mod reports;
mod socket;
mod tokens;
mod webhooks;

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{Duration, Instant};

use achilles_media_token::{Grants, Key, Keys, Validity, Verified, VideoGrant};
use base64ct::{Base64UrlUnpadded, Encoding};
use crabkit_proto as pb;
use crabkit_proto::Message as _;
use pb::signal_request::Message as Req;
use pb::signal_response::Message as Resp;
use serde_json::Value;
use tokio::net::TcpListener;

use self::socket::{Answer, Client, Opened};
use super::limits::ShellLimits;
use super::{Clock, Serving, ShellConfig, ShellStats, serve};
use crate::tests::{ROOM, ended, quiet_config, started};
use crate::{EngineHandle, EngineThread, HostConfig, Started};

const API_KEY: &str = "design-key";
const API_SECRET: &str = "a-test-secret-with-more-than-32-bytes";

pub(super) fn key() -> Key {
    Key::new(API_KEY, API_SECRET).unwrap()
}

/// A running server, with a clock that tests can put forward.
pub(super) struct Server {
    pub(super) address: SocketAddr,
    pub(super) serving: Serving,
    pub(super) engine: EngineHandle,
    pub(super) thread: EngineThread,
    ahead: Arc<AtomicI64>,
}

impl Server {
    pub(super) async fn start(change: impl FnOnce(&mut ShellConfig)) -> Self {
        let mut engine = quiet_config();
        // No test with this server is about an engine that takes its time.
        engine.limits.command_wait = Duration::from_secs(20);
        Self::with_engine(engine, change).await
    }

    pub(super) async fn with_engine(
        mut engine: HostConfig,
        change: impl FnOnce(&mut ShellConfig),
    ) -> Self {
        // As in the settings of the program.
        engine.limit.max_attributes_size =
            u32::try_from(ShellLimits::default().attributes).unwrap();
        let Started {
            handle,
            events,
            thread,
        } = started(engine);
        let mut config = ShellConfig::new(Keys::from(key()));
        let ahead = Arc::new(AtomicI64::new(0));
        let real = config.clock.clone();
        let added = ahead.clone();
        let clock: Clock = Arc::new(move || real() + added.load(Ordering::Relaxed));
        config.clock = clock;
        // Most clients here do not answer a close, and nothing is lost when one is cut off.
        config.limits.linger = Duration::from_millis(200);
        change(&mut config);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        Self {
            address: listener.local_addr().unwrap(),
            serving: serve(listener, handle.clone(), events, config),
            engine: handle,
            thread,
            ahead,
        }
    }

    pub(super) fn now(&self) -> i64 {
        (self.serving.shell.config.clock)()
    }

    pub(super) fn put_forward(&self, seconds: i64) {
        self.ahead.fetch_add(seconds, Ordering::Relaxed);
    }

    /// A join token as the product makes it, valid for a minute from now.
    pub(super) fn token(&self, identity: &str) -> String {
        let validity = Validity {
            not_before: self.now(),
            expires_at: self.now() + 60,
        };
        key().sign(grants(identity), validity).unwrap()
    }

    pub(super) async fn open(&self, path: &str) -> Opened {
        Client::open(self.address, path, &[]).await
    }

    pub(super) async fn get(&self, path: &str) -> Answer {
        socket::get(self.address, path, &[]).await
    }

    /// Calls the server API as our API server does, with a token that has `grant`.
    pub(super) async fn call(&self, method: &str, grant: VideoGrant, body: &Value) -> Answer {
        let bearer = format!("Bearer {}", self.api_token(grant));
        self.post(method, Some(&bearer), "application/json", body.to_string())
            .await
    }

    /// A call of the server API with every part of it as given.
    pub(super) async fn post(
        &self,
        method: &str,
        authorization: Option<&str>,
        form: &str,
        body: impl AsRef<[u8]>,
    ) -> Answer {
        let path = format!("/twirp/livekit.RoomService/{method}");
        let mut headers = vec![("Content-Type", form)];
        headers.extend(authorization.map(|value| ("Authorization", value)));
        socket::post(self.address, &path, &headers, body.as_ref()).await
    }

    /// A token for the server API as our API server makes it: without a name, for a minute.
    pub(super) fn api_token(&self, grant: VideoGrant) -> String {
        let validity = Validity {
            not_before: self.now(),
            expires_at: self.now() + 60,
        };
        let grants = Grants {
            video: Some(grant),
            ..Default::default()
        };
        key().sign(grants, validity).unwrap()
    }

    /// Joins, and returns the client with the answer to the join.
    pub(super) async fn join(&self, identity: &str) -> (Client, pb::JoinResponse) {
        let path = v0(&self.token(identity));
        let mut client = self.open(&path).await.client();
        let Resp::Join(join) = client.message().await else {
            panic!("the answer to the join comes first")
        };
        (client, join)
    }

    pub(super) async fn stats_until(&self, what: &str, done: impl Fn(ShellStats) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !done(self.serving.stats()) {
            let stats = self.serving.stats();
            assert!(Instant::now() < deadline, "timed out: {what}: {stats:?}");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// Stops everything and checks that the engine thread ends.
    pub(super) async fn finish(self) {
        let outgoing = self.serving.stop().await;
        self.engine.shutdown().await;
        ended(self.thread);
        outgoing.finish().await;
    }
}

/// The right to open and close rooms.
pub(super) fn creates() -> VideoGrant {
    VideoGrant {
        room_create: true,
        ..Default::default()
    }
}

/// The right to do everything with the people in `room`.
pub(super) fn admin(room: &str) -> VideoGrant {
    VideoGrant {
        room_admin: true,
        room: room.into(),
        ..Default::default()
    }
}

pub(super) fn grants(identity: &str) -> Grants {
    Grants {
        identity: identity.into(),
        name: "Rina Hartono".into(),
        metadata: r#"{"meetingId":"m-7"}"#.into(),
        video: Some(VideoGrant {
            room_join: true,
            room: ROOM.into(),
            can_publish: Some(true),
            can_subscribe: Some(true),
            can_publish_data: Some(true),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// The address of the older form of the join.
pub(super) fn v0(token: &str) -> String {
    format!("/rtc?access_token={token}&auto_subscribe=1&sdk=js&version=2.25.0&protocol=16")
}

/// The address of the newer form, with the request compressed as a browser does it.
pub(super) fn v1(token: &str, request: &pb::JoinRequest) -> String {
    use std::io::Write as _;
    let mut packer = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    packer.write_all(&request.encode_to_vec()).unwrap();
    let wrapped = pb::WrappedJoinRequest {
        compression: pb::wrapped_join_request::Compression::Gzip as i32,
        join_request: packer.finish().unwrap().into(),
    };
    let text = Base64UrlUnpadded::encode_string(&wrapped.encode_to_vec());
    format!("/rtc/v1?access_token={token}&join_request={text}")
}

pub(super) fn join_request() -> pb::JoinRequest {
    pb::JoinRequest {
        client_info: Some(pb::ClientInfo {
            protocol: 16,
            ..Default::default()
        }),
        connection_settings: Some(pb::ConnectionSettings {
            auto_subscribe: true,
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// What a fresh token says.
pub(super) fn read_token(token: &str, now: i64) -> Verified {
    Keys::from(key()).verify(token, now).unwrap()
}

/// Lets the engine change what `identity` may do.
pub(super) async fn change_rights(
    server: &Server,
    identity: &str,
    rights: pb::ParticipantPermission,
) {
    let request = pb::UpdateParticipantRequest {
        room: ROOM.into(),
        identity: identity.into(),
        permission: Some(rights),
        ..Default::default()
    };
    server.engine.update_participant(request).await.unwrap();
}

pub(super) fn ping() -> Req {
    Req::PingReq(pb::Ping {
        timestamp: 7,
        rtt: 0,
    })
}
