//! The engine thread: one `std::thread` with a current-thread tokio runtime and a `LocalSet`.
//!
//! The engine is `Rc<RefCell<..>>` and never leaves this thread. Everything that touches it runs
//! here: its own receive and timer loops, the ICE over TCP connections, one task per signalling
//! session, and the loop below that answers commands. No borrow of the engine is held over an
//! `.await`: every function that borrows it is synchronous.

mod shutdown;

use std::cell::RefCell;
use std::io;
use std::net::SocketAddr;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crabkit_proto as pb;
use crabkit_rtc::pc::RtcSettings;
use crabkit_rtc::{Engine, EngineConfig, JoinError, JoinParams, ServiceEvent, Shard};
use str0m::config::DtlsCert;
use tokio::sync::mpsc;
use tokio::task::LocalSet;
use tokio::time::MissedTickBehavior;

use crate::attributes;
use crate::command::{Command, Current, HostError, HostStats, JoinCheck};
use crate::config::{HostConfig, Listen};
use crate::decisions::{self, Decisions, Made, Standing};
use crate::events::{self, EventReceiver, EventSink};
use crate::handle::{EngineHandle, Stop};
use crate::ice_tcp;
use crate::panic_exit;
use crate::session::Sessions;

/// How often events of the engine are handed on when no command does it. The engine makes
/// events on its own too, when a packet arrives or a timer runs out, and has no way to say so.
/// 50 ms is far below what a person notices in a list of participants.
const EVENT_TICK: Duration = Duration::from_millis(50);

/// The engine pauses a video layer nobody watches after this long (LiveKit's default).
const DYNACAST_PAUSE_DELAY: Duration = Duration::from_secs(5);

/// Why the engine thread could not start.
#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error("cannot start the engine thread")]
    Thread(#[source] io::Error),
    #[error("cannot open the UDP media sockets")]
    Udp(#[source] io::Error),
    #[error("cannot listen for ICE over TCP on {addr}")]
    Tcp {
        addr: SocketAddr,
        #[source]
        source: io::Error,
    },
    #[error("cannot make the DTLS certificate")]
    Certificate,
}

/// A running engine.
pub struct Started {
    pub handle: EngineHandle,
    /// Drop it if nobody reads events: then none are kept, and commands never pause for them.
    pub events: EventReceiver,
    pub thread: EngineThread,
}

/// The engine thread, to see or wait for its end.
pub struct EngineThread(std::thread::JoinHandle<()>);

impl EngineThread {
    pub fn is_finished(&self) -> bool {
        self.0.is_finished()
    }

    /// Blocks until the thread has ended.
    pub fn join(self) {
        // A panic on that thread ends the process before anybody could join it.
        let _ = self.0.join();
    }
}

/// Starts the engine thread and returns when its sockets are open. Blocks for that long.
///
/// The first call installs a panic hook for the whole process, in front of the one that is
/// there. A panic on an engine thread then logs its place and ends the process with
/// [`PANIC_EXIT_CODE`](crate::PANIC_EXIT_CODE).
pub fn start(config: HostConfig) -> Result<Started, StartError> {
    let limits = config.limits.clone();
    let (commands_tx, commands_rx) = mpsc::channel(limits.commands.max(1));
    let (sink, events) = events::channel(limits.events, limits.event_bytes);
    let stop = Arc::new(Stop::default());
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(1);
    let thread = std::thread::Builder::new()
        .name("media-engine".into())
        .spawn({
            let stop = stop.clone();
            move || engine_thread(config, commands_rx, sink, stop, &ready_tx)
        })
        .map_err(StartError::Thread)?;
    match ready_rx.recv() {
        Ok(Ok(())) => Ok(Started {
            handle: EngineHandle::new(
                commands_tx,
                stop,
                limits.command_wait,
                limits.decisions_kept,
            ),
            events,
            thread: EngineThread(thread),
        }),
        Ok(Err(error)) => Err(error),
        Err(_) => Err(StartError::Thread(io::Error::other(
            "the engine thread ended while it started",
        ))),
    }
}

fn engine_thread(
    config: HostConfig,
    commands: mpsc::Receiver<Command>,
    events: EventSink,
    stop: Arc<Stop>,
    ready: &std::sync::mpsc::SyncSender<Result<(), StartError>>,
) {
    panic_exit::watch_this_thread();
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = ready.send(Err(StartError::Thread(error)));
            return;
        }
    };
    let local = LocalSet::new();
    local.block_on(&runtime, async {
        match Host::open(config, events) {
            Ok(host) => {
                let _ = ready.send(Ok(()));
                host.run(commands, &stop).await;
            }
            Err(error) => {
                let _ = ready.send(Err(error));
            }
        }
    });
    // The loops of the engine and the open connections never end by themselves. Dropping the set
    // ends them, and each connection takes itself from the engine as it goes.
    drop(local);
    drop(runtime);
}

