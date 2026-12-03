#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W1-1 config. Written before the build; do not edit to make them pass.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::Duration;

use achilles_core::config::{Config, ConfigError, LogLevel};

const URL: &str = "postgres://achilles:s3cret-pw@localhost:5432/achilles";

fn lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> + use<> {
    let map: HashMap<String, String> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    move |key: &str| map.get(key).cloned()
}

fn load(pairs: &[(&str, &str)]) -> Result<Config, ConfigError> {
    Config::from_lookup(lookup(pairs))
}

/// The error names `variable` and does not echo `value`.
fn assert_rejects(pairs: &[(&str, &str)], variable: &str, value: &str) {
    let err = load(pairs).expect_err("config should be rejected");
    assert_eq!(err.variable(), variable, "wrong variable for {pairs:?}");
    let text = err.to_string();
    assert!(text.contains(variable), "{text:?} does not name {variable}");
    if !value.is_empty() {
        assert!(!text.contains(value), "{text:?} echoes the value {value:?}");
    }
}

#[test]
fn only_database_url_gives_every_default() {
    let config = load(&[("DATABASE_URL", URL)]).unwrap();
    assert_eq!(config.host, IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    assert_eq!(config.port, 8080);
    assert_eq!(config.log_level, LogLevel::Info);
    assert_eq!(config.db.url, URL);
    assert_eq!(config.db.max_connections, 10);
    assert_eq!(config.db.acquire_timeout, Duration::from_millis(3000));
    assert_eq!(config.ready_timeout, Duration::from_millis(2000));
    assert_eq!(config.shutdown_timeout, Duration::from_millis(10_000));
}

#[test]
fn every_variable_can_be_overridden() {
    let config = load(&[
        ("DATABASE_URL", "postgresql://u:p@db:5432/x"),
        ("ACHILLES_HOST", "::1"),
        ("PORT", "9090"),
        ("LOG_LEVEL", "debug"),
        ("ACHILLES_DB_MAX_CONNECTIONS", "25"),
        ("ACHILLES_DB_ACQUIRE_TIMEOUT_MS", "1500"),
        ("ACHILLES_READY_TIMEOUT_MS", "750"),
        ("ACHILLES_SHUTDOWN_TIMEOUT_MS", "30000"),
    ])
    .unwrap();
    assert_eq!(config.host, IpAddr::V6(Ipv6Addr::LOCALHOST));
    assert_eq!(config.port, 9090);
    assert_eq!(config.log_level, LogLevel::Debug);
    assert_eq!(config.db.url, "postgresql://u:p@db:5432/x");
    assert_eq!(config.db.max_connections, 25);
    assert_eq!(config.db.acquire_timeout, Duration::from_millis(1500));
    assert_eq!(config.ready_timeout, Duration::from_millis(750));
    assert_eq!(config.shutdown_timeout, Duration::from_millis(30_000));
}

#[test]
fn every_log_level_parses() {
    for (text, level) in [
        ("trace", LogLevel::Trace),
        ("debug", LogLevel::Debug),
        ("info", LogLevel::Info),
        ("warn", LogLevel::Warn),
        ("error", LogLevel::Error),
    ] {
        let config = load(&[("DATABASE_URL", URL), ("LOG_LEVEL", text)]).unwrap();
        assert_eq!(config.log_level, level);
    }
}

#[test]
fn database_url_is_required_and_must_be_postgres() {
    assert_rejects(&[], "DATABASE_URL", "");
    assert_rejects(&[("DATABASE_URL", "")], "DATABASE_URL", "");
    assert_rejects(
        &[("DATABASE_URL", "mysql://x")],
        "DATABASE_URL",
        "mysql://x",
    );
}

#[test]
fn empty_optional_variable_means_default() {
    let config = load(&[("DATABASE_URL", URL), ("PORT", "")]).unwrap();
    assert_eq!(config.port, 8080);
}

#[test]
fn port_must_be_1_to_65535() {
    assert_rejects(&[("DATABASE_URL", URL), ("PORT", "0")], "PORT", "");
    assert_rejects(&[("DATABASE_URL", URL), ("PORT", "70000")], "PORT", "70000");
    assert_rejects(&[("DATABASE_URL", URL), ("PORT", "abc")], "PORT", "abc");
    assert_eq!(
        load(&[("DATABASE_URL", URL), ("PORT", "1")]).unwrap().port,
        1
    );
    assert_eq!(
        load(&[("DATABASE_URL", URL), ("PORT", "65535")])
            .unwrap()
            .port,
        65535
    );
}

#[test]
fn host_must_be_an_ip_address() {
    assert_rejects(
        &[("DATABASE_URL", URL), ("ACHILLES_HOST", "not-an-ip")],
        "ACHILLES_HOST",
        "not-an-ip",
    );
}

#[test]
fn log_level_must_be_a_known_lowercase_level() {
    assert_rejects(
        &[("DATABASE_URL", URL), ("LOG_LEVEL", "verbose")],
        "LOG_LEVEL",
        "verbose",
    );
}

#[test]
fn integer_ranges_include_both_ends() {
    let cases: [(&str, &str, &str, &str, &str); 4] = [
        ("ACHILLES_DB_MAX_CONNECTIONS", "0", "1", "500", "501"),
        (
            "ACHILLES_DB_ACQUIRE_TIMEOUT_MS",
            "99",
            "100",
            "60000",
            "60001",
        ),
        ("ACHILLES_READY_TIMEOUT_MS", "99", "100", "30000", "30001"),
        (
            "ACHILLES_SHUTDOWN_TIMEOUT_MS",
            "499",
            "500",
            "120000",
            "120001",
        ),
    ];
    for (variable, below, low, high, above) in cases {
        assert_rejects(&[("DATABASE_URL", URL), (variable, below)], variable, "");
        assert_rejects(&[("DATABASE_URL", URL), (variable, above)], variable, above);
        assert_rejects(&[("DATABASE_URL", URL), (variable, "ten")], variable, "ten");
        load(&[("DATABASE_URL", URL), (variable, low)]).unwrap();
        load(&[("DATABASE_URL", URL), (variable, high)]).unwrap();
    }
}

#[test]
fn first_failing_variable_in_table_order_is_reported() {
    assert_rejects(&[("PORT", "abc")], "DATABASE_URL", "");
    assert_rejects(
        &[("DATABASE_URL", URL), ("PORT", "abc"), ("LOG_LEVEL", "bad")],
        "PORT",
        "",
    );
    assert_rejects(
        &[
            ("DATABASE_URL", URL),
            ("ACHILLES_HOST", "nope"),
            ("PORT", "abc"),
        ],
        "ACHILLES_HOST",
        "",
    );
}

#[test]
fn debug_output_never_shows_the_database_password() {
    let config = load(&[("DATABASE_URL", URL)]).unwrap();
    let shown = format!("{config:?} {:?}", config.db);
    assert!(!shown.contains("s3cret-pw"), "{shown}");
}
