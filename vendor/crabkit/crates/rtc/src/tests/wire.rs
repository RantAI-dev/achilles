//! Clients with real connections (ICE, DTLS and SRTP over loopback sockets) for
//! one engine or several, on a clock of their own: a test of seconds takes
//! milliseconds and does not depend on the load of the machine.

use std::collections::VecDeque;
use std::net::{SocketAddr, UdpSocket};

use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::media::{Direction, Rid, Simulcast, SimulcastLayer};
use str0m::net::{Protocol, Receive};
use str0m::rtp::{ExtensionValues, RtpWrite};
use str0m::{Candidate, Event, Input, Output, Rtc, RtcConfig};

use super::*;
use crate::engine::MediaSocket;
use crate::pc::PcId;
use crate::udp::{TxBatch, bind_media_socket};

const STEP: Duration = Duration::from_millis(20);
/// Between two packets of sound and two pictures.
const PACE: Duration = Duration::from_millis(40);

/// The payload type str0m gives it.
const OPUS: u8 = 111;

/// The connection a client sends on, and the one it receives on.
pub const UP: usize = 0;
pub const DOWN: usize = 1;

/// A packet a client received.
#[derive(Debug, Clone)]
pub struct Got {
    pub at: Instant,
    pub kind: MediaKind,
    pub payload: Vec<u8>,
    pub mid: Mid,
    pub seq: u64,
    /// the last packet of a picture
    pub marker: bool,
}

impl Got {
    pub fn is_key(&self) -> bool {
        self.kind == MediaKind::Video && Codec::Vp8.is_keyframe(&self.payload)
    }

    /// Made by the server so that a silent track arrives at all.
    pub fn is_blank(&self) -> bool {
        self.payload.len() < 4
    }
}

/// A camera or a shared screen of a client, in several sizes or in one.
pub struct Cam {
    pub cid: String,
    pub mid: Mid,
    pub sid: String,
    pub sizes: Vec<Size>,
}

/// One size of a camera.
pub struct Size {
    pub rid: Option<Rid>,
    /// the server asked for a key frame: the next picture is one
    keyframe: bool,
    /// the server says nobody needs it
    pub is_off: bool,
    seq: u64,
    /// when a key frame was sent
    pub keys: Vec<Instant>,
}

/// Packets of a key frame, and of another picture: at 25 pictures a second about as many
/// packets as a camera of 640 x 360 has.
const KEY_PACKETS: usize = 6;
const PACKETS: usize = 2;

pub struct Peer {
    pub rtc: Rtc,
    socket: UdpSocket,
    addr: SocketAddr,
    timeout: Instant,
    pending: Option<SdpPendingOffer>,
    /// packets to the server are lost
    cut_out: bool,
    /// packets from the server are lost
    pub cut_in: bool,
    /// how long a packet from the server takes
    pub late: Duration,
    /// of the media from the server every so many-th packet is lost, 0 for none
    pub thin: usize,
    media: usize,
    inbox: VecDeque<(Instant, SocketAddr, Vec<u8>)>,
    /// the port it had before the last ICE restart, which nobody reads any more
    old: Option<UdpSocket>,
    /// when media was sent to the old port
    pub to_old: Vec<Instant>,
}

fn client_socket() -> (UdpSocket, SocketAddr) {
    let socket = UdpSocket::bind("127.0.0.1:0").expect("socket");
    socket.set_nonblocking(true).expect("nonblocking");
    let addr = socket.local_addr().expect("address");
    (socket, addr)
}

/// RTP or RTCP, not STUN or DTLS (RFC 7983).
fn is_media(packet: &[u8]) -> bool {
    (128..192).contains(&packet[0])
}