pub(crate) fn certificate() -> Result<DtlsCert, StartError> {
    let provider = str0m::crypto::from_feature_flags();
    provider
        .dtls_provider
        .generate_certificate()
        .ok_or(StartError::Certificate)
}

/// The engine's settings for `config`.
pub(crate) fn engine_config(config: &HostConfig, cert: DtlsCert) -> EngineConfig {
    let offered = |listen: &[Listen]| -> Vec<SocketAddr> {
        let outer = listen.iter().map(|l| l.advertised);
        let inner = config.internal_ip.into_iter().flat_map(|ip| {
            let ports = listen.iter().map(|l| l.advertised.port());
            ports.map(move |port| SocketAddr::new(ip, port))
        });
        outer.chain(inner).collect()
    };
    EngineConfig {
        node_id: config.node_id.clone(),
        region: config.region.clone(),
        server_version: config.server_version.clone(),
        rtc: RtcSettings {
            cert,
            candidates: offered(&config.udp),
            tcp_candidates: offered(&config.ice_tcp.listen),
            enabled_codecs: config
                .room
                .enabled_codecs
                .iter()
                .map(|codec| codec.mime.clone())
                .collect(),
            ice_lite: true,
        },
        room: config.room.clone(),
        limit: config.limit.clone(),
        audio: Default::default(),
        ice_servers: config.ice_servers.clone(),
        // Off until a ticket needs them: the shell offers no way to reach either.
        enable_data_tracks: false,
        enable_participant_data_blob: false,
        dynacast_pause_delay: DYNACAST_PAUSE_DELAY,
        // One engine: there is no second one to spread subscribers to.
        fanout_threshold: usize::MAX,
        participant_store: false,
        allow_pause: false,
    }
}

/// A decision that is made now, for a call that was signed at `called_at`.
fn made(called_at: Option<i64>) -> Made {
    Made {
        now: unix_secs(),
        called_at,
    }
}

/// Seconds since 1970, the clock tokens are signed with.
fn unix_secs() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |since| {
        i64::try_from(since.as_secs()).unwrap_or(i64::MAX)
    })
}

struct Host {
    engine: Rc<RefCell<Engine>>,
    sessions: Rc<Sessions>,
    decisions: Decisions,
    events: EventSink,
    tcp: Rc<ice_tcp::Registry>,
    drain: Duration,
    /// Bytes of all attributes of one person. Zero is no limit, as in the engine.
    most_attributes: usize,
    /// The list the engine's events are swapped into, kept for its memory.
    taken: Vec<ServiceEvent>,
    #[cfg(test)]
    faults: Faults,
}

#[cfg(test)]
struct Faults {
    /// Where the first UDP media socket listens.
    udp: Option<SocketAddr>,
    /// A test left the engine borrowed: this loop must not touch it any more.
    engine_left_borrowed: bool,
    /// How often the shutdown closed rooms, one or many at a time.
    closings: usize,
}

