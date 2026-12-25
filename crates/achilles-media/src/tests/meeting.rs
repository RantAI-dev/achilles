//! Two clients meet through the handle: one publishes sound and pictures, leaves and comes
//! back, and the other follows. Once over UDP, once over TCP alone.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

use std::time::Instant;

use crabkit_proto as pb;
use pb::participant_info::State;
use pb::signal_request::Message as Req;
use str0m::format::Codec;
use str0m::media::Mid;

use super::client::{Client, Publication, Wire, audio, until, video};
use super::{ROOM, ended, listening_config, started, stats_until, two_addresses};
use crate::{HostConfig, HostStats, Started};

/// Maya talks until Tom has half a second of sound and pictures, all of it as it was sent.
async fn tom_hears_and_sees(maya: &mut Client, tom: &mut Client, publication: &mut Publication) {
    let first = publication.sent;
    until("tom hears and sees maya", maya, tom, |maya, tom| {
        maya.talk(publication);
        // What was under way when Maya left the last time may still come in.
        tom.received.retain(|frame| frame.number() >= first);
        tom.received(Codec::Opus).len() >= 25 && tom.received(Codec::Vp8).len() >= 25
    })
    .await;
    let (sound, pictures) = (tom.received(Codec::Opus), tom.received(Codec::Vp8));
    for (what, frames) in [("sound", &sound), ("pictures", &pictures)] {
        let numbers: Vec<u64> = frames.iter().map(|frame| frame.number()).collect();
        let in_order = numbers.windows(2).all(|pair| pair[1] == pair[0] + 1);
        assert!(in_order, "{what} in order and complete: {numbers:?}");
    }
    assert!(
        sound
            .iter()
            .all(|frame| frame.data == audio(frame.number())),
        "sound unchanged"
    );
    let unchanged =
        |data: &[u8], number| [true, false].iter().any(|key| data == video(number, *key));
    assert!(
        pictures
            .iter()
            .all(|frame| unchanged(&frame.data, frame.number())),
        "pictures unchanged"
    );
    assert_eq!(
        pictures[0].data,
        video(pictures[0].number(), true),
        "starts with a key frame"
    );
    assert!(maya.received.is_empty(), "nobody hears themselves");
    assert_eq!(tom.state_of("maya"), Some(State::Active as i32));
}

async fn maya_leaves(maya: &mut Client, tom: &mut Client) {
    maya.send(Req::Leave(pb::LeaveRequest::default())).await;
    let gone = Some(State::Disconnected as i32);
    until("tom is told that maya left", maya, tom, |_, tom| {
        tom.state_of("maya") == gone
    })
    .await;
}

/// The numbers of the engine when the meeting is over and only Tom is left.
async fn maya_publishes_leaves_and_comes_back(config: HostConfig, wire: Wire) -> HostStats {
    let Started {
        handle,
        events,
        thread,
    } = started(config);
    drop(events);
    let mut tom = Client::join(&handle, "tom", wire).await;
    // Tom only listens: his connection starts with the data channel alone.
    tom.offer(|api| api.add_channel("_reliable".into())).await;

    // A browser reports a track once per m-line, so nobody who comes back may get a used one.
    let mut used: Vec<Mid> = Vec::new();
    for visit in 0..2 {
        let mut maya = Client::join(&handle, "maya", wire).await;
        let mut publication = maya.publish().await;
        let connected =
            |maya: &mut Client, tom: &mut Client| maya.rtc.is_connected() && tom.rtc.is_connected();
        until("both connect", &mut maya, &mut tom, connected).await;
        publication.next = Instant::now();
        publication.sent = visit * 1000;
        tom_hears_and_sees(&mut maya, &mut tom, &mut publication).await;
        let mut mids: Vec<Mid> = tom.received.iter().map(|frame| frame.mid).collect();
        mids.sort();
        mids.dedup();
        assert_eq!(mids.len(), 2, "one m-line for sound, one for pictures");
        assert!(
            mids.iter().all(|mid| !used.contains(mid)),
            "m-lines used before: {used:?}, now {mids:?}"
        );
        used.extend(mids);
        maya_leaves(&mut maya, &mut tom).await;
        let left = handle
            .list_participants(ROOM.into())
            .await
            .expect("the room");
        assert_eq!(
            left.iter().map(|p| p.identity.as_str()).collect::<Vec<_>>(),
            ["tom"]
        );
        tom.received.clear();
    }
    // Maya's sockets are closed by now. The engine notices the TCP ones a moment later.
    let stats = stats_until(&handle, "only tom is connected", |stats| {
        stats.tcp_connections <= 1
    })
    .await;
    handle.shutdown().await;
    ended(thread);
    stats
}

#[tokio::test]
async fn over_udp() {
    let stats = maya_publishes_leaves_and_comes_back(listening_config(), Wire::Udp).await;
    assert!(stats.engine.udp_sent_packets > 0);
    assert_eq!(
        (stats.tcp_opened, stats.tcp_connections),
        (0, 0),
        "nobody came over TCP"
    );
}

/// The clients have no UDP socket, so they send no UDP packet. The engine has one and must not
/// use it either.
#[tokio::test]
async fn over_tcp_alone() {
    let stats = maya_publishes_leaves_and_comes_back(listening_config(), Wire::Tcp).await;
    assert_eq!(
        stats.engine.udp_sent_packets, 0,
        "the engine sent no UDP packet"
    );
    assert_eq!(stats.engine.udp_sent_bytes, 0);
    // Tom once, Maya twice.
    assert_eq!(
        (stats.tcp_opened, stats.tcp_closed, stats.tcp_connections),
        (3, 2, 1)
    );
    assert_eq!(stats.tcp_refused, 0);
}

/// The clients have no way to the outer address, like those in the network of the containers.
#[tokio::test]
async fn over_the_second_address_alone() {
    for (wire, tcp) in [(Wire::Udp, 0), (Wire::Tcp, 3)] {
        let stats = maya_publishes_leaves_and_comes_back(two_addresses(), wire).await;
        assert_eq!(stats.tcp_opened, tcp, "{wire:?}");
    }
}
