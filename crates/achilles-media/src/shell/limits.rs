//! What one client may send, and how much of the server it may hold. Every number has its reason.

use std::time::Duration;

use crate::HostLimits;

/// The limits of the signalling connections. A message over a limit closes its connection, with
/// a reason the client can log.
#[derive(Debug, Clone)]
pub struct ShellLimits {
    /// Bytes of one session description (SDP).
    ///
    /// A browser keeps the media sections of everybody who left, so its offer grows by an audio
    /// and a video section, about 10 KiB together, for each person who joins. 1 MiB is about 105
    /// pairs: a meeting of 25 in which people come back 80 times, over four hours.
    pub description: usize,
    /// Bytes of one signal message without its session descriptions.
    ///
    /// The largest one is the list of subscriptions after a reconnect, about 20 bytes per track.
    /// 64 KiB is some 3,000 tracks. It also bounds the memory a message takes once it is decoded.
    pub message: usize,
    /// Bytes of one ICE candidate with its JSON around it. A real one has about 250.
    pub candidate: usize,
    /// Bytes that describe one track to publish. With three layers and two codecs it is below
    /// 1 KiB. Everybody in the room is told about it, so it is worth a limit of its own.
    pub track: usize,
    /// Bytes of a join request after unpacking. It carries at most one offer, and at that moment
    /// the offer has only the few sections a browser opens in advance, about 40 KiB.
    pub join_request: usize,
    /// Bytes of a participant's name. The same number as in LiveKit.
    pub name: usize,
    /// Bytes of a participant's metadata. Ours are three ids, about 150 bytes.
    ///
    /// Everybody in the room gets them, and a fresh token carries them, which has to fit into the
    /// address of a request.
    pub metadata: usize,
    /// Bytes of a participant's attributes, keys and values together. As for the metadata.
    pub attributes: usize,
    /// The longest time for which a token may let somebody join, with the tolerance for clocks
    /// that differ.
    ///
    /// As long as the engine remembers its decisions ([`HostLimits::decisions_kept`]), so each
    /// token that is still good can be compared with them.
    pub token_life: Duration,
    /// Bytes of one request to the server API.
    ///
    /// The largest one changes somebody's metadata and attributes, or sends data. Written as JSON
    /// with every letter escaped, 8 KiB become 48 KiB, and 16 KiB of data are 22 KiB in base64.
    pub api_request: usize,
    /// Bytes of data in one `SendData`. The client libraries cut whatever they send themselves
    /// into pieces of 15,000 bytes, because larger messages do not arrive in every browser.
    pub send_data: usize,
    /// Messages per second a connection may send for as long as it likes.
    ///
    /// A client sends two pings every five seconds, and a burst when somebody joins or the
    /// layout changes. 50 is far above a meeting of 25 people.
    pub messages_per_second: u32,
    /// Messages it may send at once. Joining a room of 100 people makes about four for each:
    /// two subscriptions and two track settings.
    pub message_burst: u32,
    /// Bytes per second a connection may send for as long as it likes, and at once.
    ///
    /// Reading a session description is the most expensive thing a client can ask for. This is
    /// one of the largest size every two seconds, and eight of them in a row.
    pub bytes_per_second: u32,
    pub byte_burst: u32,
    /// From the accepted TCP connection to the first message of a joined client. A call of the
    /// server API has the same time to arrive.
    ///
    /// The browser gives up on the join after 15 seconds. Ten leave it time to hear a reason.
    pub accept_to_join: Duration,
    /// Open connections in total. Past it a client is told to come back later. When the spare
    /// ones are taken as well, a new connection gets the place of the oldest one that has not
    /// joined and carries no call of the server API.
    ///
    /// One person has one. The memory a connection can hold is one message being read, one being
    /// written and the messages that wait for it (4 MiB): a few GiB if all 1,024 try hard.
    pub connections: usize,
    /// Connections past `connections` that are still accepted, to be told so, to answer health
    /// checks, and for the server API. A full server must not look like a dead one, and a host
    /// must be able to remove somebody from it. Each of them lasts for one short answer.
    pub spare_connections: usize,
    /// Open connections from one address: an IPv4 address, or an IPv6 /64.
    ///
    /// A whole office sits behind one address. A quarter of the total, as for media over TCP.
    pub connections_per_address: usize,
    /// How long a write may make no progress at all before the connection is given up.
    ///
    /// Longer than a phone needs to change from Wi-Fi to mobile data. A client that is slower
    /// than its messages, but not stuck, runs into the engine's limit on waiting messages.
    pub write_stall: Duration,
    /// How long a closed connection is kept so that the client can read why, and how many bytes
    /// it may still send meanwhile. Closing at once with unread bytes would throw the reason away.
    pub linger: Duration,
    pub linger_bytes: usize,
    /// How long a shutdown waits for the connections to close.
    pub shutdown: Duration,
}

impl Default for ShellLimits {
    fn default() -> Self {
        Self {
            description: 1 << 20,
            message: 64 << 10,
            candidate: 2 << 10,
            track: 8 << 10,
            join_request: 256 << 10,
            name: 256,
            metadata: 4 << 10,
            attributes: 4 << 10,
            token_life: HostLimits::default().decisions_kept,
            api_request: 64 << 10,
            send_data: 16 << 10,
            messages_per_second: 50,
            message_burst: 500,
            bytes_per_second: 512 << 10,
            byte_burst: 8 << 20,
            accept_to_join: Duration::from_secs(10),
            connections: 1024,
            spare_connections: 32,
            connections_per_address: 256,
            write_stall: Duration::from_secs(10),
            linger: Duration::from_secs(2),
            linger_bytes: 1 << 20,
            shutdown: Duration::from_secs(5),
        }
    }
}

impl ShellLimits {
    /// Bytes of one WebSocket frame. After a reconnect the client sends its last offer and its
    /// last answer in one message.
    pub(crate) fn frame(&self) -> usize {
        self.description
            .saturating_mul(2)
            .saturating_add(self.message)
    }
}
