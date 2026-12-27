//! The bounds between the engine thread and the rest of the process, through the handle.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use crabkit_proto as pb;
use pb::signal_request::Message as Req;
use pb::signal_response::Message as Resp;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::{
    ROOM, binding_request, decoded, ended, framed, join_params, listener, listening_config,
    quiet_config, started, stats_until, tcp_address, two_addresses, ufrag_of,
};
use crate::config::HostLimits;
use crate::fault::Fault;
use crate::{
    EngineHandle, HostConfig, HostError, HostEvent, HostStats, Listen, Session, SignalEnd, Started,
};

fn request(message: Req) -> pb::SignalRequest {
    pb::SignalRequest {
        message: Some(message),
    }
}

fn leave() -> pb::SignalRequest {
    request(Req::Leave(pb::LeaveRequest::default()))
}

fn metadata_of(identity: &str, metadata: String) -> pb::UpdateParticipantRequest {
    pb::UpdateParticipantRequest {
        room: ROOM.into(),
        identity: identity.into(),
        metadata,
        ..Default::default()
    }
}

fn room(name: &str) -> pb::CreateRoomRequest {
    pb::CreateRoomRequest {
        name: name.into(),
        ..Default::default()
    }
}

/// Whether nothing of a participant, a connection or a session is left on the engine thread.
fn empty(stats: &HostStats) -> bool {
    let engine = &stats.engine;
    let people = [
        engine.participants,
        engine.publishers,
        engine.subscriber_sessions,
    ];
    let media = [
        engine.peer_connections,
        engine.tracks,
        engine.downtracks,
        stats.tcp_connections,
    ];
    let signalling = [stats.sessions, stats.signal_tasks];
    people
        .iter()
        .chain(&media)
        .chain(&signalling)
        .all(|count| *count == 0)
}

