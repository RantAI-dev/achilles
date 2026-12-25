//! Tests that go through the handle, and what the tests of this crate share.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

mod bounds;
pub(crate) mod client;
mod decisions;
mod ending;
mod meeting;
mod panics;

use std::cell::RefCell;
use std::net::SocketAddr;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crabkit_auth::{ClaimGrants, VideoGrant};
use crabkit_config::CodecSpec;
use crabkit_proto as pb;
use crabkit_proto::Message as _;
use crabkit_rtc::{Engine, JoinParams};
use pb::signal_request::Message as Req;
use pb::signal_response::Message as Resp;
use str0m::{Rtc, RtcConfig};

use crate::config::{HostConfig, IceTcpConfig, Listen};
use crate::host::{certificate, engine_config};
use crate::{EngineHandle, HostStats, Started};

pub(crate) const ROOM: &str = "design-review";

/// A join as the shell makes it for a browser of today.
pub(crate) fn join_params(room: &str, identity: &str) -> JoinParams {
    let video = VideoGrant {
        room_join: true,
        room: room.into(),
        ..Default::default()
    };
    JoinParams {
        room: room.into(),
        grants: ClaimGrants {
            identity: identity.into(),
            video: Some(video),
            ..Default::default()
        },
        client: pb::ClientInfo {
            protocol: 16,
            ..Default::default()
        },
        auto_subscribe: true,
        auto_subscribe_data_track: false,
        adaptive_stream: false,
        reconnect: false,
        reconnect_reason: 0,
        disable_ice_lite: false,
        metadata: None,
        attributes: None,
        room_config: None,
        single_pc: true,
        add_track_requests: Vec::new(),
        publisher_offer: None,
        ice_servers: Vec::new(),
    }
}

/// Settings with the two codecs the test clients speak and no socket.
pub(crate) fn quiet_config() -> HostConfig {
    let mut config = HostConfig {
        node_id: "ND_test".into(),
        server_version: "test".into(),
        ..Default::default()
    };
    config.room.enabled_codecs = ["audio/opus", "video/vp8"]
        .map(|mime| CodecSpec {
            mime: mime.into(),
            fmtp_line: String::new(),
        })
        .into();
    config
}

/// Settings with one UDP socket and one ICE over TCP listener on this machine.
pub(crate) fn listening_config() -> HostConfig {
    // Free ports are taken first, because the engine advertises what it is told to bind.
    let udp = std::net::UdpSocket::bind("127.0.0.1:0")
        .and_then(|socket| socket.local_addr())
        .unwrap();
    let tcp = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|socket| socket.local_addr())
        .unwrap();
    let mut config = quiet_config();
    config.udp = vec![Listen::direct(udp)];
    config.ice_tcp = IceTcpConfig {
        listen: vec![Listen::direct(tcp)],
        ..Default::default()
    };
    config
}

/// The same behind an outer address that nobody here can reach. The sockets are at the second one.
pub(crate) fn two_addresses() -> HostConfig {
    let mut config = listening_config();
    for listen in config.udp.iter_mut().chain(&mut config.ice_tcp.listen) {
        listen.advertised.set_ip([192, 0, 2, 10].into());
    }
    config.internal_ip = Some([127, 0, 0, 1].into());
    config
}

/// An engine without sockets and without its loops, for tests that call it themselves.
pub(crate) fn engine(config: &HostConfig) -> Rc<RefCell<Engine>> {
    let settings = engine_config(config, certificate().unwrap());
    Rc::new(RefCell::new(
        Engine::new(Rc::new(settings), Vec::new()).unwrap(),
    ))
}

/// A client's connection that offers a data channel and nothing else.
pub(crate) fn listener(now: Instant) -> (Rtc, str0m::change::SdpPendingOffer, Req) {
    let mut rtc = RtcConfig::new()
        .clear_codecs()
        .enable_opus(true, false)
        .enable_vp8(true)
        .build(now);
    let mut api = rtc.sdp_api();
    api.add_channel("_reliable".into());
    let (offer, pending) = api.apply().unwrap();
    let offer = pb::SessionDescription {
        r#type: "offer".into(),
        sdp: offer.to_sdp_string(),
        ..Default::default()
    };
    (rtc, pending, Req::Offer(offer))
}

