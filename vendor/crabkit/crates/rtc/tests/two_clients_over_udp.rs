//! Two str0m clients meet in a room of a shard that runs on tokio. Everything
//! between them and the engine is real: UDP sockets, ICE, DTLS and SRTP.
//! Only the signalling is handed over directly, as the service layer would.

use std::cell::RefCell;
use std::net::SocketAddr;
use std::rc::Rc;
use std::time::{Duration, Instant};

use crabkit_auth::{ClaimGrants, VideoGrant};
use crabkit_proto as pb;
use crabkit_rtc::pc::RtcSettings;
use crabkit_rtc::{Engine, EngineConfig, JoinParams, MediaSocket, Pid, Shard, SignalQueue, udp};
use pb::participant_info::State;
use pb::signal_request::Message as Req;
use pb::signal_response::Message as Resp;
use str0m::change::{SdpAnswer, SdpApi, SdpOffer, SdpPendingOffer};
use str0m::format::Codec;
use str0m::media::{Direction, Frequency, MediaKind, MediaTime, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, Input, Output, Rtc, RtcConfig};
use tokio::net::UdpSocket;

const FRAME: Duration = Duration::from_millis(20);
const AUDIO_LEN: usize = 60;
/// Long enough for several packets per picture.
const VIDEO_LEN: usize = 3000;
/// What the engine sends on a new track until the first sound comes. On a loaded machine that
/// takes longer than it waits.
const SILENCE: [u8; 3] = [0xf8, 0xff, 0xfe];

struct Frame {
    codec: Codec,
    /// the m-line it came in on
    mid: Mid,
    data: Vec<u8>,
}

impl Frame {
    /// Every frame ends with its number, so what arrives can be told apart.
    fn number(&self) -> u64 {
        u64::from_be_bytes(self.data[self.data.len() - 8..].try_into().unwrap())
    }
}

fn numbered(mut data: Vec<u8>, number: u64) -> Vec<u8> {
    let n = data.len();
    data[n - 8..].copy_from_slice(&number.to_be_bytes());
    data
}

fn audio(number: u64) -> Vec<u8> {
    numbered(vec![0xf8; AUDIO_LEN], number)
}

/// A VP8 frame header (RFC 6386, section 9.1) and filling.
fn video(number: u64, key: bool) -> Vec<u8> {
    let mut data = vec![0x55; VIDEO_LEN];
    if key {
        data[..10].copy_from_slice(&[0x10, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0x68, 0x01]); // 640x360
    } else {
        data[..3].copy_from_slice(&[0x11, 0, 0]);
    }
    numbered(data, number)
}

struct Client {
    engine: Rc<RefCell<Engine>>,
    pid: Pid,
    signal: SignalQueue,
    socket: UdpSocket,
    addr: SocketAddr,
    rtc: Rtc,
    pending: Option<SdpPendingOffer>,
    /// m-lines the engine asked for and this client has not offered yet. The engine may ask for
    /// none: then it wants an offer with the m-lines that are there.
    wanted: Option<pb::MediaSectionsRequirement>,
    /// every requirement that came: (audio, video)
    asked: Vec<(u32, u32)>,
    /// an m-line that no track takes in these tests
    unused: Option<Mid>,
    next_timeout: Instant,
    /// every update about a participant, the latest last
    others: Vec<pb::ParticipantInfo>,
    received: Vec<Frame>,
    keyframe_requested: bool,
    /// the latest offer or answer of the engine
    described: String,
    /// an offer of the engine without an answer yet, and whether to answer it
    offered: Option<pb::SessionDescription>,
    answers: bool,
    /// every media packet that came
    media: Vec<Vec<u8>>,
    /// lose the next large packet, which is one of a picture
    loses_one: bool,
    /// how often it asked for lost packets again
    nacks: u64,
    /// what it sends waits here, if anywhere
    held: Option<Vec<(Vec<u8>, SocketAddr)>>,
}

impl Client {
    async fn join(engine: &Rc<RefCell<Engine>>, identity: &str) -> Self {
        Self::join_with(engine, identity, true).await
    }

