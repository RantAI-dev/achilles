//! How many connections are open, in total and from one address.
//!
//! A client that comes directly is counted by its address when it is accepted. Behind a proxy we
//! trust, every connection comes from the proxy, and the address is known only once the request
//! has been read: [`Place::claim`] counts it then.
//!
//! **Who gets a place.** The limit is for people who have joined. A person asks for a place when the
//! token has passed ([`Place::join`]), and connections that have not joined do not count against it.
//! There may be a few more connections than people, for short answers and calls of the server API.
//!
//! **When every connection is taken,** a new one gets the place of the oldest one that nothing
//! depends on. A place is safe from that once its connection has joined, or carries a call of the
//! server API that its token allows ([`Place::keep`]). So a host gets through to a full server, and
//! nobody loses a meeting for it. A connection that lost its place ends at once
//! ([`Place::displaced`]). When a connection has ended and only waits for the client to read why,
//! nothing depends on it any more ([`Place::over`]).

use std::collections::{BTreeSet, HashMap};
use std::net::{IpAddr, Ipv6Addr};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use achilles_core::ip_cidr::IpCidr;
use tokio::sync::watch;

use super::limits::ShellLimits;

/// One IPv4 address or one IPv6 /64, which is what one customer gets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct Block(IpAddr);

impl From<IpAddr> for Block {
    fn from(ip: IpAddr) -> Self {
        match ip.to_canonical() {
            IpAddr::V6(v6) => {
                let network = u128::from(v6) & (u128::MAX << 64);
                Self(IpAddr::V6(Ipv6Addr::from(network)))
            }
            v4 => Self(v4),
        }
    }
}

/// One place that is taken.
struct Held {
    /// The address it counts for, once that is known.
    block: Option<Block>,
    /// Somebody has joined, or is joining, with it.
    joined: bool,
    /// Nothing is ever sent. The connection sees that this is dropped, and ends.
    _open: watch::Sender<()>,
}

#[derive(Default)]
struct Counts {
    /// By a number of its own, which is higher for a later connection.
    places: HashMap<u64, Held>,
    /// The places whose connections may still be displaced.
    loose: BTreeSet<u64>,
    /// The places of people who have joined.
    joined: usize,
    by_block: HashMap<Block, usize>,
    last: u64,
}

impl Counts {
    /// Takes a connection out of every count. Does nothing for one that is out already.
    fn remove(&mut self, number: u64) {
        self.loose.remove(&number);
        self.leave(number);
        let held = self.places.remove(&number);
        let Some(block) = held.and_then(|held| held.block) else {
            return;
        };
        match self.by_block.get_mut(&block) {
            Some(open) if *open > 1 => *open -= 1,
            _ => {
                self.by_block.remove(&block);
            }
        }
    }

    /// From now on the place is not that of a person who has joined, if it was.
    fn leave(&mut self, number: u64) {
        if let Some(held) = self.places.get_mut(&number)
            && std::mem::take(&mut held.joined)
        {
            self.joined -= 1;
        }
    }
}

pub(crate) struct Doors {
    counts: Mutex<Counts>,
    trusted: Vec<IpCidr>,
    connections: usize,
    spare: usize,
    per_address: usize,
}

/// Why there is no place.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Full {
    Server,
    Address,
}

impl Doors {
    pub(crate) fn new(limits: &ShellLimits, trusted: Vec<IpCidr>) -> Arc<Self> {
        Arc::new(Self {
            counts: Mutex::default(),
            trusted,
            connections: limits.connections,
            spare: limits.spare_connections,
            per_address: limits.connections_per_address,
        })
    }

    /// Nothing in here can panic half way, so a panic elsewhere spoils nothing.
    fn counts(&self) -> MutexGuard<'_, Counts> {
        self.counts.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn open(&self) -> usize {
        self.counts().places.len()
    }

    /// The connections that never make way.
    #[cfg(test)]
    pub(crate) fn kept(&self) -> usize {
        let counts = self.counts();
        counts.places.len() - counts.loose.len()
    }

    fn trusts(&self, ip: IpAddr) -> bool {
        self.trusted.iter().any(|network| network.contains(ip))
    }

