//! An IP address or CIDR network, as configured for `ACHILLES_TRUSTED_PROXIES`.

use std::net::IpAddr;

/// A trusted proxy entry: a single address or a CIDR network.
///
/// `contains` compares the canonical form of the address, so an IPv4-mapped IPv6 address
/// (`::ffff:10.0.0.1`) matches its IPv4 network: it is the same address, and an IPv4 client on a
/// dual-stack socket must not lose its trusted-proxy entry or its rate-limit bucket because of the
/// notation the socket uses. A genuinely IPv6 address still never matches an IPv4 network.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct IpCidr {
    pub addr: IpAddr,
    pub prefix_len: u8,
}

impl IpCidr {
    /// Builds a network covering exactly `addr`.
    #[must_use]
    pub fn host(addr: IpAddr) -> Self {
        let prefix_len = match addr {
            IpAddr::V4(_) => 32,
            IpAddr::V6(_) => 128,
        };
        Self { addr, prefix_len }
    }

    /// Whether `ip` falls inside the network.
    ///
    /// An IPv4 address is tried in both notations, so `127.0.0.1/32`, `::ffff:127.0.0.1/128` and
    /// `::/0` all match the IPv4 client `127.0.0.1` however the socket reports it.
    #[must_use]
    pub fn contains(self, ip: IpAddr) -> bool {
        match ip.to_canonical() {
            IpAddr::V4(v4) => {
                self.matches(IpAddr::V4(v4)) || self.matches(IpAddr::V6(v4.to_ipv6_mapped()))
            }
            v6 @ IpAddr::V6(_) => self.matches(v6),
        }
    }

    fn matches(self, ip: IpAddr) -> bool {
        match (self.addr, ip) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let prefix = u32::from(self.prefix_len.min(32));
                v4_mask(prefix) & u32::from(net) == v4_mask(prefix) & u32::from(ip)
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                let prefix = u32::from(self.prefix_len.min(128));
                v6_mask(prefix) & u128::from(net) == v6_mask(prefix) & u128::from(ip)
            }
            _ => false,
        }
    }
}

fn v4_mask(prefix: u32) -> u32 {
    if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    }
}

fn v6_mask(prefix: u32) -> u128 {
    if prefix == 0 {
        0
    } else {
        u128::MAX << (128 - prefix)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    use super::*;

    fn cidr(text: &str) -> IpCidr {
        let (addr, prefix) = text.split_once('/').expect("a /-form network");
        IpCidr {
            addr: addr.parse().expect("an IP address"),
            prefix_len: prefix.parse().expect("a prefix length"),
        }
    }

    #[test]
    fn contains_honours_the_prefix() {
        let net = cidr("10.0.0.0/8");
        assert!(net.contains("10.200.3.4".parse().unwrap()));
        assert!(net.contains("10.0.0.0".parse().unwrap()));
        assert!(!net.contains("11.0.0.1".parse().unwrap()));

        let host = cidr("192.168.1.7/32");
        assert!(host.contains("192.168.1.7".parse().unwrap()));
        assert!(!host.contains("192.168.1.8".parse().unwrap()));

        let v6 = cidr("::1/128");
        assert!(v6.contains("::1".parse().unwrap()));
        assert!(!v6.contains("::2".parse().unwrap()));

        let wide = cidr("2001:db8::/32");
        assert!(wide.contains("2001:db8::1".parse().unwrap()));
        assert!(!wide.contains("2001:db9::1".parse().unwrap()));
    }

    #[test]
    fn a_zero_prefix_covers_everything() {
        let net = cidr("0.0.0.0/0");
        assert!(net.contains("203.0.113.9".parse().unwrap()));
        let v6 = cidr("::/0");
        assert!(v6.contains("2001:db8::1".parse().unwrap()));
    }

    #[test]
    fn an_ipv4_network_never_matches_genuine_ipv6() {
        let net = cidr("10.0.0.0/8");
        assert!(!net.contains("11.0.0.1".parse().unwrap()));
        assert!(!net.contains("2001:db8::1".parse().unwrap()));
        assert!(!cidr("0.0.0.0/0").contains("2001:db8::1".parse().unwrap()));
    }

    #[test]
    fn an_ipv6_zero_prefix_also_covers_ipv4_clients() {
        let v6 = cidr("::/0");
        assert!(v6.contains("10.0.0.1".parse().unwrap()));
        assert!(v6.contains("::ffff:10.0.0.1".parse().unwrap()));
    }

    #[test]
    fn a_configured_mapped_network_matches_in_either_notation() {
        let host = cidr("::ffff:127.0.0.1/128");
        assert!(host.contains("::ffff:127.0.0.1".parse().unwrap()));
        assert!(host.contains("127.0.0.1".parse().unwrap()));
        assert!(!host.contains("127.0.0.2".parse().unwrap()));
        let net = cidr("::ffff:10.0.0.0/104");
        assert!(net.contains("10.1.2.3".parse().unwrap()));
        assert!(!net.contains("11.0.0.1".parse().unwrap()));
    }

    #[test]
    fn a_mapped_address_matches_its_ipv4_network() {
        // An IPv4 client on a dual-stack socket arrives as ::ffff:127.0.0.1; the same address
        // must match its IPv4 network in either notation.
        let net = cidr("10.0.0.0/8");
        assert!(net.contains("::ffff:10.0.0.1".parse().unwrap()));
        let host = cidr("127.0.0.1/32");
        assert!(host.contains("::ffff:127.0.0.1".parse().unwrap()));
        // A genuinely IPv6 address still never matches an IPv4 network.
        assert!(!net.contains("2001:db8::1".parse().unwrap()));
    }

    #[test]
    fn a_host_entry_matches_only_itself() {
        assert_eq!(
            IpCidr::host(IpAddr::V4(Ipv4Addr::LOCALHOST)),
            cidr("127.0.0.1/32")
        );
        assert_eq!(
            IpCidr::host(IpAddr::V6(Ipv6Addr::LOCALHOST)),
            cidr("::1/128")
        );
    }
}