/// The next message of `session` that `wanted` picks, or a failure after five seconds.
async fn next<T>(session: &mut Session, what: &str, wanted: impl Fn(Resp) -> Option<T>) -> T {
    let search = async {
        loop {
            let message = session.signals.recv().await.expect("the session goes on");
            if let Some(found) = decoded(&message).and_then(&wanted) {
                return found;
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(5), search)
        .await
        .unwrap_or_else(|_| panic!("timed out: {what}"))
}

/// Riya joins and never reads a message. Every change of Omar's metadata is told to both, so
/// messages pile up for her until the limit closes her. Omar reads his and goes on.
async fn a_reader_that_stops_is_closed(limits: HostLimits, metadata_len: usize) {
    let mut config = quiet_config();
    config.limits = limits.clone();
    let Started {
        handle,
        events,
        thread,
    } = started(config);
    drop(events);
    let mut riya = handle.join(join_params(ROOM, "riya")).await.unwrap();
    let mut omar = handle.join(join_params(ROOM, "omar")).await.unwrap();

    let mut round = 0;
    loop {
        round += 1;
        assert!(round < 5000, "riya is still there after {round} messages");
        handle
            .update_participant(metadata_of("omar", format!("{round:0>metadata_len$}")))
            .await
            .unwrap();
        while omar.signals.try_recv().is_some() {}
        let people = handle.list_participants(ROOM.into()).await.unwrap();
        if people.iter().all(|person| person.identity != "riya") {
            break;
        }
    }

    // What waited for her is what the limits allow, and then comes the reason.
    let (mut messages, mut bytes) = (0, 0);
    while let Some(message) = riya.signals.recv().await {
        messages += 1;
        bytes += message.len();
    }
    assert_eq!(riya.signals.end(), SignalEnd::TooSlow);
    assert!(
        messages <= limits.signal_messages,
        "{messages} messages waited"
    );
    assert!(bytes <= limits.signal_bytes, "{bytes} bytes waited");
    let ping = || request(Req::Ping(1));
    assert!(matches!(
        handle.signal(riya.id, ping()).await,
        Err(HostError::SessionEnded)
    ));

    // Omar goes on: the engine takes his messages and he gets its answers.
    handle.signal(omar.id, ping()).await.unwrap();
    let pong = |message: Resp| matches!(message, Resp::Pong(_)).then_some(());
    next(&mut omar, "omar gets an answer", pong).await;
    let alone = |stats: &HostStats| {
        (
            stats.engine.participants,
            stats.sessions,
            stats.signal_tasks,
        ) == (1, 1, 1)
    };
    stats_until(&handle, "only omar is left", alone).await;

    handle.shutdown().await;
    ended(thread);
}

#[tokio::test]
async fn a_client_that_reads_no_messages_is_closed_at_the_limit_of_messages() {
    let limits = HostLimits {
        signal_messages: 16,
        ..Default::default()
    };
    a_reader_that_stops_is_closed(limits, 16).await;
}

/// Far fewer messages than may wait, but more bytes: 64 KiB is the most that is kept for her.
#[tokio::test]
async fn a_client_that_reads_no_messages_is_closed_at_the_limit_of_bytes() {
    let limits = HostLimits {
        signal_bytes: 64 << 10,
        ..Default::default()
    };
    a_reader_that_stops_is_closed(limits, 8 << 10).await;
}

/// The engine's answer to an offer of a data channel, as a session description.
async fn answer_to_an_offer(handle: &EngineHandle, session: &mut Session) -> String {
    let (_rtc, _pending, offer) = listener(Instant::now());
    handle.signal(session.id, request(offer)).await.unwrap();
    next(session, "an answer to the offer", |message| match message {
        Resp::Answer(answer) => Some(answer.sdp),
        _ => None,
    })
    .await
}

/// The candidates in an answer of an engine with `config`: transport, address and priority.
async fn offered(config: HostConfig) -> Vec<(String, SocketAddr, u64)> {
    let Started {
        handle,
        events,
        thread,
    } = started(config);
    drop(events);
    let mut nadia = handle.join(join_params(ROOM, "nadia")).await.unwrap();
    let answer = answer_to_an_offer(&handle, &mut nadia).await;
    handle.shutdown().await;
    ended(thread);

    // a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ host ...
    let lines = answer
        .lines()
        .filter(|line| line.starts_with("a=candidate:"));
    lines
        .map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            let transport = fields[2].to_ascii_lowercase();
            let passive = fields.windows(2).any(|pair| pair == ["tcptype", "passive"]);
            assert_eq!(passive, transport == "tcp", "{line}");
            let address = SocketAddr::new(fields[4].parse().unwrap(), fields[5].parse().unwrap());
            (transport, address, fields[3].parse().unwrap())
        })
        .collect()
}

/// A client that can use UDP does: the engine names its TCP address as a passive candidate
/// (RFC 6544) with a lower priority than every UDP one. A second address comes after the first.
#[tokio::test]
async fn tcp_is_offered_after_udp_and_a_second_address_after_the_first() {
    let one = listening_config();
    let two = two_addresses();
    let of = |config: &HostConfig, ip: [u8; 4]| {
        let at = |listen: &[Listen]| SocketAddr::from((ip, listen[0].advertised.port()));
        (at(&config.udp), at(&config.ice_tcp.listen))
    };
    let (outer, inner) = (of(&two, [192, 0, 2, 10]), of(&two, [127, 0, 0, 1]));
    let only = of(&one, [127, 0, 0, 1]);
    for (config, udp, tcp) in [
        (one, vec![only.0], vec![only.1]),
        (two, vec![outer.0, inner.0], vec![outer.1, inner.1]),
    ] {
        let mut candidates = offered(config).await;
        candidates.sort_by_key(|(.., priority)| std::cmp::Reverse(*priority));
        let expected = udp.into_iter().map(|at| ("udp", at));
        let expected: Vec<_> = expected
            .chain(tcp.into_iter().map(|at| ("tcp", at)))
            .collect();
        let found: Vec<_> = candidates
            .iter()
            .map(|(transport, at, _)| (transport.as_str(), *at))
            .collect();
        assert_eq!(found, expected, "{candidates:?}");
        let falls = candidates.windows(2).all(|pair| pair[0].2 > pair[1].2);
        assert!(falls, "{candidates:?}");
    }
}