    /// A place for a connection that was just accepted from `peer`. An address at its limit
    /// displaces nobody.
    pub(crate) fn enter(self: &Arc<Self>, peer: IpAddr) -> Result<Place, Full> {
        let block = (!self.trusts(peer)).then(|| Block::from(peer));
        let mut counts = self.counts();
        if let Some(block) = block {
            self.has_room(&counts, block)?;
        }
        if counts.places.len() >= self.connections.saturating_add(self.spare) {
            let oldest = counts.loose.pop_first().ok_or(Full::Server)?;
            counts.remove(oldest);
        }
        if let Some(block) = block {
            *counts.by_block.entry(block).or_default() += 1;
        }
        counts.last += 1;
        let number = counts.last;
        let (open, gone) = watch::channel(());
        let held = Held {
            block,
            joined: false,
            _open: open,
        };
        counts.places.insert(number, held);
        counts.loose.insert(number);
        drop(counts);
        Ok(Place {
            doors: self.clone(),
            peer,
            number,
            gone,
        })
    }

    fn takes_one_more(&self, counts: &Counts) -> Result<(), Full> {
        if counts.joined >= self.connections {
            return Err(Full::Server);
        }
        Ok(())
    }

    fn has_room(&self, counts: &Counts, block: Block) -> Result<(), Full> {
        let open = counts.by_block.get(&block).copied().unwrap_or(0);
        if open >= self.per_address {
            return Err(Full::Address);
        }
        Ok(())
    }

    /// The address of the client, from the peer and every `X-Forwarded-For` entry in order. The
    /// header counts only from a proxy we trust, read from the right: each proxy appends the
    /// address it saw, and what stands left of the first unknown one can be made up.
    fn client(&self, peer: IpAddr, forwarded: &str) -> IpAddr {
        let mut client = peer;
        for entry in forwarded.split(',').rev() {
            if !self.trusts(client) {
                break;
            }
            match entry.trim().parse::<IpAddr>() {
                Ok(ip) => client = ip,
                // A broken chain says nothing: the last address we know is the honest answer.
                Err(_) => break,
            }
        }
        client
    }
}

/// The place of one connection. Dropping it gives the place back, if nobody else has it by then.
pub(crate) struct Place {
    doors: Arc<Doors>,
    peer: IpAddr,
    number: u64,
    /// Closed when somebody else gets the place.
    gone: watch::Receiver<()>,
}

impl Place {
    /// Counts the client behind a trusted proxy by its address. It says nothing about a place for
    /// somebody who joins: that is for [`Place::join`], once the token has passed.
    pub(crate) fn claim(&self, forwarded: &str) -> Result<(), Full> {
        let mut counts = self.doors.counts();
        let held = counts.places.get(&self.number).ok_or(Full::Server)?;
        if held.block.is_none() {
            let client = Block::from(self.doors.client(self.peer, forwarded));
            self.doors.has_room(&counts, client)?;
            *counts.by_block.entry(client).or_default() += 1;
            if let Some(held) = counts.places.get_mut(&self.number) {
                held.block = Some(client);
            }
        }
        Ok(())
    }

    /// Whether one more person could join now. It changes nothing.
    pub(crate) fn may_join(&self) -> Result<(), Full> {
        self.doors.takes_one_more(&self.doors.counts())
    }

    /// Takes a place for a person whose token has passed. It counts until the connection has ended
    /// or [`Place::over`] gives it back, and nobody else gets it meanwhile.
    pub(crate) fn join(&self) -> Result<(), Full> {
        let mut counts = self.doors.counts();
        let held = counts.places.get(&self.number).ok_or(Full::Server)?;
        if !held.joined {
            self.doors.takes_one_more(&counts)?;
            counts.joined += 1;
        }
        if let Some(held) = counts.places.get_mut(&self.number) {
            held.joined = true;
        }
        counts.loose.remove(&self.number);
        Ok(())
    }

    /// Nothing depends on the connection any more. It counts for nobody who has joined, and a new
    /// connection may have its place.
    pub(crate) fn over(&self) {
        let mut counts = self.doors.counts();
        counts.leave(self.number);
        if counts.places.contains_key(&self.number) {
            counts.loose.insert(self.number);
        }
    }

    /// For a call of the server API. From now on something depends on the connection, and nobody
    /// gets its place until it has ended. It is no person, so it may be one of the connections past
    /// the limit. `false` when somebody has it already: then nothing may be done for the connection.
    pub(crate) fn keep(&self) -> bool {
        let mut counts = self.doors.counts();
        counts.loose.remove(&self.number);
        counts.places.contains_key(&self.number)
    }