/// The username fragment in a session description.
pub(crate) fn ufrag_of(sdp: &str) -> String {
    let line = sdp
        .lines()
        .find_map(|line| line.strip_prefix("a=ice-ufrag:"));
    line.expect("a username fragment").trim().to_owned()
}

pub(crate) fn decoded(message: &[u8]) -> Option<Resp> {
    pb::SignalResponse::decode(message).unwrap().message
}

/// Lets `identity` join `engine` and returns a username fragment the engine then knows.
pub(crate) fn known_ufrag(engine: &Rc<RefCell<Engine>>, identity: &str) -> String {
    let now = Instant::now();
    let joined = engine
        .borrow_mut()
        .join(join_params(ROOM, identity), now)
        .unwrap();
    let (_rtc, _pending, offer) = listener(now);
    engine.borrow_mut().on_signal(
        joined.pid,
        pb::SignalRequest {
            message: Some(offer),
        },
        now,
    );
    let mut answers =
        joined
            .signal
            .take_all()
            .into_iter()
            .filter_map(|item| match item.into_message().message {
                Some(Resp::Answer(answer)) => Some(ufrag_of(&answer.sdp)),
                _ => None,
            });
    answers.next_back().expect("an answer to the offer")
}

/// A STUN binding request (RFC 8489) whose USERNAME names `ufrag` as the receiving side.
/// It carries no integrity attribute, so an ICE agent reads it and does not answer.
pub(crate) fn binding_request(ufrag: &str) -> Vec<u8> {
    stun(&[0x00, 0x01], ufrag)
}

pub(crate) fn stun(kind: &[u8; 2], ufrag: &str) -> Vec<u8> {
    let user = format!("{ufrag}:Jw3x");
    let padded = user.len().div_ceil(4) * 4;
    let mut packet = kind.to_vec();
    packet.extend_from_slice(&u16::try_from(4 + padded).unwrap().to_be_bytes());
    packet.extend_from_slice(&[0x21, 0x12, 0xA4, 0x42]);
    packet.extend_from_slice(&[7; 12]);
    packet.extend_from_slice(&[0x00, 0x06]);
    packet.extend_from_slice(&u16::try_from(user.len()).unwrap().to_be_bytes());
    packet.extend_from_slice(user.as_bytes());
    packet.resize(20 + 4 + padded, 0);
    packet
}

/// `packet` with its length in front (RFC 4571).
pub(crate) fn framed(packet: &[u8]) -> Vec<u8> {
    let mut frame = u16::try_from(packet.len()).unwrap().to_be_bytes().to_vec();
    frame.extend_from_slice(packet);
    frame
}

/// A running engine whose events nobody reads, so none are kept.
pub(crate) fn started(config: HostConfig) -> Started {
    crate::start(config).unwrap()
}

/// Asks for the numbers until `done` likes them, and fails after twenty seconds.
pub(crate) async fn stats_until(
    handle: &EngineHandle,
    what: &str,
    done: impl Fn(&HostStats) -> bool,
) -> HostStats {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let stats = handle.stats().await.unwrap();
        if done(&stats) {
            return stats;
        }
        assert!(Instant::now() < deadline, "timed out: {what}: {stats:?}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

pub(crate) fn tcp_address(config: &HostConfig) -> SocketAddr {
    config.ice_tcp.listen.first().unwrap().advertised
}

/// Waits for the engine thread to end, and fails if it still runs after ten seconds.
pub(crate) fn ended(thread: crate::EngineThread) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !thread.is_finished() {
        assert!(Instant::now() < deadline, "the engine thread still runs");
        std::thread::sleep(Duration::from_millis(5));
    }
    thread.join();
}

/// What the thread of a test logs.
#[derive(Clone, Default)]
pub(crate) struct Log(Arc<Mutex<Vec<u8>>>);

impl Log {
    /// Everything since the last call.
    pub(crate) fn take(&self) -> String {
        String::from_utf8(std::mem::take(&mut *self.0.lock().unwrap())).unwrap()
    }
}

impl std::io::Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().write(bytes)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Collects the log of this thread while the second value lives.
pub(crate) fn log() -> (Log, impl Sized) {
    let log = Log::default();
    let writer = log.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::DEBUG)
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    // While only one subscriber lives, tracing asks the thread that first reaches a log line whether
    // anybody wants it, and the thread of another test says no for all. With two it asks both.
    let second = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
    let guard = tracing::subscriber::set_default(subscriber);
    (log, (guard, second))
}