/// Nobody sends a command here. A room that stays empty closes by the engine's own clock, and
/// the shell still hears of it.
#[tokio::test]
async fn events_the_engine_makes_by_itself_reach_the_shell() {
    let Started {
        handle,
        mut events,
        thread,
    } = started(quiet_config());
    let short_lived = pb::CreateRoomRequest {
        name: "retro".into(),
        empty_timeout: 1,
        ..Default::default()
    };
    handle.create_room(short_lived).await.unwrap();

    let closed = async {
        loop {
            let event = events.recv().await.expect("the engine runs");
            if event
                == (HostEvent::RoomClosed {
                    room: "retro".into(),
                })
            {
                return;
            }
        }
    };
    let waited = tokio::time::timeout(Duration::from_secs(15), closed).await;
    assert!(waited.is_ok(), "the room closed and nobody was told");

    handle.shutdown().await;
    ended(thread);
}

#[tokio::test]
async fn two_hundred_joins_and_leaves_leave_nothing_behind() {
    let config = listening_config();
    let tcp = tcp_address(&config);
    let Started {
        handle,
        events,
        thread,
    } = started(config);
    drop(events);

    let mut connections = Vec::new();
    for number in 0..200 {
        let identity = format!("guest-{number}");
        let mut session = handle.join(join_params(ROOM, &identity)).await.unwrap();
        // Every tenth one also brings a connection for media over TCP, and leaves it open.
        if number % 10 == 0 {
            let ufrag = ufrag_of(&answer_to_an_offer(&handle, &mut session).await);
            let mut stream = TcpStream::connect(tcp).await.unwrap();
            stream
                .write_all(&framed(&binding_request(&ufrag)))
                .await
                .unwrap();
            connections.push(stream);
            // The engine has to read it while it still knows the fragment.
            let all = connections.len() as u64;
            stats_until(&handle, "the engine took the connection", |stats| {
                stats.tcp_opened == all
            })
            .await;
        }
        // Four ways to go: say so, lose the socket, be removed, or just vanish.
        match number % 4 {
            0 => handle.signal(session.id, leave()).await.unwrap(),
            1 => handle.signal_closed(session.id).await.unwrap(),
            2 => handle
                .remove_participant(ROOM.into(), identity)
                .await
                .unwrap(),
            _ => {}
        }
        drop(session);
    }

    assert_eq!(connections.len(), 20);
    drop(connections);
    let stats = stats_until(&handle, "nothing is left", empty).await;
    assert_eq!(
        (stats.tcp_opened, stats.tcp_closed, stats.tcp_refused),
        (20, 20, 0)
    );
    assert_eq!(stats.events_lost, 0);

    handle.delete_room(ROOM.into()).await.unwrap();
    let stats = handle.stats().await.unwrap();
    assert!(empty(&stats) && stats.engine.rooms == 0, "{stats:?}");
    handle.shutdown().await;
    ended(thread);
}

/// The caller is gone before the engine answers, as when a request is cancelled.
#[tokio::test]
async fn a_caller_that_goes_away_holds_up_nothing_and_leaves_no_participant() {
    let Started {
        handle,
        events,
        thread,
    } = started(quiet_config());
    drop(events);
    for number in 0..100 {
        let join = handle.join(join_params(ROOM, &format!("guest-{number}")));
        // Polled once, so the command is under way, and then dropped. If the engine was
        // faster than that, the session is dropped here instead, which says the same.
        drop(tokio::time::timeout(Duration::ZERO, join).await);
    }
    stats_until(&handle, "nobody is left", empty).await;
    handle.shutdown().await;
    ended(thread);
}

