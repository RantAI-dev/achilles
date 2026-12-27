//! Which ICE over TCP connections are open, the limits on them, and their hand-over to the engine.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::rc::Rc;
use std::time::Instant;

use crabkit_rtc::Engine;
use crabkit_rtc::queue::LocalQueue;
use crabkit_rtc::udp::stun_server_ufrag;

use crate::config::IceTcpConfig;

/// The first two bytes of a STUN binding request (RFC 8489, section 5 and 18.2).
const BINDING_REQUEST: [u8; 2] = [0x00, 0x01];

/// What counts as one address for the limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Origin {
    V4(Ipv4Addr),
    /// The first 64 bits of an IPv6 address: one network hands out that many to one customer.
    V6Network(u64),
}

impl Origin {
    pub(crate) fn of(address: IpAddr) -> Self {
        // An IPv4 peer of a socket that listens on both families shows up as ::ffff:a.b.c.d.
        match address.to_canonical() {
            IpAddr::V4(v4) => Self::V4(v4),
            IpAddr::V6(v6) => {
                let [a, b, c, d, e, f, g, h, ..] = v6.octets();
                Self::V6Network(u64::from_be_bytes([a, b, c, d, e, f, g, h]))
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// The limit on open connections in total is reached.
    Total,
    /// The limit on open connections from this address is reached.
    Address,
    /// A connection between these two addresses is still open.
    SamePair,
}

#[derive(Default)]
struct State {
    /// (advertised local, remote) of every open connection.
    open: HashSet<(SocketAddr, SocketAddr)>,
    per_origin: HashMap<Origin, usize>,
    opened: u64,
    closed: u64,
    refused: u64,
}

pub(crate) struct Registry {
    engine: Rc<RefCell<Engine>>,
    max_total: usize,
    max_per_address: usize,
    state: RefCell<State>,
}

impl Registry {
    pub(crate) fn new(engine: Rc<RefCell<Engine>>, config: &IceTcpConfig) -> Rc<Self> {
        Rc::new(Self {
            engine,
            max_total: config.max_connections,
            max_per_address: config.max_connections_per_address,
            state: RefCell::default(),
        })
    }

    /// Counts a new connection, or refuses it. A refusal changes nothing for the open ones.
    ///
    /// `local` is the advertised address, the one in the candidate: the engine finds the
    /// connection for a packet by the pair of addresses its ICE agent knows.
    pub(crate) fn admit(
        self: &Rc<Self>,
        local: SocketAddr,
        remote: SocketAddr,
    ) -> Result<Connection, Refusal> {
        let origin = Origin::of(remote.ip());
        let mut state = self.state.borrow_mut();
        let from_origin = state.per_origin.get(&origin).copied().unwrap_or(0);
        let refusal = if state.open.len() >= self.max_total {
            Some(Refusal::Total)
        } else if from_origin >= self.max_per_address {
            Some(Refusal::Address)
        } else if state.open.contains(&(local, remote)) {
            // The engine finds the queue of a connection by its pair, so a pair has one.
            Some(Refusal::SamePair)
        } else {
            None
        };
        if let Some(refusal) = refusal {
            state.refused += 1;
            return Err(refusal);
        }
        state.open.insert((local, remote));
        state.per_origin.insert(origin, from_origin + 1);
        Ok(Connection {
            registry: self.clone(),
            local,
            remote,
            origin,
            with_engine: false,
        })
    }

    pub(crate) fn open_count(&self) -> usize {
        self.state.borrow().open.len()
    }

    /// Connections ever handed to the engine, ever taken back from it, and ever refused.
    pub(crate) fn counts(&self) -> (u64, u64, u64) {
        let state = self.state.borrow();
        (state.opened, state.closed, state.refused)
    }
}

/// One counted connection. Dropping it, in whatever way its task ends, gives its place back and
/// takes it from the engine again if the engine had it.
pub(crate) struct Connection {
    registry: Rc<Registry>,
    local: SocketAddr,
    remote: SocketAddr,
    origin: Origin,
    with_engine: bool,
}

impl Connection {
    /// Whether `frame` is a STUN binding request for a username fragment the engine knows.
    pub(crate) fn is_for_the_engine(&self, frame: &[u8]) -> bool {
        frame.starts_with(&BINDING_REQUEST)
            && stun_server_ufrag(frame)
                .is_some_and(|ufrag| self.registry.engine.borrow().knows_ufrag(ufrag))
    }

    /// Hands the connection to the engine. The queue carries the frames to write, already framed.
    pub(crate) fn hand_to_engine(&mut self) -> LocalQueue<Vec<u8>> {
        let queue = self
            .registry
            .engine
            .borrow_mut()
            .tcp_open(self.local, self.remote);
        self.with_engine = true;
        self.registry.state.borrow_mut().opened += 1;
        queue
    }

    /// One packet for the engine.
    pub(crate) fn packet(&self, packet: &[u8]) {
        let now = Instant::now();
        self.registry
            .engine
            .borrow_mut()
            .on_tcp_frame(now, self.local, self.remote, packet);
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        if self.with_engine {
            self.registry
                .engine
                .borrow_mut()
                .tcp_closed(self.local, self.remote);
        }
        let mut state = self.registry.state.borrow_mut();
        if self.with_engine {
            state.closed += 1;
        }
        state.open.remove(&(self.local, self.remote));
        match state.per_origin.get(&self.origin).copied() {
            Some(count) if count > 1 => {
                state.per_origin.insert(self.origin, count - 1);
            }
            _ => {
                state.per_origin.remove(&self.origin);
            }
        }
    }
}