    /// Without `single_pc` the engine offers what it sends on a connection of its own. That is the
    /// one this client has: it only listens.
    async fn join_with(engine: &Rc<RefCell<Engine>>, identity: &str, single_pc: bool) -> Self {
        let params = JoinParams {
            room: "design-review".into(),
            grants: ClaimGrants {
                identity: identity.into(),
                video: Some(VideoGrant { room_join: true, room: "design-review".into(), ..Default::default() }),
                ..Default::default()
            },
            client: pb::ClientInfo { protocol: 16, ..Default::default() },
            auto_subscribe: true,
            auto_subscribe_data_track: false,
            adaptive_stream: false,
            reconnect: false,
            reconnect_reason: 0,
            disable_ice_lite: false,
            metadata: None,
            attributes: None,
            room_config: None,
            single_pc,
            add_track_requests: Vec::new(),
            publisher_offer: None,
            ice_servers: Vec::new(),
        };
        let now = Instant::now();
        let joined = engine.borrow_mut().join(params, now).expect("join");
        let socket = UdpSocket::bind("127.0.0.1:0").await.expect("bind");
        let addr = socket.local_addr().unwrap();
        let config = RtcConfig::new().set_stats_interval(Some(FRAME));
        let mut rtc = config.clear_codecs().enable_opus(true, false).enable_vp8(true).build(now);
        rtc.add_local_candidate(Candidate::host(addr, "udp").unwrap());
        Self {
            engine: engine.clone(),
            pid: joined.pid,
            signal: joined.signal,
            socket,
            addr,
            rtc,
            pending: None,
            wanted: None,
            asked: Vec::new(),
            unused: None,
            next_timeout: now,
            others: Vec::new(),
            received: Vec::new(),
            keyframe_requested: true,
            described: String::new(),
            offered: None,
            answers: true,
            media: Vec::new(),
            loses_one: false,
            nacks: 0,
            held: None,
        }
    }

    fn send(&self, message: Req) {
        self.engine.borrow_mut().on_signal(self.pid, pb::SignalRequest { message: Some(message) }, Instant::now());
    }

    /// Offer what `change` adds to the connection.
    fn offer<T>(&mut self, change: impl FnOnce(&mut SdpApi) -> T) -> T {
        let mut api = self.rtc.sdp_api();
        let out = change(&mut api);
        let (offer, pending) = api.apply().expect("something to negotiate");
        self.pending = Some(pending);
        self.send(Req::Offer(pb::SessionDescription {
            r#type: "offer".into(),
            sdp: offer.to_sdp_string(),
            ..Default::default()
        }));
        out
    }

    /// The first offer of a browser that joins to listen: the data channel, and three m-lines of
    /// each kind that wait for a track.
    fn listen(&mut self) {
        let mids = self.offer(|api| {
            api.add_channel("_reliable".into());
            add_receivers(api, 3, 3)
        });
        self.unused = mids.last().copied();
    }

    /// The m-line `mid` as the engine described it last.
    fn m_line(&self, mid: Mid) -> &str {
        self.described.split("\r\nm=").find(|m| m.contains(&format!("\r\na=mid:{mid}\r\n"))).expect("m-line")
    }

    /// The SSRCs that the engine named there.
    fn ssrcs(&self, mid: Mid) -> Vec<u32> {
        let lines = self.m_line(mid).lines().filter_map(|l| l.strip_prefix("a=ssrc:"));
        let mut ssrcs: Vec<u32> = lines.filter_map(|l| l.split(' ').next()?.parse().ok()).collect();
        ssrcs.dedup();
        ssrcs
    }

    fn latest(&self, identity: &str) -> Option<&pb::ParticipantInfo> {
        self.others.iter().rev().find(|p| p.identity == identity)
    }

    fn state_of(&self, identity: &str) -> Option<i32> {
        self.latest(identity).map(|p| p.state)
    }

    fn tracks_of(&self, identity: &str) -> Vec<&str> {
        self.latest(identity).map(|p| p.tracks.iter().map(|t| t.name.as_str()).collect()).unwrap_or_default()
    }