#[tokio::test]
async fn commands_wait_while_events_pile_up_and_go_on_when_they_are_read() {
    let mut config = quiet_config();
    config.limits.events = 8;
    // Longer than a loaded machine needs for a command.
    config.limits.command_wait = Duration::from_secs(1);
    let Started {
        handle,
        mut events,
        thread,
    } = started(config);

    // Each new room is one event. At four, half of what may wait, the engine takes no more.
    let mut rooms = 0;
    let asked = Instant::now();
    let refused = loop {
        match handle.create_room(room(&format!("standup-{rooms}"))).await {
            Ok(_) => rooms += 1,
            Err(refused) => break refused,
        }
        assert!(rooms <= 8, "the engine never paused");
    };
    assert!(matches!(refused, HostError::Busy), "{refused:?}");
    assert_eq!(rooms, 4);
    assert!(
        asked.elapsed() >= Duration::from_secs(1),
        "the caller waited its time first"
    );

    // One event read, and commands go on. The refused one is not run after all.
    let Some(HostEvent::Webhook(first)) = events.recv().await else {
        panic!("an event")
    };
    assert_eq!(first.event, "room_started");
    let names = handle.list_rooms(Vec::new()).await.unwrap();
    assert_eq!(names.len(), 4, "{names:?}");
    assert_eq!(handle.stats().await.unwrap().events_lost, 0);

    drop(events);
    handle.shutdown().await;
    ended(thread);
}

