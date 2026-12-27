//! What the host is started with. Every limit has a default and the reason for its number.

use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use crabkit_config::{LimitConfig, RoomConfig};
use crabkit_proto as pb;

/// A socket to open, and the address clients are told for it. They differ behind 1:1 NAT.
///
/// The engine names `advertised` in its candidates before anything is bound, so a `bind` port
/// of 0 would advertise whatever `advertised` says, not the port the system picked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Listen {
    pub bind: SocketAddr,
    pub advertised: SocketAddr,
}

impl Listen {
    /// The same address for both, for a host that clients reach directly.
    pub fn direct(addr: SocketAddr) -> Self {
        Self {
            bind: addr,
            advertised: addr,
        }
    }
}

/// Everything the engine thread needs to start.
#[derive(Debug, Clone, Default)]
pub struct HostConfig {
    pub node_id: String,
    pub region: String,
    pub server_version: String,
    /// Room defaults. Its `enabled_codecs` are also the codecs every connection offers.
    pub room: RoomConfig,
    pub limit: LimitConfig,
    pub ice_servers: Vec<pb::IceServer>,
    /// One UDP media socket per entry.
    pub udp: Vec<Listen>,
    pub ice_tcp: IceTcpConfig,
    /// A second address at which the same media ports are reached, for clients of the same network.
    /// It is offered after the `advertised` ones and opens no socket. The engine takes a packet for
    /// one that came to `advertised`, and sends the answer from the socket it came to.
    pub internal_ip: Option<IpAddr>,
    pub limits: HostLimits,
}

/// ICE over TCP (RFC 6544, passive side). No listener means it is off.
#[derive(Debug, Clone)]
pub struct IceTcpConfig {
    pub listen: Vec<Listen>,
    /// Open connections in total. At this number new ones are refused and open ones stay.
    ///
    /// 1,024 is about 500 people on TCP at once, with one connection to send and one to receive
    /// each. A connection that never reads costs at most [`IceTcpConfig::WORST_CASE_BYTES`], so
    /// the default bounds the listener at about 2.2 GiB if every peer stalls at the same time.
    pub max_connections: usize,
    /// Open connections from one address: an IPv4 address, or an IPv6 /64.
    ///
    /// Several people behind one office address are normal, and an office whose firewall drops
    /// UDP sends all of them here. 256 is about 125 people behind one address. It is a quarter
    /// of the total, so one address cannot take the listener alone.
    pub max_connections_per_address: usize,
}

impl IceTcpConfig {
    /// The most one open connection holds: the queue of the engine (1 MiB), the batch being
    /// written (as much again) and one frame being read (64 KiB).
    pub const WORST_CASE_BYTES: usize = 2 * (1 << 20) + (1 << 16) + 2;
}

impl Default for IceTcpConfig {
    fn default() -> Self {
        Self {
            listen: Vec::new(),
            max_connections: 1024,
            max_connections_per_address: 256,
        }
    }
}

/// The bounds between the engine thread and the rest of the process.
#[derive(Debug, Clone)]
pub struct HostLimits {
    /// Commands that may wait for the engine.
    ///
    /// A signalling socket has one command under way at a time, so 1,024 is that many sockets
    /// talking in the same instant, next to the API calls.
    pub commands: usize,
    /// How long a caller waits for its answer, a place among the waiting commands included,
    /// before it gets `Busy`. A command whose caller got `Busy` is not run, except the news that
    /// a signalling connection closed.
    ///
    /// The engine answers a command in well under a millisecond, so two seconds only pass when
    /// it pauses commands (see `events`) or far too many wait. It is shorter than the ten
    /// seconds our API clients give a request, so they see `Busy` and not their own timeout.
    pub command_wait: Duration,
    /// Signal messages that may wait for one participant's socket.
    ///
    /// The engine sends a handful per change in the room. 512 waiting ones mean a socket that
    /// has not been written to for many seconds.
    pub signal_messages: usize,
    /// Bytes of signal messages that may wait for one participant's socket.
    ///
    /// The largest single message is the answer to a join, which lists everybody in the room at
    /// about 1 KiB each. 4 MiB carries a room of some thousand people; a message that does not
    /// fit closes the participant, like any other overflow.
    pub signal_bytes: usize,
    /// Events that may wait for the shell. Commands pause at half of it.
    ///
    /// Deleting a room makes one event per person in it, and a command has to fit into the half
    /// that is free when it starts: 4,096 covers a room of 2,000.
    pub events: usize,
    /// Bytes of events that may wait for the shell. Commands pause at half of it.
    ///
    /// An event carries the room and the participant with their metadata. 16 MiB is 4 KiB for
    /// each of 4,096 events.
    pub event_bytes: usize,
    /// How long the engine thread remembers that a person was removed, that a room was deleted
    /// or that rights were changed, for tokens that are older than that.
    ///
    /// Six hours is the life LiveKit's libraries give a token when nobody says otherwise, and
    /// the minute is for clocks that differ. Ours live minutes. The shell takes no token that is
    /// good for longer than this.
    pub decisions_kept: Duration,
    /// How many of these decisions are remembered. The oldest one is forgotten first.
    ///
    /// 16,384 is a meeting of 25 people that ends with everybody removed, twice a minute for
    /// more than five hours. One takes a few hundred bytes, so all of them stay below 8 MiB.
    pub decisions: usize,
    /// How long a shutdown waits for the shell to take events and for the last signal messages
    /// to be handed over, before the thread ends anyway. It is one limit for all waiting, however
    /// many rooms there are.
    ///
    /// When it is over, the rooms that are left close in one go. Their events are handed on as
    /// far as they fit and counted in a last [`HostEvent::Lost`](crate::HostEvent::Lost)
    /// otherwise, and their people may get no last message. The limit does not cover the work of
    /// closing rooms and connections itself, which waits for nobody.
    ///
    /// Five seconds is half of what an orchestrator gives a process to stop.
    pub shutdown_drain: Duration,
}

impl Default for HostLimits {
    fn default() -> Self {
        Self {
            commands: 1024,
            command_wait: Duration::from_secs(2),
            signal_messages: 512,
            signal_bytes: 4 << 20,
            events: 4096,
            event_bytes: 16 << 20,
            decisions_kept: Duration::from_secs(6 * 60 * 60 + 60),
            decisions: 16_384,
            shutdown_drain: Duration::from_secs(5),
        }
    }
}
