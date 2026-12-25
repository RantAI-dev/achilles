//! The settings of the media server, from environment variables. docs/media-server.md lists them.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use achilles_core::ip_cidr::IpCidr;
use achilles_media_token::{Key, KeyError, Keys};
use tracing::level_filters::LevelFilter;

use super::ShellConfig;
use super::webhook::WebhookConfig;
use crate::{HostConfig, IceTcpConfig, Listen};

const API_KEY: &str = "ACHILLES_LIVEKIT_API_KEY";
const API_SECRET: &str = "ACHILLES_LIVEKIT_API_SECRET";
const HOST: &str = "ACHILLES_HOST";
const INTERNAL_IP: &str = "ACHILLES_MEDIA_INTERNAL_IP";
const LOG_LEVEL: &str = "LOG_LEVEL";
const NODE_IP: &str = "ACHILLES_MEDIA_NODE_IP";
const SIGNAL_PORT: &str = "ACHILLES_MEDIA_SIGNAL_PORT";
const TCP_PORT: &str = "ACHILLES_MEDIA_TCP_PORT";
const UDP_PORT: &str = "ACHILLES_MEDIA_UDP_PORT";
const WEBHOOK_URL: &str = "ACHILLES_MEDIA_WEBHOOK_URL";
const TRUSTED_PROXIES: &str = "ACHILLES_TRUSTED_PROXIES";

/// The version of LiveKit the clients are told. They choose by it what they ask for: from 1.13.7
/// on, that a VP9 or AV1 track may come as separate layers, which this engine has not proven yet.
const PROTOCOL_OF: &str = "1.13.6";

/// Why the settings cannot be used. It names the variable and never shows its value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SettingsError {
    pub variable: &'static str,
    pub message: &'static str,
}

impl fmt::Display for SettingsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.variable, self.message)
    }
}

impl std::error::Error for SettingsError {}

/// The settings of the process.
pub struct Settings {
    /// Where the signalling WebSocket and the health routes listen.
    pub signal: SocketAddr,
    pub log_level: LevelFilter,
    pub host: HostConfig,
    pub shell: ShellConfig,
}