    /// Handle all that has arrived, by signal, socket or clock.
    fn step(&mut self) {
        for item in self.signal.take_all() {
            match item.into_message().message {
                Some(Resp::Answer(a)) => {
                    let answer = SdpAnswer::from_sdp_string(&a.sdp).expect("answer");
                    let pending = self.pending.take().expect("an offer to answer");
                    self.rtc.sdp_api().check_answer(&pending, &answer).expect("an answer that fits");
                    self.rtc.sdp_api().accept_answer(pending, answer).expect("accept answer");
                    self.described = a.sdp;
                }
                Some(Resp::Offer(o)) => {
                    self.described = o.sdp.clone();
                    self.offered = Some(o);
                }
                Some(Resp::MediaSectionsRequirement(r)) => {
                    self.asked.push((r.num_audios, r.num_videos));
                    let wanted = self.wanted.get_or_insert_default();
                    wanted.num_audios += r.num_audios;
                    wanted.num_videos += r.num_videos;
                }
                Some(Resp::Update(u)) => self.others.extend(u.participants),
                _ => {}
            }
        }
        if self.answers
            && let Some(o) = self.offered.take()
        {
            let offer = SdpOffer::from_sdp_string(&o.sdp).expect("offer");
            let sdp = self.rtc.sdp_api().accept_offer(offer).expect("accept offer").to_sdp_string();
            self.send(Req::Answer(pb::SessionDescription { r#type: "answer".into(), sdp, id: o.id, ..Default::default() }));
        }
        // livekit-client offers again on every requirement (`RTCEngine.onMediaSectionsRequirement`)
        if self.pending.is_none()
            && let Some(want) = self.wanted.take()
        {
            let unused = self.unused;
            self.offer(|api| {
                add_receivers(api, want.num_audios, want.num_videos);
                if let (0, 0, Some(mid)) = (want.num_audios, want.num_videos, unused) {
                    // str0m makes no offer without a change: this one leaves everything as it was
                    api.set_direction(mid, Direction::Inactive);
                    api.set_direction(mid, Direction::RecvOnly);
                }
            });
        }
        let mut buf = [0; 2048];
        while let Ok((n, source)) = self.socket.try_recv_from(&mut buf) {
            // RTP (RFC 7983), and no RTCP (RFC 5761)
            if (128..192).contains(&buf[0]) && !(192..224).contains(&buf[1]) {
                if n > 1000 && std::mem::take(&mut self.loses_one) {
                    continue;
                }
                self.media.push(buf[..n].to_vec());
            }
            let Ok(contents) = (&buf[..n]).try_into() else { continue };
            let packet = Receive { proto: Protocol::Udp, source, destination: self.addr, contents };
            self.rtc.handle_input(Input::Receive(Instant::now(), packet)).expect("receive");
            self.poll();
        }
        if Instant::now() >= self.next_timeout {
            self.rtc.handle_input(Input::Timeout(Instant::now())).expect("timeout");
        }
        self.poll();
    }

    fn poll(&mut self) {
        loop {
            match self.rtc.poll_output().expect("poll") {
                Output::Timeout(t) => {
                    self.next_timeout = t;
                    return;
                }
                Output::Transmit(t) if self.held.is_some() => {
                    self.held.as_mut().unwrap().push((t.contents.to_vec(), t.destination));
                }
                // a full socket buffer loses the packet, as a network would
                Output::Transmit(t) => drop(self.socket.try_send_to(&t.contents, t.destination)),
                Output::Event(Event::MediaData(d)) if d.data[..] == SILENCE => {}
                Output::Event(Event::MediaData(d)) => {
                    self.received.push(Frame { codec: d.params.spec().codec, mid: d.mid, data: d.data.to_vec() });
                }
                Output::Event(Event::KeyframeRequest(_)) => self.keyframe_requested = true,
                Output::Event(Event::MediaIngressStats(s)) => self.nacks = self.nacks.max(s.nacks),
                Output::Event(_) => {}
            }
        }
    }

    fn announce(&self, cid: &str, typ: pb::TrackType, source: pb::TrackSource) {
        self.send(Req::AddTrack(pb::AddTrackRequest {
            cid: cid.into(),
            name: cid.into(),
            r#type: typ as i32,
            source: source as i32,
            ..Default::default()
        }));
    }

    /// Announce and offer a microphone and a camera.
    fn publish(&mut self) -> Publication {
        self.announce("mic", pb::TrackType::Audio, pb::TrackSource::Microphone);
        self.announce("cam", pb::TrackType::Video, pb::TrackSource::Camera);
        let (mic, cam) = self.offer(|api| {
            let mut add = |kind, cid: &str| {
                api.add_media(kind, Direction::SendOnly, Some("maya".into()), Some(cid.into()), None)
            };
            (add(MediaKind::Audio, "mic"), add(MediaKind::Video, "cam"))
        });
        Publication { mic, pictures: Some(cam), sent: 0, next: Instant::now() }
    }

    /// Announce and offer a screen. It can send once the offer is answered.
    fn share_screen(&mut self) -> Mid {
        self.announce("screen", pb::TrackType::Video, pb::TrackSource::ScreenShare);
        self.offer(|api| {
            api.add_media(MediaKind::Video, Direction::SendOnly, Some("maya".into()), Some("screen".into()), None)
        })
    }

    /// Send the next sound and picture when their time has come.
    fn talk(&mut self, p: &mut Publication) {
        if Instant::now() < p.next {
            return;
        }
        self.write(p.mic, MediaTime::new(p.sent * 960, Frequency::FORTY_EIGHT_KHZ), &audio(p.sent));
        if let Some(pictures) = p.pictures {
            let key = std::mem::take(&mut self.keyframe_requested);
            self.write(pictures, MediaTime::new(p.sent * 1800, Frequency::NINETY_KHZ), &video(p.sent, key));
        }
        p.sent += 1;
        p.next += FRAME;
    }

    fn write(&mut self, mid: Mid, time: MediaTime, data: &[u8]) {
        let writer = self.rtc.writer(mid).expect("negotiated");
        let pt = writer.payload_params().next().expect("a codec").pt();
        writer.write(pt, Instant::now(), time, data).expect("write");
        self.poll();
    }

    fn received(&self, codec: Codec) -> Vec<&Frame> {
        self.received.iter().filter(|f| f.codec == codec).collect()
    }
}

fn ssrc(packet: &[u8]) -> u32 {
    u32::from_be_bytes(packet[8..12].try_into().unwrap())
}

fn add_receivers(api: &mut SdpApi, audios: u32, videos: u32) -> Vec<Mid> {
    let kinds = [(MediaKind::Audio, audios), (MediaKind::Video, videos)];
    let each = kinds.into_iter().flat_map(|(kind, n)| (0..n).map(move |_| kind));
    each.map(|kind| api.add_media(kind, Direction::RecvOnly, None, None, None)).collect()
}

struct Publication {
    mic: Mid,
    /// the camera or the screen, whichever is on
    pictures: Option<Mid>,
    sent: u64,
    next: Instant,
}

/// Step both clients until `done`, and fail when it takes longer than twenty seconds.
async fn until(what: &str, a: &mut Client, b: &mut Client, mut done: impl FnMut(&mut Client, &mut Client) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        a.step();
        b.step();
        if done(a, b) {
            return;
        }
        assert!(Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
}

fn shard() -> Shard {
    // bound once: the engine advertises the port that the system gave this socket
    let socket = udp::bind_media_socket("127.0.0.1:0".parse().unwrap(), false).expect("bind");
    let addr = socket.local_addr().unwrap();
    let cert = str0m::crypto::from_feature_flags().dtls_provider.generate_certificate().expect("certificate");
    let cfg = EngineConfig {
        node_id: "ND_test".into(),
        region: String::new(),
        server_version: "test".into(),
        room: Default::default(),
        limit: Default::default(),
        audio: Default::default(),
        rtc: RtcSettings {
            cert,
            candidates: vec![addr],
            tcp_candidates: Vec::new(),
            enabled_codecs: vec!["audio/opus".into(), "video/vp8".into()],
            ice_lite: true,
        },
        ice_servers: Vec::new(),
        enable_data_tracks: false,
        enable_participant_data_blob: false,
        dynacast_pause_delay: Duration::from_secs(5),
        fanout_threshold: 1000,
        participant_store: false,
        allow_pause: false,
    };
    let received = vec![socket.try_clone().unwrap()];
    let sent = vec![MediaSocket { advertised: addr, tx: udp::TxBatch::new(socket) }];
    let shard = Shard { engine: Rc::new(RefCell::new(Engine::new(Rc::new(cfg), sent).expect("engine"))) };
    shard.spawn(received).expect("spawn");
    shard
}

fn assert_in_order(what: &str, frames: &[&Frame]) {
    let numbers: Vec<u64> = frames.iter().map(|f| f.number()).collect();
    assert!(numbers.windows(2).all(|w| w[1] == w[0] + 1), "{what} in order and complete: {numbers:?}");
}

/// Maya talks until Tom has half a second of sound and pictures, all of it as it was sent.
async fn tom_hears_and_sees(maya: &mut Client, tom: &mut Client, publication: &mut Publication) {
    until("tom hears and sees maya", maya, tom, |m, t| {
        m.talk(publication);
        t.received(Codec::Opus).len() >= 25 && t.received(Codec::Vp8).len() >= 25
    })
    .await;
    let (sound, pictures) = (tom.received(Codec::Opus), tom.received(Codec::Vp8));
    assert_in_order("sound", &sound);
    assert_in_order("pictures", &pictures);
    assert!(sound.iter().all(|f| f.data == audio(f.number())), "sound unchanged");
    assert!(pictures.iter().all(|f| [true, false].iter().any(|key| f.data == video(f.number(), *key))), "pictures unchanged");
    assert_eq!(pictures[0].data, video(pictures[0].number(), true), "starts with a key frame");
    assert!(maya.received.is_empty(), "nobody hears themselves");
    assert_eq!(tom.state_of("maya"), Some(State::Active as i32));
}

async fn maya_leaves(maya: &mut Client, tom: &mut Client) {
    maya.send(Req::Leave(pb::LeaveRequest::default()));
    let gone = Some(State::Disconnected as i32);
    until("tom is told that maya left", maya, tom, |_, t| t.state_of("maya") == gone).await;
}

#[test]
fn one_publishes_leaves_and_comes_back_and_the_other_follows() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    tokio::task::LocalSet::new().block_on(&rt, async {
        let shard = shard();
        let mut tom = Client::join(&shard.engine, "tom").await;
        // tom only listens: his connection starts with the data channel alone
        tom.offer(|api| api.add_channel("_reliable".into()));

        // a browser reports a track once per m-line, so nobody who comes back may get a used one
        let mut used: Vec<Mid> = Vec::new();
        for _ in 0..2 {
            let mut maya = Client::join(&shard.engine, "maya").await;
            let mut publication = maya.publish();
            until("both connect", &mut maya, &mut tom, |m, t| m.rtc.is_connected() && t.rtc.is_connected()).await;
            publication.next = Instant::now();
            tom_hears_and_sees(&mut maya, &mut tom, &mut publication).await;
            let mut mids: Vec<Mid> = tom.received.iter().map(|f| f.mid).collect();
            mids.sort();
            mids.dedup();
            assert_eq!(mids.len(), 2, "one m-line for sound, one for pictures");
            assert!(mids.iter().all(|m| !used.contains(m)), "m-lines used before: {used:?}, now {mids:?}");
            used.extend(mids);
            maya_leaves(&mut maya, &mut tom).await;
            let left = shard.engine.borrow().list_participants("design-review").expect("room");
            assert_eq!(left.iter().map(|p| p.identity.as_str()).collect::<Vec<_>>(), ["tom"]);
            tom.received.clear();
        }
    });
}

/// The listener has m-lines enough for the first track, so the engine asks for none and waits for
/// an offer all the same.
#[test]
fn a_track_takes_a_media_section_that_was_offered_in_advance() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    tokio::task::LocalSet::new().block_on(&rt, async {
        let shard = shard();
        let mut tom = Client::join(&shard.engine, "tom").await;
        tom.listen();
        let mut maya = Client::join(&shard.engine, "maya").await;
        until("tom is answered", &mut maya, &mut tom, |_, t| t.pending.is_none()).await;
        let mut publication = maya.publish();
        until("both connect", &mut maya, &mut tom, |m, t| m.rtc.is_connected() && t.rtc.is_connected()).await;
        publication.next = Instant::now();
        tom_hears_and_sees(&mut maya, &mut tom, &mut publication).await;
        assert_eq!(tom.asked, [(0, 0)], "nothing was missing");
    });
}

#[test]
fn one_stops_the_camera_talks_on_and_shares_a_screen() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    tokio::task::LocalSet::new().block_on(&rt, async {
        let shard = shard();
        let mut tom = Client::join(&shard.engine, "tom").await;
        tom.offer(|api| api.add_channel("_reliable".into()));
        let mut maya = Client::join(&shard.engine, "maya").await;
        let mut publication = maya.publish();
        until("both connect", &mut maya, &mut tom, |m, t| m.rtc.is_connected() && t.rtc.is_connected()).await;
        publication.next = Instant::now();
        tom_hears_and_sees(&mut maya, &mut tom, &mut publication).await;
        assert_eq!(tom.tracks_of("maya"), ["mic", "cam"]);
        let camera = tom.received(Codec::Vp8)[0].mid;

        // as a browser does it: the m-line goes inactive, and no other message says so
        let stopped = publication.pictures.take().expect("the camera is on");
        maya.offer(|api| api.set_direction(stopped, Direction::Inactive));
        until("tom is told that the camera is gone", &mut maya, &mut tom, |m, t| {
            m.talk(&mut publication);
            t.tracks_of("maya") == ["mic"]
        })
        .await;
        let sound = tom.received(Codec::Opus);
        assert_in_order("sound", &sound);
        let heard = sound[sound.len() - 1].number();
        tom.received.clear();

        let screen = maya.share_screen();
        until("the screen is negotiated", &mut maya, &mut tom, |m, _| {
            m.talk(&mut publication);
            m.pending.is_none()
        })
        .await;
        publication.pictures = Some(screen);
        tom_hears_and_sees(&mut maya, &mut tom, &mut publication).await;
        assert_eq!(tom.received(Codec::Opus)[0].number(), heard + 1, "no sound lost while the pictures changed");
        assert!(tom.received(Codec::Vp8).iter().all(|f| f.mid != camera), "the screen has an m-line of its own");
        assert_eq!(tom.tracks_of("maya"), ["mic", "screen"]);
    });
}

/// The listener asks for a lost packet of a camera, and that arrives after the camera ended.
async fn a_late_request(maya: &mut Client, tom: &mut Client, publication: &mut Publication) {
    let camera = tom.received(Codec::Vp8)[0].mid;
    let ended = tom.ssrcs(camera);
    assert_eq!(ended.len(), 2, "one for the pictures, one for what is sent again");
    assert!(tom.media.iter().any(|p| ended.contains(&ssrc(p))));
    let before = tom.nacks;
    (tom.loses_one, tom.held) = (true, Some(Vec::new()));
    until("tom asks for a lost packet", maya, tom, |m, t| {
        m.talk(publication);
        t.nacks > before
    })
    .await;

    let stopped = publication.pictures.take().expect("the camera is on");
    maya.offer(|api| api.set_direction(stopped, Direction::Inactive));
    until("the camera is gone", maya, tom, |_, t| !t.tracks_of("maya").contains(&"cam")).await;
    tom.media.clear();
    tom.received.clear();
    for (packet, to) in tom.held.take().expect("held") {
        tom.socket.try_send_to(&packet, to).expect("send");
    }
    let of_the_camera = |t: &Client| t.media.iter().any(|p| ended.contains(&ssrc(p)));
    until("maya talks on", maya, tom, |m, t| {
        m.talk(publication);
        t.received(Codec::Opus).len() >= 10 || of_the_camera(t)
    })
    .await;
    assert!(!of_the_camera(tom), "nothing of the camera came again");
}

#[test]
fn an_ended_track_is_not_sent_again_over_one_connection() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    tokio::task::LocalSet::new().block_on(&rt, async {
        let shard = shard();
        let mut tom = Client::join(&shard.engine, "tom").await;
        tom.offer(|api| api.add_channel("_reliable".into()));
        let mut maya = Client::join(&shard.engine, "maya").await;
        let mut publication = maya.publish();
        until("both connect", &mut maya, &mut tom, |m, t| m.rtc.is_connected() && t.rtc.is_connected()).await;
        publication.next = Instant::now();
        tom_hears_and_sees(&mut maya, &mut tom, &mut publication).await;
        a_late_request(&mut maya, &mut tom, &mut publication).await;
    });
}

/// The offer that says that the camera is gone has to wait here, for the answer to an earlier one.
#[test]
fn an_ended_track_is_not_sent_again_over_two_connections() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    tokio::task::LocalSet::new().block_on(&rt, async {
        let shard = shard();
        let mut tom = Client::join_with(&shard.engine, "tom", false).await;
        let mut maya = Client::join(&shard.engine, "maya").await;
        let mut publication = maya.publish();
        until("both connect", &mut maya, &mut tom, |m, t| m.rtc.is_connected() && t.rtc.is_connected()).await;
        publication.next = Instant::now();
        tom_hears_and_sees(&mut maya, &mut tom, &mut publication).await;
        let camera = tom.received(Codec::Vp8)[0].mid;

        tom.answers = false;
        maya.share_screen();
        until("tom is offered the screen", &mut maya, &mut tom, |m, t| m.pending.is_none() && t.offered.is_some()).await;
        a_late_request(&mut maya, &mut tom, &mut publication).await;
        assert!(tom.m_line(camera).starts_with("video 9 "), "the offer after this one waits");
        tom.answers = true;
        until("the camera's m-line is stopped", &mut maya, &mut tom, |_, t| t.m_line(camera).starts_with("video 0 ")).await;
    });
}