impl Peer {
    fn new(now: Instant, nacks: bool) -> Self {
        let (socket, addr) = client_socket();
        let mut config = RtcConfig::new().set_rtp_mode(true).clear_codecs().enable_opus(true, false).enable_vp8(true);
        // what a browser offers, with its numbers: each with RTX
        config = config.enable_vp9(true).enable_h264(true).enable_av1(true);
        if !nacks {
            config.codec_config().clear();
            config = config.enable_opus(true, false);
            let vp8 = str0m::format::Codec::Vp8;
            config.codec_config().add_config(96.into(), None, vp8, str0m::media::Frequency::NINETY_KHZ, None, Default::default());
        }
        // a browser goes on to check a pair that does not answer
        config.set_max_stun_retransmits(100);
        config.set_max_stun_rto(Duration::from_millis(2500));
        let mut rtc = config.build(now);
        rtc.add_local_candidate(Candidate::host(addr, "udp").expect("candidate"));
        Self {
            rtc,
            socket,
            addr,
            timeout: now,
            pending: None,
            cut_out: false,
            cut_in: false,
            late: Duration::ZERO,
            thin: 0,
            media: 0,
            inbox: VecDeque::new(),
            old: None,
            to_old: Vec::new(),
        }
    }
}

pub struct Client {
    pub engine: usize,
    pub joined: crate::session::Joined,
    pub peers: [Peer; 2],
    pub got: Vec<Got>,
    /// what the server says of the quality: (when, participant sid, quality)
    pub quality: Vec<(Instant, String, pb::ConnectionQuality)>,
    /// (when, the message)
    pub leaves: Vec<(Instant, pb::LeaveRequest)>,
    /// the last state of each participant it was told of
    pub others: std::collections::HashMap<String, pb::ParticipantInfo>,
    /// when the server closed the signal connection
    pub closed: Option<Instant>,
    /// its signal connection takes nothing and brings nothing
    pub is_mute: bool,
    /// it does not send its answers, a test does
    pub keeps_answers: bool,
    /// to every offer of the server
    pub answers: Vec<pb::SessionDescription>,
    /// one connection for both directions: sections it still has to offer
    sections: Vec<MediaKind>,
    /// the last description the server gave of what it sends
    pub sdp: String,
    pub mic: Option<Mid>,
    pub cam: Option<Mid>,
    pub cams: Vec<Cam>,
    /// number of the next packets
    pub next: u32,
    keyframe: bool,
}

type Mesh = Rc<RefCell<Vec<(usize, Vec<Relay>)>>>;

pub struct Net {
    pub now: Instant,
    pub engines: Vec<Engine>,
    addrs: Vec<SocketAddr>,
    pub clients: Vec<Client>,
    /// clients use one connection, [`UP`], for both directions
    pub single_pc: bool,
    /// clients who join ask again for packets that are lost
    pub nacks: bool,
    mesh: Mesh,
    last_tick: Instant,
}

fn engine_at(shard: u16) -> (Engine, SocketAddr) {
    let Ok(mut cfg) = Rc::try_unwrap(config(Default::default())) else { unreachable!() };
    let socket = bind_media_socket("127.0.0.1:0".parse().expect("address"), false).expect("socket");
    let addr = socket.local_addr().expect("address");
    cfg.rtc.candidates = vec![addr];
    cfg.fanout_threshold = if shard == 0 { 0 } else { 1000 };
    let tx = TxBatch::new(socket);
    (Engine::new(Rc::new(cfg), vec![MediaSocket { advertised: addr, tx }]).expect("engine"), addr)
}

pub fn join_params(room: &str, identity: &str, protocol: i32) -> JoinParams {
    let grants = ClaimGrants {
        identity: identity.into(),
        video: Some(VideoGrant { room_join: true, room: room.into(), ..Default::default() }),
        ..Default::default()
    };
    JoinParams {
        room: room.into(),
        grants,
        client: pb::ClientInfo { protocol, ..Default::default() },
        auto_subscribe: true,
        auto_subscribe_data_track: false,
        adaptive_stream: false,
        reconnect: false,
        reconnect_reason: 0,
        disable_ice_lite: false,
        metadata: None,
        attributes: None,
        room_config: None,
        single_pc: false,
        add_track_requests: Vec::new(),
        publisher_offer: None,
        ice_servers: Vec::new(),
    }
}

impl Net {
    pub fn new() -> Self {
        Self::with(1)
    }

    /// Two shards of one server: rooms live on the first, connections that
    /// receive on the second.
    pub fn two_shards() -> Self {
        let mut net = Self::with(2);
        let load: Arc<[std::sync::atomic::AtomicUsize]> = Arc::from([1000.into(), 0.into()]);
        for (i, e) in net.engines.iter_mut().enumerate() {
            let mesh = net.mesh.clone();
            let send = move |to: u16, batch, _| {
                mesh.borrow_mut().push((usize::from(to), batch));
                true
            };
            e.set_mesh(i as u16, load.clone(), Box::new(send));
        }
        net
    }

