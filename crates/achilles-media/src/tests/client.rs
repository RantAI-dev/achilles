//! A WebRTC client for the tests: str0m with real sockets, signalling through the handle.
//!
//! Everything between it and the engine is real: ICE, DTLS and SRTP over UDP, or over a TCP
//! connection with RFC 4571 framing.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use crabkit_proto as pb;
use pb::signal_request::Message as Req;
use pb::signal_response::Message as Resp;
use str0m::change::{SdpAnswer, SdpApi, SdpPendingOffer};
use str0m::format::Codec;
use str0m::media::{Direction, Frequency, MediaKind, MediaTime, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, Input, Output, Rtc, RtcConfig};
use tokio::net::{TcpSocket, TcpStream, UdpSocket};

use super::{ROOM, decoded, join_params};
use crate::{EngineHandle, Session};

const FRAME: Duration = Duration::from_millis(20);
const AUDIO_LEN: usize = 60;
/// Long enough for several packets per picture.
const VIDEO_LEN: usize = 3000;

/// How a client reaches the engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Wire {
    Udp,
    /// A network that drops UDP: the client has no UDP socket at all.
    Tcp,
}

/// What the engine sends on a new track until the first sound comes. On a loaded machine that takes
/// longer than it waits.
const SILENCE: [u8; 3] = [0xf8, 0xff, 0xfe];

pub(crate) struct Frame {
    pub(crate) codec: Codec,
    /// The m-line it came in on.
    pub(crate) mid: Mid,
    pub(crate) data: Vec<u8>,
}

impl Frame {
    /// Every frame ends with its number, so what arrives can be told apart.
    pub(crate) fn number(&self) -> u64 {
        u64::from_be_bytes(self.data[self.data.len() - 8..].try_into().unwrap())
    }
}

fn numbered(mut data: Vec<u8>, number: u64) -> Vec<u8> {
    let n = data.len();
    data[n - 8..].copy_from_slice(&number.to_be_bytes());
    data
}

pub(crate) fn audio(number: u64) -> Vec<u8> {
    numbered(vec![0xf8; AUDIO_LEN], number)
}

/// A VP8 frame header (RFC 6386, section 9.1) and filling.
pub(crate) fn video(number: u64, key: bool) -> Vec<u8> {
    let mut data = vec![0x55; VIDEO_LEN];
    if key {
        // 640 by 360
        data[..10].copy_from_slice(&[0x10, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0x68, 0x01]);
    } else {
        data[..3].copy_from_slice(&[0x11, 0, 0]);
    }
    numbered(data, number)
}

enum Link {
    Udp(UdpSocket),
    /// ICE over TCP, the active side: the client connects when it has its first check to send.
    Tcp {
        unconnected: Option<TcpSocket>,
        stream: Option<TcpStream>,
        /// The engine's end, known from the first packet for it.
        peer: Option<SocketAddr>,
        /// Frames not written yet.
        outgoing: Vec<u8>,
        /// Bytes read that are not a whole frame yet.
        incoming: Vec<u8>,
    },
}

impl Link {
    fn protocol(&self) -> Protocol {
        match self {
            Self::Udp(_) => Protocol::Udp,
            Self::Tcp { .. } => Protocol::Tcp,
        }
    }

    fn send(&mut self, packet: &[u8], to: SocketAddr) {
        match self {
            // A full socket buffer loses the packet, as a network would.
            Self::Udp(socket) => drop(socket.try_send_to(packet, to)),
            Self::Tcp { peer, outgoing, .. } => {
                *peer = Some(to);
                outgoing.extend_from_slice(&u16::try_from(packet.len()).unwrap().to_be_bytes());
                outgoing.extend_from_slice(packet);
            }
        }
    }

    /// Connects if there is something to write for the first time, and writes what the
    /// connection takes.
    async fn flush(&mut self) {
        let Self::Tcp {
            unconnected,
            stream,
            peer,
            outgoing,
            ..
        } = self
        else {
            return;
        };
        if outgoing.is_empty() {
            return;
        }
        if let Some(to) = *peer
            && let Some(socket) = unconnected.take()
        {
            *stream = Some(socket.connect(to).await.expect("the engine listens"));
        }
        let Some(stream) = stream else { return };
        while !outgoing.is_empty() {
            match stream.try_write(outgoing) {
                Ok(written) if written > 0 => drop(outgoing.drain(..written)),
                _ => break,
            }
        }
    }