impl Host {
    /// Opens the sockets and builds the engine. Runs inside the `LocalSet` of the engine thread.
    fn open(config: HostConfig, events: EventSink) -> Result<Self, StartError> {
        // The TCP ports first: the engine names them in every candidate list from its first join.
        let mut listeners = Vec::with_capacity(config.ice_tcp.listen.len());
        for listen in &config.ice_tcp.listen {
            let tcp = |source| StartError::Tcp {
                addr: listen.bind,
                source,
            };
            let listener = ice_tcp::bind(listen.bind)
                .and_then(tokio::net::TcpListener::from_std)
                .map_err(tcp)?;
            listeners.push((listener, listen.advertised));
        }
        let cert = certificate()?;
        let udp: Vec<(SocketAddr, SocketAddr)> =
            config.udp.iter().map(|l| (l.bind, l.advertised)).collect();
        let engine_config = engine_config(&config, cert);
        let (shard, sockets) = Shard::new(Rc::new(engine_config), &udp).map_err(StartError::Udp)?;
        shard.spawn(sockets).map_err(StartError::Udp)?;
        let engine = shard.engine;

        let tcp = ice_tcp::Registry::new(engine.clone(), &config.ice_tcp);
        for (listener, advertised) in listeners {
            tokio::task::spawn_local(ice_tcp::listen(listener, advertised, tcp.clone()));
        }
        Ok(Self {
            sessions: Sessions::new(engine.clone(), &config.limits),
            engine,
            decisions: Decisions::new(config.limits.decisions_kept, config.limits.decisions),
            events,
            tcp,
            drain: config.limits.shutdown_drain,
            most_attributes: usize::try_from(config.limit.max_attributes_size)
                .unwrap_or(usize::MAX),
            taken: Vec::new(),
            #[cfg(test)]
            faults: Faults {
                udp: config.udp.first().map(|l| l.bind),
                engine_left_borrowed: false,
                closings: 0,
            },
        })
    }