/// The engine thread does nothing for a while. Callers get `Busy` after their time, and what
/// they asked for does not happen later.
#[tokio::test]
async fn a_command_the_engine_does_not_reach_in_time_is_not_run_later() {
    let mut config = quiet_config();
    config.limits.command_wait = Duration::from_millis(150);
    let Started {
        handle,
        events,
        thread,
    } = started(config);
    drop(events);

    let stall = tokio::spawn({
        let handle = handle.clone();
        async move { handle.fault(Fault::Stall(Duration::from_millis(600))).await }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    let late = handle.create_room(room("too-late")).await;
    assert!(matches!(late, Err(HostError::Busy)), "{late:?}");
    assert!(matches!(stall.await.unwrap(), Err(HostError::Busy)));

    let deadline = Instant::now() + Duration::from_secs(10);
    let rooms = loop {
        match handle.list_rooms(Vec::new()).await {
            Ok(rooms) => break rooms,
            Err(HostError::Busy) => {
                assert!(Instant::now() < deadline, "the engine never came back")
            }
            Err(other) => panic!("{other:?}"),
        }
    };
    assert!(rooms.is_empty(), "{rooms:?}");
    handle.shutdown().await;
    ended(thread);
}

/// The last message of a session, and why it ended.
async fn last_message(session: &mut Session) -> (Option<Resp>, SignalEnd) {
    let mut last = None;
    let read = async {
        while let Some(message) = session.signals.recv().await {
            last = decoded(&message);
        }
    };
    tokio::time::timeout(Duration::from_secs(10), read)
        .await
        .expect("the session ends");
    (last, session.signals.end())
}

fn told_of_the_shutdown(last: &(Option<Resp>, SignalEnd)) -> bool {
    let shutdown = pb::DisconnectReason::ServerShutdown as i32;
    matches!(last, (Some(Resp::Leave(leave)), SignalEnd::Closed) if leave.reason == shutdown)
}

#[tokio::test]
async fn a_shutdown_closes_the_rooms_with_its_reason_and_ends_the_thread() {
    let Started {
        handle,
        mut events,
        thread,
    } = started(quiet_config());
    let mut nadia = handle.join(join_params(ROOM, "nadia")).await.unwrap();
    let asked = Instant::now();
    handle.shutdown().await;
    assert!(
        asked.elapsed() < Duration::from_secs(2),
        "nothing to wait for"
    );
    assert!(told_of_the_shutdown(&last_message(&mut nadia).await));

    // What the engine reported is still there to read when its thread is gone.
    ended(thread);
    let mut reported = Vec::new();
    while let Some(event) = events.recv().await {
        reported.push(event);
    }
    let finished = |event: &HostEvent| matches!(event, HostEvent::Webhook(hook) if hook.event == "room_finished");
    assert!(reported.iter().any(finished), "{reported:?}");
    assert!(
        reported.contains(&HostEvent::RoomClosed { room: ROOM.into() }),
        "{reported:?}"
    );
    assert!(matches!(handle.stats().await, Err(HostError::Stopped)));
}

#[tokio::test]
async fn dropping_the_last_handle_shuts_down_too() {
    let Started {
        handle,
        events,
        thread,
    } = started(quiet_config());
    drop(events);
    let mut nadia = handle.join(join_params(ROOM, "nadia")).await.unwrap();
    let other = handle.clone();
    drop(handle);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!thread.is_finished(), "one handle is left");

    drop(other);
    assert!(told_of_the_shutdown(&last_message(&mut nadia).await));
    ended(thread);
}

/// An engine whose shell has stopped reading events, so that commands are paused.
async fn paused_engine() -> Started {
    let mut config = quiet_config();
    config.limits.events = 2;
    config.limits.shutdown_drain = Duration::from_millis(400);
    let engine = started(config);
    engine.handle.create_room(room("retro")).await.unwrap();
    engine
}

/// Nobody reads the events, so the shutdown cannot hand them over. It waits its time and ends.
#[tokio::test]
async fn a_shutdown_waits_for_the_shell_no_longer_than_its_time() {
    let Started {
        handle,
        events,
        thread,
    } = paused_engine().await;

    let asked = Instant::now();
    let shutdown = tokio::time::timeout(Duration::from_secs(10), handle.shutdown());
    shutdown
        .await
        .expect("a pause of commands does not hold up the shutdown");
    let took = asked.elapsed();
    assert!(
        took >= Duration::from_millis(400),
        "it waited for the shell: {took:?}"
    );
    assert!(took < Duration::from_secs(3), "and not for long: {took:?}");
    ended(thread);
    drop(events);
}

/// The engine takes no commands during the pause, and still notices that nobody can send one.
#[tokio::test]
async fn dropping_the_last_handle_ends_a_paused_engine_too() {
    let Started {
        handle,
        events,
        thread,
    } = paused_engine().await;
    drop(handle);
    ended(thread);
    drop(events);
}

#[tokio::test]
async fn the_listener_keeps_its_limits_on_real_sockets() {
    let mut config = listening_config();
    config.ice_tcp.max_connections_per_address = 2;
    let tcp = tcp_address(&config);
    let Started {
        handle,
        events,
        thread,
    } = started(config);
    drop(events);
    let closed = async |stream: &mut TcpStream| {
        let mut bytes = [0; 8];
        let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut bytes));
        // A refused connection ends, or is reset if it had sent something.
        read.await.expect("the engine closes it").unwrap_or(0) == 0
    };

    let mut first = TcpStream::connect(tcp).await.unwrap();
    let _second = TcpStream::connect(tcp).await.unwrap();
    stats_until(&handle, "two are open", |stats| stats.tcp_connections == 2).await;
    let mut third = TcpStream::connect(tcp).await.unwrap();
    assert!(closed(&mut third).await, "past the limit of its address");
    let stats = handle.stats().await.unwrap();
    assert_eq!(
        (stats.tcp_connections, stats.tcp_refused),
        (2, 1),
        "the open ones stay"
    );

    // A first frame that is no binding request closes the first. The second is not touched.
    first.write_all(&framed(&[0x80; 60])).await.unwrap();
    assert!(closed(&mut first).await);
    let stats = stats_until(&handle, "the first is gone", |stats| {
        stats.tcp_connections <= 1
    })
    .await;
    assert_eq!(
        (stats.tcp_opened, stats.tcp_closed),
        (0, 0),
        "the engine never heard of them"
    );

    handle.shutdown().await;
    ended(thread);
}