    /// Every packet that has arrived, and from where.
    fn arrived(&mut self) -> Vec<(SocketAddr, Vec<u8>)> {
        let mut packets = Vec::new();
        let mut buffer = [0; 4096];
        match self {
            Self::Udp(socket) => {
                while let Ok((n, source)) = socket.try_recv_from(&mut buffer) {
                    packets.push((source, buffer[..n].to_vec()));
                }
            }
            Self::Tcp {
                stream: Some(stream),
                peer: Some(peer),
                incoming,
                ..
            } => {
                while let Ok(n) = stream.try_read(&mut buffer) {
                    if n == 0 {
                        break;
                    }
                    incoming.extend_from_slice(&buffer[..n]);
                }
                while incoming.len() >= 2 {
                    let end = 2 + usize::from(u16::from_be_bytes([incoming[0], incoming[1]]));
                    if incoming.len() < end {
                        break;
                    }
                    packets.push((*peer, incoming[2..end].to_vec()));
                    incoming.drain(..end);
                }
            }
            Self::Tcp { .. } => {}
        }
        packets
    }
}

/// `sdp` without the candidates this machine does not listen on: a client has no way to them.
fn reachable(sdp: &str) -> String {
    let elsewhere = |line: &&str| line.starts_with("a=candidate:") && !line.contains(" 127.0.0.1 ");
    sdp.split_inclusive('\n')
        .filter(|line| !elsewhere(line))
        .collect()
}

pub(crate) struct Client {
    handle: EngineHandle,
    pub(crate) session: Session,
    link: Link,
    addr: SocketAddr,
    pub(crate) rtc: Rtc,
    pending: Option<SdpPendingOffer>,
    /// m-lines the engine asked for and this client has not offered yet.
    wanted: pb::MediaSectionsRequirement,
    next_timeout: Instant,
    /// The last state seen of each participant, by identity.
    others: Vec<(String, i32)>,
    pub(crate) received: Vec<Frame>,
    keyframe_requested: bool,
}

pub(crate) struct Publication {
    mic: Mid,
    cam: Mid,
    /// The number of the next sound and picture.
    pub(crate) sent: u64,
    pub(crate) next: Instant,
}

impl Client {
    pub(crate) async fn join(handle: &EngineHandle, identity: &str, wire: Wire) -> Self {
        let session = handle
            .join(join_params(ROOM, identity))
            .await
            .expect("join");
        let now = Instant::now();
        let mut rtc = RtcConfig::new()
            .clear_codecs()
            .enable_opus(true, false)
            .enable_vp8(true)
            .build(now);
        let (link, addr) = match wire {
            Wire::Udp => {
                let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
                let addr = socket.local_addr().unwrap();
                rtc.add_local_candidate(Candidate::host(addr, "udp").unwrap());
                (Link::Udp(socket), addr)
            }
            Wire::Tcp => {
                let socket = TcpSocket::new_v4().unwrap();
                socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
                let addr = socket.local_addr().unwrap();
                rtc.add_local_candidate(Candidate::host(addr, "tcp").unwrap());
                let link = Link::Tcp {
                    unconnected: Some(socket),
                    stream: None,
                    peer: None,
                    outgoing: Vec::new(),
                    incoming: Vec::new(),
                };
                (link, addr)
            }
        };
        Self {
            handle: handle.clone(),
            session,
            link,
            addr,
            rtc,
            pending: None,
            wanted: pb::MediaSectionsRequirement::default(),
            next_timeout: now,
            others: Vec::new(),
            received: Vec::new(),
            keyframe_requested: true,
        }
    }

    pub(crate) async fn send(&self, message: Req) {
        let request = pb::SignalRequest {
            message: Some(message),
        };
        self.handle
            .signal(self.session.id, request)
            .await
            .expect("the session takes messages");
    }

    /// Offers what `change` adds to the connection.
    pub(crate) async fn offer<T>(&mut self, change: impl FnOnce(&mut SdpApi) -> T) -> T {
        let mut api = self.rtc.sdp_api();
        let out = change(&mut api);
        let (offer, pending) = api.apply().expect("something to negotiate");
        self.pending = Some(pending);
        let offer = pb::SessionDescription {
            r#type: "offer".into(),
            sdp: offer.to_sdp_string(),
            ..Default::default()
        };
        self.send(Req::Offer(offer)).await;
        out
    }

    pub(crate) fn state_of(&self, identity: &str) -> Option<i32> {
        self.others
            .iter()
            .rev()
            .find(|(other, _)| other == identity)
            .map(|(_, state)| *state)
    }