    /// Answers commands until a stop is asked for or the last handle is gone, then shuts down.
    async fn run(mut self, mut commands: mpsc::Receiver<Command>, stop: &Stop) {
        let mut tick = tokio::time::interval(EVENT_TICK);
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            self.pass_events();
            // See `events.rs` for why commands wait while the shell is behind with events.
            let paused = self.events.pauses_commands();
            tokio::select! {
                biased;
                () = stop.wait() => break,
                () = self.events.freed(), if paused => {}
                _ = tick.tick() => {
                    // Nothing reads the queue during a pause, so its end is looked for here.
                    if paused && commands.is_closed() {
                        break;
                    }
                }
                command = commands.recv(), if !paused => match command {
                    // Its caller was told `Busy` or went away. Running it now would surprise.
                    Some(command) if command.given_up() => {}
                    #[cfg(test)]
                    Some(Command::Fault { fault, reply }) => self.plant(fault, reply).await,
                    Some(command) => {
                        self.answer(command);
                        // On a busy machine the next command is already there. Without a turn in
                        // between, nobody hands on media and messages, and a person who reads
                        // is closed as too slow.
                        tokio::task::yield_now().await;
                    }
                    None => break,
                },
            }
        }
        self.shut_down().await;
    }

    /// Hands the events the engine has collected to the shell.
    fn pass_events(&mut self) {
        #[cfg(test)]
        if self.faults.engine_left_borrowed {
            return;
        }
        std::mem::swap(&mut self.engine.borrow_mut().events, &mut self.taken);
        self.events.take(self.taken.drain(..));
    }

    /// Runs one command. Synchronous, so no borrow of the engine outlives it, and an answer is
    /// given without waiting: a caller that went away does not read it, and nothing else happens.
    fn answer(&mut self, command: Command) {
        let now = Instant::now();
        match command {
            Command::Join {
                mut params,
                check,
                reply,
            } => {
                let checked = match &check {
                    Some(check) => self.check_join(&mut params, check),
                    None => Ok(()),
                };
                let session = checked.and_then(|()| {
                    let joined = self.engine.borrow_mut().join(*params, now)?;
                    Ok(self.sessions.open(joined))
                });
                // If the caller went away in this very moment, the session is dropped here with
                // its receiver, and its task tells the engine that the connection closed.
                let _ = reply.send(session);
            }
            Command::MayJoin {
                room,
                identity,
                issued_at,
                reply,
            } => {
                let done = match self.decisions.standing(&room, &identity, issued_at) {
                    Standing::Withdrawn => Err(HostError::Withdrawn),
                    Standing::AsSigned | Standing::Rights(_) => Ok(()),
                };
                let _ = reply.send(done);
            }
            Command::Current { session, reply } => {
                let _ = reply.send(self.current(session));
            }
            Command::Signal {
                session,
                request,
                reply,
            } => {
                let done = match self.sessions.participant(session) {
                    Some(pid) => {
                        self.engine.borrow_mut().on_signal(pid, *request, now);
                        Ok(())
                    }
                    None => Err(HostError::SessionEnded),
                };
                let _ = reply.send(done);
            }
            Command::SignalClosed { session, reply } => {
                self.sessions.detach(session);
                let _ = reply.send(Ok(()));
            }
            Command::ListRooms { names, reply } => {
                let rooms = self.engine.borrow().list_rooms(&names);
                let _ = reply.send(Ok(rooms));
            }
            Command::CreateRoom { request, reply } => {
                let room = self.engine.borrow_mut().create_room(&request, now);
                let _ = reply.send(Ok(room));
            }
            Command::DeleteRoom {
                room,
                called_at,
                reply,
            } => {
                // Also when the engine does not know the room: its people may be on their way
                // back with a token.
                self.decisions.room_deleted(&room, made(called_at));
                let done = self.engine.borrow_mut().delete_room(&room, now);
                let _ = reply.send(done.map_err(HostError::from));
            }
            Command::ListParticipants { room, reply } => {
                let list = self.engine.borrow().list_participants(&room);
                let _ = reply.send(list.map_err(HostError::from));
            }
            Command::GetParticipant {
                room,
                identity,
                reply,
            } => {
                let info = self.engine.borrow().get_participant(&room, &identity);
                let _ = reply.send(info.map_err(HostError::from));
            }
            Command::RemoveParticipant {
                room,
                identity,
                called_at,
                reply,
            } => {
                // Also when the person is not there: see above.
                self.decisions
                    .person_removed(&room, &identity, made(called_at));
                let done = self
                    .engine
                    .borrow_mut()
                    .remove_participant(&room, &identity, now);
                let _ = reply.send(done.map_err(HostError::from));
            }
            Command::UpdateParticipant {
                request,
                called_at,
                reply,
            } => {
                let info = self.update(&request, now);
                if let (Ok(info), Some(_)) = (&info, &request.permission) {
                    let rights = info.permission.clone().unwrap_or_default();
                    self.decisions.rights_changed(
                        &request.room,
                        &request.identity,
                        rights,
                        made(called_at),
                    );
                }
                let _ = reply.send(info);
            }
            Command::MutePublishedTrack {
                room,
                identity,
                track_sid,
                muted,
                reply,
            } => {
                let track = self
                    .engine
                    .borrow_mut()
                    .mute_published_track(&room, &identity, &track_sid, muted, now);
                let _ = reply.send(track.map_err(HostError::from));
            }
            Command::SendData { request, reply } => {
                let done = self.engine.borrow_mut().send_data(&request, now);
                let _ = reply.send(done.map_err(HostError::from));
            }
            Command::Stats { reply } => {
                let _ = reply.send(Ok(self.stats()));
            }
            #[cfg(test)]
            Command::Fault { .. } => {}
        }
    }

    /// The check and the change are one step, so that two updates cannot both fit into the same room
    /// that is left. The engine itself does not look at the attributes here.
    fn update(
        &self,
        request: &pb::UpdateParticipantRequest,
        now: Instant,
    ) -> Result<pb::ParticipantInfo, HostError> {
        let mut engine = self.engine.borrow_mut();
        if !request.attributes.is_empty() {
            let there = engine.get_participant(&request.room, &request.identity)?;
            let after = attributes::merged(there.attributes, &request.attributes);
            if self.most_attributes > 0 && attributes::size(&after) > self.most_attributes {
                return Err(HostError::Attributes);
            }
        }
        Ok(engine.update_participant(request, now)?)
    }

    /// Compares a join with what was decided since its token was signed, and a resume with the
    /// participant that is there now.
    ///
    /// A resume goes on with the rights the person has. Another token does not change them: that
    /// is what [`Command::UpdateParticipant`] is for.
    fn check_join(&mut self, params: &mut JoinParams, check: &JoinCheck) -> Result<(), HostError> {
        let identity = params.grants.identity.clone();
        match self
            .decisions
            .standing(&params.room, &identity, check.issued_at)
        {
            Standing::AsSigned => {}
            Standing::Rights(rights) => decisions::apply(&rights, &mut params.grants),
            Standing::Withdrawn => return Err(HostError::Withdrawn),
        }
        self.decisions
            .joins(&params.room, &identity, check.issued_at, unix_secs());
        let Some(sid) = check.participant_sid.as_ref().filter(|_| params.reconnect) else {
            return Ok(());
        };
        // A person who is not there gets the same answer from the engine itself.
        match self
            .engine
            .borrow()
            .get_participant(&params.room, &identity)
        {
            Ok(info) if info.sid != *sid => {
                let leave = crabkit_rtc::leave_request(
                    params.client.protocol,
                    pb::DisconnectReason::StateMismatch,
                    pb::leave_request::Action::Reconnect,
                );
                Err(JoinError::StateMismatch(leave).into())
            }
            _ => Ok(()),
        }
    }

    fn current(&self, session: crate::SessionId) -> Result<Current, HostError> {
        let pid = self.sessions.participant(session);
        let engine = self.engine.borrow();
        // A closed participant has no room any more, and only one with a room has an `info`.
        let known = pid.and_then(|pid| Some((pid, engine.participant_room(pid)?)));
        let (pid, room) = known.ok_or(HostError::SessionEnded)?;
        Ok(Current {
            room,
            info: engine.participant_info(pid),
        })
    }

    fn stats(&self) -> HostStats {
        let (tcp_opened, tcp_closed, tcp_refused) = self.tcp.counts();
        HostStats {
            engine: self.engine.borrow().stats(),
            sessions: self.sessions.open_count(),
            signal_tasks: self.sessions.task_count(),
            tcp_connections: self.tcp.open_count(),
            tcp_opened,
            tcp_closed,
            tcp_refused,
            events_lost: self.events.lost_total(),
        }
    }

    #[cfg(test)]
    async fn plant(&mut self, fault: crate::fault::Fault, reply: crate::command::Reply<()>) {
        use crate::fault::Fault;
        match fault {
            Fault::Command => crate::fault::trip(),
            Fault::SessionTask(session) => self.sessions.break_task(session),
            Fault::Stall(time) => std::thread::sleep(time),
            Fault::ReceiveLoop => {
                // Whatever the driver woke together with this task runs first, the timers of
                // the engine among them. After this line nothing else runs until the datagram is
                // in the socket, and the driver wakes for sockets before it wakes for timers.
                tokio::task::yield_now().await;
                std::mem::forget(self.engine.borrow_mut());
                self.faults.engine_left_borrowed = true;
                if let Some(udp) = self.faults.udp {
                    let from = std::net::UdpSocket::bind("127.0.0.1:0");
                    let _ = from.and_then(|socket| socket.send_to(&[0; 4], udp));
                }
            }
        }
        let _ = reply.send(Ok(()));
    }
}