    pub fn single_pc() -> Self {
        Self { single_pc: true, ..Self::with(1) }
    }

    fn with(n: u16) -> Self {
        let (engines, addrs) = (0..n).map(engine_at).unzip();
        let now = Instant::now();
        Self { now, engines, addrs, clients: Vec::new(), single_pc: false, nacks: true, mesh: Mesh::default(), last_tick: now }
    }

    pub fn join(&mut self, room: &str, identity: &str) -> usize {
        self.join_as(JoinParams { single_pc: self.single_pc, ..join_params(room, identity, 16) })
    }

    /// Rooms live on the first engine.
    pub fn join_as(&mut self, params: JoinParams) -> usize {
        let joined = self.engines[0].join(params, self.now).expect("join");
        self.clients.push(Client {
            engine: 0,
            joined,
            peers: [Peer::new(self.now, self.nacks), Peer::new(self.now, self.nacks)],
            got: Vec::new(),
            quality: Vec::new(),
            leaves: Vec::new(),
            others: Default::default(),
            closed: None,
            is_mute: false,
            keeps_answers: false,
            answers: Vec::new(),
            sections: Vec::new(),
            sdp: String::new(),
            mic: None,
            cam: None,
            cams: Vec::new(),
            next: 1,
            keyframe: true,
        });
        self.clients.len() - 1
    }

    /// A new signal connection for the same participant. The answer is what the server says.
    pub fn resume(&mut self, who: usize, room: &str, identity: &str) -> Result<(), crate::session::JoinError> {
        let params = JoinParams { reconnect: true, single_pc: self.single_pc, ..join_params(room, identity, 16) };
        let joined = self.engines[0].join(params, self.now)?;
        let c = &mut self.clients[who];
        (c.joined, c.closed, c.is_mute) = (joined, None, false);
        self.settle();
        Ok(())
    }

    pub fn signal(&mut self, who: usize, message: Req) {
        let c = &self.clients[who];
        let message = pb::SignalRequest { message: Some(message) };
        self.engines[c.engine].on_signal(c.joined.pid, message, self.now);
        self.engines[c.engine].process(self.now);
    }

    /// Announce and offer a microphone or a camera.
    pub fn publish(&mut self, who: usize, kind: MediaKind) {
        let (cid, typ, source) = if kind == MediaKind::Audio {
            ("mic", pb::TrackType::Audio, pb::TrackSource::Microphone)
        } else {
            ("cam", pb::TrackType::Video, pb::TrackSource::Camera)
        };
        let add = pb::AddTrackRequest {
            cid: cid.into(),
            name: cid.into(),
            r#type: typ as i32,
            source: source as i32,
            ..Default::default()
        };
        self.signal(who, Req::AddTrack(add));
        let mut mid = None;
        self.offer(who, |api| mid = Some(api.add_media(kind, Direction::SendOnly, Some("stream".into()), Some(cid.into()), None)));
        let c = &mut self.clients[who];
        *(if kind == MediaKind::Audio { &mut c.mic } else { &mut c.cam }) = mid;
    }

    /// Announce and offer a picture `cid`, in sizes named by `rids` or in one.
    pub fn show(&mut self, who: usize, cid: &str, rids: &[&str]) {
        let layer = |(quality, rid): (usize, &&str)| pb::VideoLayer {
            quality: quality as i32,
            width: 320 << quality,
            height: 180 << quality,
            rid: (*rid).into(),
            ..Default::default()
        };
        let add = pb::AddTrackRequest {
            cid: cid.into(),
            name: cid.into(),
            r#type: pb::TrackType::Video as i32,
            layers: rids.iter().enumerate().map(layer).collect(),
            ..Default::default()
        };
        self.signal(who, Req::AddTrack(add));
        let simulcast = (!rids.is_empty()).then(|| {
            let mut simulcast = Simulcast::new();
            rids.iter().for_each(|rid| simulcast.add_send_layer(SimulcastLayer::new(rid)));
            simulcast
        });
        let mut mid = None;
        self.offer(who, |api| {
            mid = Some(api.add_media(MediaKind::Video, Direction::SendOnly, Some("stream".into()), Some(cid.into()), simulcast));
        });
        let size = |rid: Option<Rid>| Size { rid, keyframe: true, is_off: false, seq: 1, keys: Vec::new() };
        let sizes = if rids.is_empty() { vec![size(None)] } else { rids.iter().map(|r| size(Some(Rid::from(*r)))).collect() };
        self.clients[who].cams.push(Cam { cid: cid.into(), mid: mid.expect("added"), sid: String::new(), sizes });
    }