    /// Handles all that has arrived, by signal, socket or clock.
    pub(crate) async fn step(&mut self) {
        while let Some(message) = self.session.signals.try_recv() {
            match decoded(&message) {
                Some(Resp::Answer(answer)) => {
                    let answer =
                        SdpAnswer::from_sdp_string(&reachable(&answer.sdp)).expect("answer");
                    let pending = self.pending.take().expect("an offer to answer");
                    self.rtc
                        .sdp_api()
                        .accept_answer(pending, answer)
                        .expect("accept answer");
                }
                Some(Resp::MediaSectionsRequirement(more)) => {
                    self.wanted.num_audios += more.num_audios;
                    self.wanted.num_videos += more.num_videos;
                }
                Some(Resp::Update(update)) => {
                    self.others.extend(
                        update
                            .participants
                            .into_iter()
                            .map(|p| (p.identity, p.state)),
                    );
                }
                _ => {}
            }
        }
        if self.wanted != pb::MediaSectionsRequirement::default() && self.pending.is_none() {
            let want = std::mem::take(&mut self.wanted);
            self.offer(|api| {
                for (kind, count) in [
                    (MediaKind::Audio, want.num_audios),
                    (MediaKind::Video, want.num_videos),
                ] {
                    for _ in 0..count {
                        api.add_media(kind, Direction::RecvOnly, None, None, None);
                    }
                }
            })
            .await;
        }
        // Media can arrive before the answer that describes it, and the client would drop it, the
        // first key frame included. A browser then asks for another one. This client reads later.
        let arrived = if self.pending.is_none() {
            self.link.arrived()
        } else {
            Vec::new()
        };
        for (source, packet) in arrived {
            let Ok(contents) = packet.as_slice().try_into() else {
                continue;
            };
            let received = Receive {
                proto: self.link.protocol(),
                source,
                destination: self.addr,
                contents,
            };
            self.rtc
                .handle_input(Input::Receive(Instant::now(), received))
                .expect("receive");
            self.poll();
        }
        if Instant::now() >= self.next_timeout {
            self.rtc
                .handle_input(Input::Timeout(Instant::now()))
                .expect("timeout");
        }
        self.poll();
        self.link.flush().await;
    }

    fn poll(&mut self) {
        loop {
            match self.rtc.poll_output().expect("poll") {
                Output::Timeout(at) => {
                    self.next_timeout = at;
                    return;
                }
                Output::Transmit(packet) => self.link.send(&packet.contents, packet.destination),
                Output::Event(Event::MediaData(media)) if media.data[..] == SILENCE => {}
                Output::Event(Event::MediaData(media)) => self.received.push(Frame {
                    codec: media.params.spec().codec,
                    mid: media.mid,
                    data: media.data.to_vec(),
                }),
                Output::Event(Event::KeyframeRequest(_)) => self.keyframe_requested = true,
                Output::Event(_) => {}
            }
        }
    }

    /// Announces and offers a microphone and a camera.
    pub(crate) async fn publish(&mut self) -> Publication {
        let tracks = [
            ("mic", pb::TrackType::Audio, pb::TrackSource::Microphone),
            ("cam", pb::TrackType::Video, pb::TrackSource::Camera),
        ];
        for (cid, kind, source) in tracks {
            let track = pb::AddTrackRequest {
                cid: cid.into(),
                name: cid.into(),
                r#type: kind as i32,
                source: source as i32,
                ..Default::default()
            };
            self.send(Req::AddTrack(track)).await;
        }
        let (mic, cam) = self
            .offer(|api| {
                let mut add = |kind, cid: &str| {
                    api.add_media(
                        kind,
                        Direction::SendOnly,
                        Some("maya".into()),
                        Some(cid.into()),
                        None,
                    )
                };
                (add(MediaKind::Audio, "mic"), add(MediaKind::Video, "cam"))
            })
            .await;
        Publication {
            mic,
            cam,
            sent: 0,
            next: Instant::now(),
        }
    }

    /// Sends the next sound and picture when their time has come.
    pub(crate) fn talk(&mut self, publication: &mut Publication) {
        if Instant::now() < publication.next {
            return;
        }
        let key = std::mem::take(&mut self.keyframe_requested);
        let sent = publication.sent;
        self.write(
            publication.mic,
            MediaTime::new(sent * 960, Frequency::FORTY_EIGHT_KHZ),
            &audio(sent),
        );
        self.write(
            publication.cam,
            MediaTime::new(sent * 1800, Frequency::NINETY_KHZ),
            &video(sent, key),
        );
        publication.sent += 1;
        publication.next += FRAME;
    }

    fn write(&mut self, mid: Mid, time: MediaTime, data: &[u8]) {
        let writer = self.rtc.writer(mid).expect("negotiated");
        let pt = writer.payload_params().next().expect("a codec").pt();
        writer.write(pt, Instant::now(), time, data).expect("write");
        self.poll();
    }

    pub(crate) fn received(&self, codec: Codec) -> Vec<&Frame> {
        self.received
            .iter()
            .filter(|frame| frame.codec == codec)
            .collect()
    }
}

/// Steps both clients until `done`, and fails when that takes longer than twenty seconds.
pub(crate) async fn until(
    what: &str,
    a: &mut Client,
    b: &mut Client,
    mut done: impl FnMut(&mut Client, &mut Client) -> bool,
) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        a.step().await;
        b.step().await;
        if done(a, b) {
            return;
        }
        assert!(Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
}