    /// Ends when somebody else gets the place.
    pub(crate) fn displaced(&self) -> impl Future<Output = ()> + Send + use<> {
        let mut gone = self.gone.clone();
        async move { while gone.changed().await.is_ok() {} }
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        self.doors.counts().remove(self.number);
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing, reason = "tests")]

    use super::*;

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    /// Three in all with one to spare, two from one address, one trusted proxy.
    fn doors() -> Arc<Doors> {
        let limits = ShellLimits {
            connections: 3,
            spare_connections: 1,
            connections_per_address: 2,
            ..Default::default()
        };
        Doors::new(&limits, vec![IpCidr::host(ip("10.0.0.1"))])
    }

    #[test]
    fn an_address_has_its_own_limit_and_gets_places_back() {
        let doors = doors();
        let first = doors.enter(ip("192.0.2.1")).unwrap();
        // The same address as a dual-stack socket reports it.
        let second = doors.enter(ip("::ffff:192.0.2.1")).unwrap();
        assert_eq!(doors.enter(ip("192.0.2.1")).err(), Some(Full::Address));
        assert!(first.claim("").is_ok() && second.claim("").is_ok());
        drop(first);
        let again = doors.enter(ip("192.0.2.1")).unwrap();
        drop((second, again));
        assert_eq!(doors.open(), 0);
        assert!(doors.counts().by_block.is_empty());
    }

    #[test]
    fn an_ipv6_network_counts_as_one_address() {
        let doors = doors();
        let _one = doors.enter(ip("2001:db8:1:2::1")).unwrap();
        let _two = doors.enter(ip("2001:db8:1:2:ffff::9")).unwrap();
        assert_eq!(
            doors.enter(ip("2001:db8:1:2::3")).err(),
            Some(Full::Address)
        );
        assert!(doors.enter(ip("2001:db8:1:3::1")).is_ok());
    }

    #[test]
    fn a_person_past_the_limit_is_told_so_and_a_call_is_not() {
        let doors = doors();
        let places: Vec<_> = ["192.0.2.1", "192.0.2.2", "192.0.2.3"]
            .map(|peer| doors.enter(ip(peer)).unwrap())
            .into();
        assert!(places.iter().all(|place| place.claim("").is_ok()));
        assert!(places.iter().all(|place| place.join().is_ok()));
        let spare = doors.enter(ip("192.0.2.4")).unwrap();
        assert_eq!(spare.claim(""), Ok(()));
        assert_eq!(spare.may_join(), Err(Full::Server));
        assert_eq!(spare.join(), Err(Full::Server));
        assert!(spare.keep());
        assert_eq!(doors.enter(ip("192.0.2.5")).err(), Some(Full::Server));
        assert_eq!(doors.open(), 4);
    }

    fn is_displaced(place: &Place) -> bool {
        place.gone.has_changed().is_err()
    }

    #[test]
    fn the_oldest_connection_nothing_depends_on_makes_way() {
        let doors = doors();
        let enter = |peer: &str| doors.enter(ip(peer)).unwrap();
        let first = enter("192.0.2.1");
        let second = enter("192.0.2.2");
        let third = enter("192.0.2.3");
        let fourth = enter("192.0.2.4");
        assert!(first.keep());
        let fifth = enter("192.0.2.5");
        let places = [&first, &second, &third, &fourth, &fifth];
        assert_eq!(
            places.map(is_displaced),
            [false, true, false, false, false],
            "the first is older, and it is kept"
        );
        assert_eq!(doors.open(), 4, "never more than there are");
        let sixth = enter("192.0.2.6");
        assert!(is_displaced(&third) && !is_displaced(&fourth));
        assert_eq!(doors.open(), 4);
        // One that ended by itself leaves its place, and nobody has to make way for the next.
        drop(fifth);
        let _seventh = enter("192.0.2.7");
        assert!(![&first, &fourth, &sixth].into_iter().any(is_displaced));
        assert_eq!(doors.open(), 4);
    }

    /// Each of them could happen while the other does, and the first one counts.
    #[test]
    fn a_place_is_kept_or_displaced_and_never_both() {
        let doors = doors();
        let places: Vec<_> = (1..=4)
            .map(|last| doors.enter(ip(&format!("192.0.2.{last}"))).unwrap())
            .collect();
        let _new = doors.enter(ip("192.0.2.5")).unwrap();
        assert!(is_displaced(&places[0]) && !places[0].keep());
        assert_eq!(places[0].join(), Err(Full::Server));
        assert_eq!(places[0].claim(""), Err(Full::Server));
        assert!(places[1..].iter().all(|place| place.keep() && place.keep()));
        let _newer = doors.enter(ip("192.0.2.6")).unwrap();
        assert!(!places[1..].iter().any(is_displaced));
        assert_eq!(doors.enter(ip("192.0.2.7")).err(), None, "the fifth went");
    }

    fn joined(doors: &Doors) -> usize {
        doors.counts().joined
    }

    #[test]
    fn connections_that_have_not_joined_do_not_count_against_people() {
        let doors = doors();
        let silent: Vec<_> = (1..=4)
            .map(|last| doors.enter(ip(&format!("192.0.2.{last}"))).unwrap())
            .collect();
        let people: Vec<_> = (5..=7)
            .map(|last| {
                let place = doors.enter(ip(&format!("192.0.2.{last}"))).unwrap();
                assert_eq!((place.may_join(), place.join()), (Ok(()), Ok(())));
                // A question or a second try takes no second place.
                assert_eq!(place.join(), Ok(()));
                place
            })
            .collect();
        assert_eq!(joined(&doors), 3);
        assert!(silent[..3].iter().all(is_displaced) && !is_displaced(&silent[3]));
        assert_eq!(silent[3].join(), Err(Full::Server));
        drop(people);
        assert_eq!(joined(&doors), 0);
        assert_eq!(silent[3].join(), Ok(()));
    }

    #[test]
    fn a_connection_that_is_over_counts_for_nobody_and_goes_first() {
        let doors = doors();
        let places: Vec<_> = (1..=4)
            .map(|last| doors.enter(ip(&format!("192.0.2.{last}"))).unwrap())
            .collect();
        assert!(places[1..].iter().all(|place| place.join().is_ok()));
        assert_eq!(places[0].join(), Err(Full::Server));
        places[2].over();
        places[2].over();
        assert_eq!(joined(&doors), 2);
        assert_eq!(places[0].join(), Ok(()));
        let _new = doors.enter(ip("192.0.2.5")).unwrap();
        assert!(is_displaced(&places[2]));
        places[2].over();
        assert_eq!((joined(&doors), doors.open()), (3, 4));
        assert!(![0, 1, 3].iter().any(|at| is_displaced(&places[*at])));
    }

    #[test]
    fn a_displaced_connection_is_counted_out_once() {
        let doors = doors();
        let first = doors.enter(ip("192.0.2.1")).unwrap();
        let _second = doors.enter(ip("192.0.2.1")).unwrap();
        let _others = ["192.0.2.2", "192.0.2.3"].map(|peer| doors.enter(ip(peer)).unwrap());
        let _new = doors.enter(ip("192.0.2.4")).unwrap();
        assert!(is_displaced(&first));
        let count = |peer: &str| {
            let block = Block::from(ip(peer));
            doors.counts().by_block.get(&block).copied()
        };
        assert_eq!((count("192.0.2.1"), doors.open()), (Some(1), 4));
        drop(first);
        assert_eq!((count("192.0.2.1"), doors.open()), (Some(1), 4));
    }

    #[test]
    fn an_address_at_its_limit_displaces_nobody() {
        let doors = doors();
        let peers = ["192.0.2.2", "192.0.2.1", "192.0.2.1", "192.0.2.3"];
        let places = peers.map(|peer| doors.enter(ip(peer)).unwrap());
        assert_eq!(doors.enter(ip("192.0.2.1")).err(), Some(Full::Address));
        assert!(!places.iter().any(is_displaced));
        assert_eq!(doors.open(), 4);
    }

    #[test]
    fn behind_a_trusted_proxy_the_client_is_counted() {
        let doors = doors();
        let proxy = ip("10.0.0.1");
        let one = doors.enter(proxy).unwrap();
        let two = doors.enter(proxy).unwrap();
        let three = doors.enter(proxy).unwrap();
        // What stands left of the client's own address is made up by the client.
        assert!(one.claim("198.51.100.9, 192.0.2.1").is_ok());
        assert!(two.claim("192.0.2.1").is_ok());
        assert_eq!(three.claim("192.0.2.1"), Err(Full::Address));
        assert!(three.claim("192.0.2.2").is_ok());
        // Once counted, a place stays with its address.
        assert!(three.claim("192.0.2.1").is_ok());
    }

    #[test]
    fn the_client_is_the_first_address_we_do_not_trust() {
        let doors = doors();
        let proxy = ip("10.0.0.1");
        for (peer, forwarded, client) in [
            (proxy, "192.0.2.1", "192.0.2.1"),
            (proxy, "198.51.100.9, 192.0.2.1", "192.0.2.1"),
            (proxy, "192.0.2.1, 10.0.0.1", "192.0.2.1"),
            (proxy, "", "10.0.0.1"),
            (proxy, "192.0.2.1, unknown", "10.0.0.1"),
            (ip("192.0.2.7"), "192.0.2.1", "192.0.2.7"),
        ] {
            assert_eq!(doors.client(peer, forwarded), ip(client), "{forwarded}");
        }
    }
}