    /// New ICE credentials and a new port for the connection it sends on, as in a browser.
    /// Nobody reads the old port any more.
    pub fn restart_ice_elsewhere(&mut self, who: usize) {
        let (socket, addr) = client_socket();
        let up = &mut self.clients[who].peers[UP];
        up.old = Some(std::mem::replace(&mut up.socket, socket));
        up.addr = addr;
        up.inbox.clear();
        self.offer(who, |api| {
            api.ice_restart(false);
        });
    }

    /// New ICE credentials for the connection it sends on.
    pub fn restart_ice(&mut self, who: usize) {
        self.offer(who, |api| {
            api.ice_restart(true);
        });
    }

    fn offer(&mut self, who: usize, change: impl FnOnce(&mut str0m::change::SdpApi<'_>)) {
        let up = &mut self.clients[who].peers[UP];
        let mut api = up.rtc.sdp_api();
        change(&mut api);
        let (offer, pending) = api.apply().expect("something to offer");
        up.pending = Some(pending);
        let sdp = offer.to_sdp_string();
        self.signal(who, Req::Offer(pb::SessionDescription { r#type: "offer".into(), sdp, id: 1, ..Default::default() }));
    }

    /// All packets of these connections are lost from now on, or none.
    pub fn cut(&mut self, who: usize, ways: &[usize], cut: bool) {
        for way in ways {
            let peer = &mut self.clients[who].peers[*way];
            (peer.cut_out, peer.cut_in) = (cut, cut);
        }
    }

    /// The network of `who` is gone: no packet, no message, and no socket closes.
    pub fn lose(&mut self, who: usize) {
        self.cut(who, &[UP, DOWN], true);
        self.clients[who].is_mute = true;
    }

    /// The network is back. The old signal connection, if it is still there, brings the client
    /// what waited in it.
    pub fn restore(&mut self, who: usize) {
        self.cut(who, &[UP, DOWN], false);
        self.clients[who].is_mute = false;
    }

    /// The signal connection the client has now is closed for the server.
    pub fn close_signal(&mut self, who: usize, queue: &crate::SignalQueue) {
        let pid = self.clients[who].joined.pid;
        self.engines[0].signal_closed(pid, queue, self.now);
    }

    /// A packet that somebody sends with the address of `who`.
    pub fn forge(&mut self, who: usize, way: usize, packet: &[u8]) {
        let from = self.clients[who].peers[way].addr;
        for e in &mut self.engines {
            e.on_datagram(self.now, 0, from, packet);
        }
    }

    pub fn is_there(&self, who: usize) -> bool {
        self.engines[0].parts.contains_key(&self.clients[who].joined.pid)
    }

    /// For `time`, everybody who publishes sends a packet of sound and a picture
    /// every 40 ms, whether it arrives or not.
    pub fn talk(&mut self, time: Duration) {
        let end = self.now + time;
        while self.now < end {
            for who in 0..self.clients.len() {
                self.speak(who);
            }
            self.pass(PACE);
        }
    }

    fn speak(&mut self, who: usize) {
        let (now, c) = (self.now, &mut self.clients[who]);
        let n = c.next;
        c.next += 1;
        let rtc = &mut c.peers[UP].rtc;
        if let Some(mid) = c.mic {
            let ext = ExtensionValues { mid: Some(mid), audio_level: Some(-10), voice_activity: Some(true), ..Default::default() };
            let mut api = rtc.direct_api();
            let tx = api.stream_tx_by_mid(mid, None).expect("negotiated");
            tx.write_rtp(RtpWrite::new(OPUS.into(), u64::from(n).into(), n * 1920, now, vec![0xf8; 20]).ext_vals(ext));
        }
        if let Some(mid) = c.cam {
            // VP8: payload descriptor, then the first bytes of the frame
            let frame: &[u8] = if std::mem::take(&mut c.keyframe) {
                &[0x10, 0x10, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 2, 0x68, 1]
            } else {
                &[0x10, 0x11, 0, 0, 0, 0, 0]
            };
            let pt = rtc.media(mid).expect("negotiated").remote_pts()[0];
            let ext = ExtensionValues { mid: Some(mid), ..Default::default() };
            let mut api = rtc.direct_api();
            let tx = api.stream_tx_by_mid(mid, None).expect("negotiated");
            tx.write_rtp(RtpWrite::new(pt, u64::from(n).into(), n * 3600, now, frame.to_vec()).marker(true).ext_vals(ext));
        }
        for cam in &mut c.cams {
            let pt = rtc.media(cam.mid).expect("a section").remote_pts().first().copied();
            let Some(pt) = pt else { continue }; // no answer yet
            for size in cam.sizes.iter_mut().filter(|size| !size.is_off) {
                let is_key = std::mem::take(&mut size.keyframe);
                if is_key {
                    size.keys.push(now);
                }
                let packets = if is_key { KEY_PACKETS } else { PACKETS };
                for i in 0..packets {
                    let payload: &[u8] = match (i, is_key) {
                        (0, true) => &[0x10, 0x10, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 2, 0x68, 1],
                        (0, false) => &[0x10, 0x11, 0, 0, 0, 0, 0],
                        _ => &[0, 7, 7, 7, 7, 7, 7],
                    };
                    let ext = ExtensionValues { mid: Some(cam.mid), rid: size.rid, ..Default::default() };
                    let mut api = rtc.direct_api();
                    let tx = api.stream_tx_by_mid(cam.mid, size.rid).expect("negotiated");
                    let packet = RtpWrite::new(pt, size.seq.into(), n * 3600, now, payload.to_vec());
                    tx.write_rtp(packet.marker(i + 1 == packets).ext_vals(ext));
                    size.seq += 1;
                }
            }
        }
        self.settle();
    }

    /// Time passes. Nobody sends a ping over signalling: the media is enough.
    pub fn pass(&mut self, time: Duration) {
        let end = self.now + time;
        while self.now < end {
            self.now += STEP;
            self.settle();
        }
    }

    /// When the connections of the servers want a timeout, and what for.
    fn wanted(&self) -> String {
        let pcs = self.engines.iter().flat_map(|e| &e.pcs);
        let wanted = pcs.filter_map(|(id, pc)| Some((id, pc.next_timeout?.saturating_duration_since(self.now), pc.rtc.last_timeout_reason())));
        format!("{:?}", wanted.collect::<Vec<_>>())
    }

    /// How often each connection is due in `time`, while the clients send nothing: for its pacer, and
    /// for all else. The clock moves on, and a sleep takes a millisecond at least, as it does with tokio.
    pub fn rounds(&mut self, time: Duration) -> Vec<(PcId, [usize; 2])> {
        let (start, end) = (self.now, self.now + time);
        self.now = end;
        let count = |e: &mut Engine| {
            let (mut now, mut rounds) = (start, std::collections::HashMap::<PcId, [usize; 2]>::new());
            while let Some(at) = e.next_deadline().filter(|at| *at < end) {
                now = at.max(now + Duration::from_millis(1));
                for (id, pc) in e.pcs.iter().filter(|(_, pc)| pc.next_timeout.is_some_and(|at| at <= now)) {
                    let paced = matches!(pc.rtc.last_timeout_reason(), str0m::Reason::Pacer(_));
                    rounds.entry(*id).or_default()[usize::from(!paced)] += 1;
                }
                e.on_timeout(now);
            }
            rounds
        };
        self.engines.iter_mut().flat_map(count).collect()
    }

    /// Everything that is due now, until nothing moves any more.
    pub fn settle(&mut self) {
        for round in 0.. {
            assert!(round < 10_000, "nothing settles: {}", self.wanted());
            let mut moved = false;
            for i in 0..self.clients.len() {
                moved |= self.step(i);
            }
            let tick = self.now.duration_since(self.last_tick) >= Duration::from_millis(100);
            for e in &mut self.engines {
                // with an estimator each packet leaves a microsecond after the last one
                let soon = self.now + Duration::from_millis(1);
                if let Some(at) = e.next_deadline().filter(|at| *at <= soon) {
                    moved = true;
                    e.on_timeout(at.max(self.now));
                }
                if tick {
                    e.tick(self.now);
                }
            }
            if tick {
                self.last_tick = self.now;
            }
            let batches = std::mem::take(&mut *self.mesh.borrow_mut());
            for (to, batch) in batches {
                moved = true;
                self.engines[to].on_relay_batch(batch, self.now);
            }
            if !moved {
                return;
            }
        }
    }

    fn step(&mut self, who: usize) -> bool {
        let now = self.now;
        let mut moved = false;
        if !self.clients[who].is_mute {
            for message in self.clients[who].joined.signal.take_all() {
                moved = true;
                self.hear(who, message.into_message().message);
            }
            let c = &mut self.clients[who];
            if c.joined.signal.is_closed() {
                c.closed.get_or_insert(now);
            }
        }
        if self.clients[who].peers[UP].pending.is_none() && !self.clients[who].sections.is_empty() {
            moved = true;
            let sections = std::mem::take(&mut self.clients[who].sections);
            self.offer(who, |api| {
                for kind in sections {
                    api.add_media(kind, Direction::RecvOnly, None, None, None);
                }
            });
        }
        let c = &mut self.clients[who];
        for peer in &mut c.peers {
            let mut buffer = [0; 2048];
            while peer.old.as_ref().is_some_and(|old| old.recv_from(&mut buffer).is_ok()) {
                if is_media(&buffer) && !peer.cut_in {
                    peer.to_old.push(now);
                }
            }
            loop {
                while let Ok((n, source)) = peer.socket.recv_from(&mut buffer) {
                    moved = true;
                    peer.media += usize::from(is_media(&buffer));
                    let is_thinned = is_media(&buffer) && peer.thin > 0 && peer.media.is_multiple_of(peer.thin);
                    if !peer.cut_in && !is_thinned {
                        peer.inbox.push_back((now + peer.late, source, buffer[..n].to_vec()));
                    }
                }
                // what one packet brings is taken before the next one comes
                let arrived = peer.inbox.pop_front_if(|(at, ..)| *at <= now);
                moved |= arrived.is_some();
                if let Some((_, source, packet)) = &arrived {
                    let source = *source;
                    let contents = packet[..].try_into().expect("a packet");
                    let received = Receive { proto: Protocol::Udp, source, destination: peer.addr, contents };
                    peer.rtc.handle_input(Input::Receive(now, received)).expect("receive");
                } else {
                    peer.rtc.handle_input(Input::Timeout(now)).expect("time");
                }
                // an error is the end of a handshake that nobody answered
                while let Ok(output) = peer.rtc.poll_output() {
                    match output {
                        Output::Timeout(at) => {
                            moved |= at != peer.timeout && at <= now;
                            peer.timeout = at;
                            break;
                        }
                        Output::Transmit(_) if peer.cut_out => moved = true,
                        Output::Transmit(t) => {
                            moved = true;
                            let to = self.addrs.iter().position(|a| *a == t.destination).unwrap_or(c.engine);
                            self.engines[to].on_datagram(now, 0, peer.addr, &t.contents);
                        }
                        Output::Event(Event::RtpPacket(p)) => {
                            let mid = peer.rtc.direct_api().stream_rx(&p.header.ssrc).expect("a stream").mid();
                            let kind = peer.rtc.media(mid).expect("a section").kind();
                            c.got.push(Got {
                                at: now,
                                kind,
                                payload: p.payload.to_vec(),
                                mid,
                                seq: *p.seq_no,
                                marker: p.header.marker,
                            });
                        }
                        Output::Event(Event::KeyframeRequest(r)) => {
                            c.keyframe |= c.cam == Some(r.mid);
                            let sizes = c.cams.iter_mut().filter(|cam| cam.mid == r.mid).flat_map(|cam| &mut cam.sizes);
                            sizes.filter(|size| size.rid == r.rid).for_each(|size| size.keyframe = true);
                        }
                        Output::Event(_) => {}
                    }
                }
                if arrived.is_none() {
                    break;
                }
            }
        }
        moved
    }

    fn hear(&mut self, who: usize, message: Option<Resp>) {
        let now = self.now;
        let c = &mut self.clients[who];
        match message {
            Some(Resp::Answer(a)) => {
                if self.single_pc {
                    c.sdp.clone_from(&a.sdp);
                }
                let answer = SdpAnswer::from_sdp_string(&a.sdp).expect("answer");
                let pending = c.peers[UP].pending.take().expect("an offer to answer");
                c.peers[UP].rtc.sdp_api().check_answer(&pending, &answer).expect("an answer that fits");
                c.peers[UP].rtc.sdp_api().accept_answer(pending, answer).expect("accept the answer");
                // after a restart it has none left
                let candidate = Candidate::host(c.peers[UP].addr, "udp").expect("candidate");
                c.peers[UP].rtc.add_local_candidate(candidate);
            }
            Some(Resp::Offer(o)) => {
                c.sdp.clone_from(&o.sdp);
                let offer = SdpOffer::from_sdp_string(&o.sdp).expect("offer");
                let answer = c.peers[DOWN].rtc.sdp_api().accept_offer(offer).expect("accept the offer");
                let sdp = answer.to_sdp_string();
                let answer = pb::SessionDescription { r#type: "answer".into(), sdp, id: o.id, ..Default::default() };
                c.answers.push(answer.clone());
                if !c.keeps_answers {
                    self.signal(who, Req::Answer(answer));
                }
            }
            Some(Resp::ConnectionQuality(q)) => {
                c.quality.extend(q.updates.into_iter().map(|u| (now, u.participant_sid.clone(), u.quality())));
            }
            Some(Resp::Update(u)) => c.others.extend(u.participants.into_iter().map(|p| (p.identity.clone(), p))),
            Some(Resp::MediaSectionsRequirement(m)) => {
                c.sections.extend(std::iter::repeat_n(MediaKind::Audio, m.num_audios as usize));
                c.sections.extend(std::iter::repeat_n(MediaKind::Video, m.num_videos as usize));
            }
            Some(Resp::TrackPublished(t)) => {
                let sid = t.track.expect("a track").sid;
                c.cams.iter_mut().filter(|cam| cam.cid == t.cid).for_each(|cam| cam.sid = sid.clone());
            }
            // what nobody needs is not sent (dynacast)
            Some(Resp::SubscribedQualityUpdate(u)) => {
                for cam in c.cams.iter_mut().filter(|cam| cam.sid == u.track_sid && cam.sizes.len() > 1) {
                    for q in u.subscribed_codecs.iter().flat_map(|codec| &codec.qualities) {
                        if let Some(size) = cam.sizes.get_mut(q.quality as usize) {
                            size.keyframe |= size.is_off && q.enabled;
                            size.is_off = !q.enabled;
                        }
                    }
                }
            }
            Some(Resp::Leave(l)) => c.leaves.push((now, l)),
            _ => {}
        }
    }
}

pub const ROOM: &str = "standup";
pub const MAYA: usize = 0;
pub const DEWI: usize = 1;

pub fn s(seconds: f32) -> Duration {
    Duration::from_secs_f32(seconds)
}

/// Maya and Dewi see and hear each other.
pub fn call(mut net: Net) -> Net {
    for name in ["maya", "dewi"] {
        let who = net.join(ROOM, name);
        net.publish(who, MediaKind::Audio);
        net.pass(s(0.5));
        net.publish(who, MediaKind::Video);
    }
    net.pass(s(1.0));
    net.talk(s(6.0));
    let since = net.now - s(0.5);
    assert_eq!((hears(&net, DEWI, since), hears(&net, MAYA, since)), ([true; 2], [true; 2]), "the call works");
    net
}

pub fn nets() -> [Net; 3] {
    [call(Net::new()), call(Net::two_shards()), call(Net::single_pc())]
}

/// Whether sound and pictures arrived since.
pub fn hears(net: &Net, who: usize, since: Instant) -> [bool; 2] {
    [MediaKind::Audio, MediaKind::Video].map(|kind| net.clients[who].got.iter().any(|g| g.at > since && g.kind == kind && !g.is_blank()))
}

/// The client comes back with a new signal connection and restarts ICE.
pub fn resume(net: &mut Net) {
    net.resume(MAYA, ROOM, "maya").expect("the person is still there");
    net.restart_ice(MAYA);
}
