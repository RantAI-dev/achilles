//! How many connections are open, in total and from one address.
//!
//! A client that comes directly is counted by its address when it is accepted. Behind a proxy we
//! trust, every connection comes from the proxy, and the address is known only once the request
//! has been read: [`Place::claim`] counts it then.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use achilles_core::ip_cidr::IpCidr;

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

#[derive(Default)]
struct Counts {
    total: usize,
    by_block: HashMap<Block, usize>,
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

    /// The counts are plain numbers, right after every step, so a panic elsewhere spoils nothing.
    fn counts(&self) -> MutexGuard<'_, Counts> {
        self.counts.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn open(&self) -> usize {
        self.counts().total
    }

    fn trusts(&self, ip: IpAddr) -> bool {
        self.trusted.iter().any(|network| network.contains(ip))
    }

    /// A place for a connection that was just accepted from `peer`.
    pub(crate) fn enter(self: &Arc<Self>, peer: IpAddr) -> Result<Place, Full> {
        let block = (!self.trusts(peer)).then(|| Block::from(peer));
        let mut counts = self.counts();
        if counts.total >= self.connections.saturating_add(self.spare) {
            return Err(Full::Server);
        }
        if let Some(block) = block {
            self.count(&mut counts, block)?;
        }
        counts.total += 1;
        drop(counts);
        Ok(Place {
            doors: self.clone(),
            peer,
            block: Mutex::new(block),
        })
    }

    fn count(&self, counts: &mut Counts, block: Block) -> Result<(), Full> {
        let open = counts.by_block.get(&block).copied().unwrap_or(0);
        if open >= self.per_address {
            return Err(Full::Address);
        }
        counts.by_block.insert(block, open + 1);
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

/// The place of one connection. Dropping it gives the place back.
pub(crate) struct Place {
    doors: Arc<Doors>,
    peer: IpAddr,
    block: Mutex<Option<Block>>,
}

impl Place {
    /// Counts the client behind a trusted proxy, and says whether there is a place for it.
    pub(crate) fn claim(&self, forwarded: &str) -> Result<(), Full> {
        let mut counts = self.doors.counts();
        if counts.total > self.doors.connections {
            return Err(Full::Server);
        }
        let mut block = self.block.lock().unwrap_or_else(PoisonError::into_inner);
        if block.is_none() {
            let client = Block::from(self.doors.client(self.peer, forwarded));
            self.doors.count(&mut counts, client)?;
            *block = Some(client);
        }
        Ok(())
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let block = self
            .block
            .get_mut()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        let mut counts = self.doors.counts();
        counts.total = counts.total.saturating_sub(1);
        let Some(block) = block else { return };
        match counts.by_block.get_mut(&block) {
            Some(open) if *open > 1 => *open -= 1,
            _ => {
                counts.by_block.remove(&block);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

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
    fn a_connection_past_the_total_is_only_told_so() {
        let doors = doors();
        let places: Vec<_> = ["192.0.2.1", "192.0.2.2", "192.0.2.3"]
            .map(|peer| doors.enter(ip(peer)).unwrap())
            .into();
        assert!(places.iter().all(|place| place.claim("").is_ok()));
        let spare = doors.enter(ip("192.0.2.4")).unwrap();
        assert_eq!(spare.claim(""), Err(Full::Server));
        assert_eq!(doors.enter(ip("192.0.2.5")).err(), Some(Full::Server));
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