impl Settings {
    pub fn from_env() -> Result<Self, SettingsError> {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    /// Reads the settings through `lookup`. An empty variable counts as absent.
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, SettingsError> {
        let read = |name: &'static str| lookup(name).filter(|value| !value.is_empty());
        let required = |name| read(name).ok_or(error(name, "is required"));
        let port = |name, default: u16| match read(name) {
            None => Ok(default),
            Some(value) => value
                .parse::<u16>()
                .ok()
                .filter(|port| *port > 0)
                .ok_or(error(name, "must be a port from 1 to 65535")),
        };

        let id = required(API_KEY)?;
        let secret = required(API_SECRET)?;
        let key = Key::new(&id, &secret).map_err(|why| match why {
            KeyError::Id => error(API_KEY, "must be printable ASCII without a space"),
            KeyError::Secret => error(
                API_SECRET,
                "must be at least 32 bytes without control characters",
            ),
        })?;
        let host = match read(HOST) {
            Some(value) => ip(&value).ok_or(error(HOST, "must be a valid IP address"))?,
            None => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
        };
        let reached = |name, value: &str| {
            ip(value)
                .filter(|ip| !ip.is_unspecified() && !ip.is_multicast())
                .filter(|ip| *ip != IpAddr::V4(Ipv4Addr::BROADCAST))
                .ok_or(error(name, "must be the IP address that clients reach"))
        };
        let node = reached(NODE_IP, &required(NODE_IP)?)?;
        // Such a socket takes no packet from an IPv6 address, so nobody would hear or see anything.
        if node.is_ipv6() && host.is_ipv4() {
            return Err(error(NODE_IP, "must be IPv4 as ACHILLES_HOST is"));
        }
        let internal_ip = match read(INTERNAL_IP) {
            Some(value) => {
                let inner = reached(INTERNAL_IP, &value)?;
                // Clients try an IPv6 address first, and the outer one has to stay the first.
                if inner.is_ipv4() != node.is_ipv4() {
                    let message = "must be IPv4 or IPv6 as ACHILLES_MEDIA_NODE_IP is";
                    return Err(error(INTERNAL_IP, message));
                }
                if inner.is_ipv4() != host.is_ipv4() {
                    let message = "must be IPv4 or IPv6 as ACHILLES_HOST is";
                    return Err(error(INTERNAL_IP, message));
                }
                Some(inner).filter(|ip| *ip != node)
            }
            None => None,
        };
        let log_level = match read(LOG_LEVEL) {
            Some(value) => level(&value).ok_or(error(
                LOG_LEVEL,
                "must be one of trace, debug, info, warn, error",
            ))?,
            None => LevelFilter::INFO,
        };
        let trusted_proxies = match read(TRUSTED_PROXIES) {
            Some(value) => networks(&value).ok_or(error(
                TRUSTED_PROXIES,
                "must be a comma-separated list of IP addresses or CIDRs",
            ))?,
            None => Vec::new(),
        };
        // The key the API server signs its calls with also signs what it is told.
        let webhooks = match read(WEBHOOK_URL) {
            Some(value) => Some(WebhookConfig::new(&value, key.clone()).ok_or(error(
                WEBHOOK_URL,
                "must be an http or https address without a user name or a password",
            ))?),
            None => None,
        };
        let listen = |port: u16| Listen {
            bind: SocketAddr::new(host, port),
            advertised: SocketAddr::new(node, port),
        };

        let mut shell = ShellConfig::new(Keys::from(key));
        shell.trusted_proxies = trusted_proxies;
        shell.webhooks = webhooks;
        let mut config = HostConfig {
            node_id: "ND_achilles".into(),
            server_version: PROTOCOL_OF.into(),
            udp: vec![listen(port(UDP_PORT, 7882)?)],
            ice_tcp: IceTcpConfig {
                listen: vec![listen(port(TCP_PORT, 7881)?)],
                ..Default::default()
            },
            internal_ip,
            ..Default::default()
        };
        // They count on the engine thread too, when a client or the server API changes a participant.
        // The sum of the attributes is checked only there.
        let bytes = |size: usize| u32::try_from(size).unwrap_or(u32::MAX);
        config.limit.max_metadata_size = bytes(shell.limits.metadata);
        config.limit.max_attributes_size = bytes(shell.limits.attributes);
        config.limit.max_participant_name_length = shell.limits.name;
        Ok(Self {
            signal: SocketAddr::new(host, port(SIGNAL_PORT, 7880)?),
            log_level,
            host: config,
            shell,
        })
    }
}

const fn error(variable: &'static str, message: &'static str) -> SettingsError {
    SettingsError { variable, message }
}

/// An IPv4 address written as IPv6 is an IPv4 address.
fn ip(value: &str) -> Option<IpAddr> {
    value.parse().ok().map(|ip: IpAddr| ip.to_canonical())
}

fn level(value: &str) -> Option<LevelFilter> {
    match value {
        "trace" => Some(LevelFilter::TRACE),
        "debug" => Some(LevelFilter::DEBUG),
        "info" => Some(LevelFilter::INFO),
        "warn" => Some(LevelFilter::WARN),
        "error" => Some(LevelFilter::ERROR),
        _ => None,
    }
}

fn networks(value: &str) -> Option<Vec<IpCidr>> {
    value.split(',').map(|part| network(part.trim())).collect()
}

fn network(value: &str) -> Option<IpCidr> {
    let Some((addr, prefix_len)) = value.split_once('/') else {
        return ip(value).map(IpCidr::host);
    };
    // As written: the length counts in that notation.
    let addr = addr.parse().ok()?;
    let longest = IpCidr::host(addr).prefix_len;
    let prefix_len = prefix_len
        .parse::<u8>()
        .ok()
        .filter(|len| *len <= longest)?;
    Some(IpCidr { addr, prefix_len })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

    use super::*;

    const SECRET: &str = "a-test-secret-with-more-than-32-bytes";

    fn load(changes: &[(&str, &str)]) -> Result<Settings, SettingsError> {
        let given = |name: &str| {
            let changed = changes.iter().find(|(changed, _)| *changed == name);
            match (changed, name) {
                (Some((_, value)), _) => Some((*value).to_owned()),
                (None, API_KEY) => Some("design-key".to_owned()),
                (None, API_SECRET) => Some(SECRET.to_owned()),
                (None, NODE_IP) => Some("192.0.2.10".to_owned()),
                (None, _) => None,
            }
        };
        Settings::from_lookup(given)
    }

    fn refused(changes: &[(&str, &str)]) -> SettingsError {
        load(changes).err().expect("a refusal")
    }

    #[test]
    fn the_ports_are_those_of_livekit_unless_told_otherwise() {
        let settings = load(&[]).unwrap();
        assert_eq!(settings.signal, "0.0.0.0:7880".parse().unwrap());
        assert_eq!(settings.log_level, LevelFilter::INFO);
        assert!(settings.shell.trusted_proxies.is_empty() && !settings.shell.simulate);
        assert!(settings.shell.webhooks.is_none());
        let listen = |port: u16| Listen {
            bind: SocketAddr::from(([0, 0, 0, 0], port)),
            advertised: SocketAddr::from(([192, 0, 2, 10], port)),
        };
        assert_eq!(settings.host.ice_tcp.listen, [listen(7881)]);
        assert_eq!(settings.host.udp, [listen(7882)]);
        assert_eq!(settings.host.limit.max_metadata_size, 4096);

        let settings = load(&[
            (HOST, "127.0.0.1"),
            (SIGNAL_PORT, "17880"),
            (TCP_PORT, "17881"),
            (UDP_PORT, "17882"),
            (LOG_LEVEL, "warn"),
            (TRUSTED_PROXIES, "10.203.71.10, 192.0.2.0/24"),
            (WEBHOOK_URL, "http://api:8080/internal/webhooks/livekit"),
        ])
        .unwrap();
        assert_eq!(settings.signal, "127.0.0.1:17880".parse().unwrap());
        assert_eq!(settings.log_level, LevelFilter::WARN);
        let ports = |listen: &[Listen]| listen.iter().map(|l| l.bind.port()).collect::<Vec<_>>();
        assert_eq!(ports(&settings.host.ice_tcp.listen), [17881]);
        assert_eq!(ports(&settings.host.udp), [17882]);
        assert!(settings.shell.webhooks.is_some());
        let trusted = &settings.shell.trusted_proxies;
        assert_eq!(trusted.len(), 2);
        assert!(
            trusted
                .iter()
                .any(|n| n.contains(ip("192.0.2.77").unwrap()))
        );
    }

    /// The address for clients of the same network is one more, and never the same one twice.
    #[test]
    fn a_second_address_is_optional() {
        for (value, expected) in [
            ("", None),
            ("10.203.71.11", ip("10.203.71.11")),
            ("::ffff:10.203.71.11", ip("10.203.71.11")),
            ("192.0.2.10", None),
            ("::ffff:192.0.2.10", None),
        ] {
            let host = load(&[(INTERNAL_IP, value)]).unwrap().host;
            assert_eq!(host.internal_ip, expected, "{value}");
            assert_eq!((host.udp.len(), host.ice_tcp.listen.len()), (1, 1));
        }
        assert_eq!(load(&[]).unwrap().host.internal_ip, None);
    }

    #[test]
    fn both_addresses_are_of_one_family_that_the_host_carries() {
        let (v4, v6) = (("192.0.2.10", "10.203.71.11"), ("2001:db8::10", "fd00::11"));
        let given = |host, node, inner| {
            let changes = [(HOST, host), (NODE_IP, node), (INTERNAL_IP, inner)];
            load(&changes).map(|settings| settings.host.internal_ip)
        };
        for (host, (node, inner)) in [
            ("", v4),
            ("127.0.0.1", v4),
            ("::ffff:0.0.0.0", v4),
            ("::", v6),
            ("::1", v6),
        ] {
            assert_eq!(given(host, node, inner), Ok(ip(inner)), "{host} {node}");
        }
        for (host, node, inner, named) in [
            ("::", v4.0, v6.1, NODE_IP),
            ("::", v6.0, v4.1, NODE_IP),
            ("::", v4.0, v4.1, HOST),
        ] {
            let refusal = given(host, node, inner).unwrap_err();
            assert_eq!(refusal.variable, INTERNAL_IP);
            assert!(refusal.message.contains(named), "{refusal}");
        }
    }

    #[test]
    fn an_ipv6_address_needs_a_host_that_carries_it() {
        for inner in ["", "fd00::11"] {
            let given = |host, node| load(&[(HOST, host), (NODE_IP, node), (INTERNAL_IP, inner)]);
            for host in ["", "127.0.0.1", "::ffff:0.0.0.0"] {
                let refusal = given(host, "2001:db8::10").err().expect("a refusal");
                assert_eq!(refusal.variable, NODE_IP, "{host}");
                assert!(refusal.message.contains(HOST), "{refusal}");
            }
            assert!(given("::", "2001:db8::10").is_ok());
        }
    }

    #[test]
    fn a_network_of_ipv4_addresses_may_be_written_as_ipv6() {
        let settings = load(&[(TRUSTED_PROXIES, "::ffff:10.0.0.0/104, ::ffff:192.0.2.1")]).unwrap();
        for (address, trusted) in [
            ("10.9.8.7", true),
            ("192.0.2.1", true),
            ("192.0.2.2", false),
        ] {
            let mut proxies = settings.shell.trusted_proxies.iter();
            assert_eq!(proxies.any(|n| n.contains(ip(address).unwrap())), trusted);
        }
    }

    #[test]
    fn a_missing_or_wrong_value_names_its_variable() {
        for variable in [API_KEY, API_SECRET, NODE_IP] {
            assert_eq!(refused(&[(variable, "")]), error(variable, "is required"));
        }
        for (variable, value) in [
            (API_KEY, "two words"),
            (API_SECRET, "short"),
            (HOST, "localhost"),
            (NODE_IP, "meet.example.com"),
            (NODE_IP, "0.0.0.0"),
            (INTERNAL_IP, "media"),
            (INTERNAL_IP, "0.0.0.0"),
            (INTERNAL_IP, "::"),
            (INTERNAL_IP, "224.0.0.1"),
            (INTERNAL_IP, "255.255.255.255"),
            (SIGNAL_PORT, "0"),
            (TCP_PORT, "70000"),
            (UDP_PORT, "x"),
            (LOG_LEVEL, "INFO"),
            (TRUSTED_PROXIES, "10.0.0.0/33"),
            (TRUSTED_PROXIES, "10.0.0.1,,10.0.0.2"),
            (WEBHOOK_URL, "api:8080/internal/webhooks/livekit"),
            (WEBHOOK_URL, "/internal/webhooks/livekit"),
        ] {
            assert_eq!(refused(&[(variable, value)]).variable, variable, "{value}");
        }
    }

    #[test]
    fn a_refusal_does_not_show_a_secret() {
        let secret = "short-secret";
        let refusal = refused(&[(API_SECRET, secret)]);
        assert!(!format!("{refusal} {refusal:?}").contains(secret));
        let id = "design key";
        let refusal = refused(&[(API_KEY, id)]);
        assert!(!format!("{refusal} {refusal:?}").contains(id));
        let refusal = refused(&[(WEBHOOK_URL, "http://maya:geheim@api.example.com/")]);
        assert_eq!(refusal.variable, WEBHOOK_URL);
        assert!(!format!("{refusal} {refusal:?}").contains("geheim"));
    }
}
