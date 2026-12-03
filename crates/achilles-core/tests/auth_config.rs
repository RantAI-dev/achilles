#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W1-2 configuration (plan behaviours 1 to 7). Written by the lead before the
//! build; do not edit to make them pass.

use std::collections::HashMap;
use std::net::IpAddr;
use std::time::Duration;

use achilles_core::config::{Config, ConfigError, EmailVerification, SignupMode};

const URL: &str = "postgres://achilles:s3cret-pw@localhost:5432/achilles";

fn load(pairs: &[(&str, &str)]) -> Result<Config, ConfigError> {
    let mut map: HashMap<String, String> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    map.entry("DATABASE_URL".to_owned())
        .or_insert_with(|| URL.to_owned());
    Config::from_lookup(move |key| map.get(key).cloned())
}

/// The error names `variable` and does not echo `value`.
fn assert_rejects(pairs: &[(&str, &str)], variable: &str, value: &str) {
    let err = load(pairs).expect_err(&format!("{pairs:?} should be rejected"));
    assert_eq!(err.variable(), variable, "wrong variable for {pairs:?}");
    let text = err.to_string();
    assert!(text.contains(variable), "{text:?} does not name {variable}");
    if value.len() > 2 {
        assert!(!text.contains(value), "{text:?} echoes the value {value:?}");
    }
}

#[test]
fn database_url_alone_gives_safe_auth_and_web_defaults() {
    let config = load(&[]).unwrap();
    assert_eq!(config.auth.signup_mode, SignupMode::InviteOnly);
    assert_eq!(config.auth.email_verification, EmailVerification::Off);
    assert!(config.auth.cookie_secure);
    assert_eq!(config.auth.session_ttl, Duration::from_secs(604_800));
    assert_eq!(
        config.auth.session_idle_timeout,
        Duration::from_secs(259_200)
    );
    assert!(config.web.cors_allowed_origins.is_empty());
    assert_eq!(config.web.web_origin, "http://localhost:5173");
    assert!(config.web.trusted_proxies.is_empty());
}

#[test]
fn open_signup_without_email_verification_refuses_to_boot() {
    assert_rejects(
        &[("ACHILLES_AUTH_SIGNUP_MODE", "open")],
        "ACHILLES_AUTH_SIGNUP_MODE",
        "",
    );
    assert_rejects(
        &[
            ("ACHILLES_AUTH_SIGNUP_MODE", "open"),
            ("ACHILLES_AUTH_EMAIL_VERIFICATION", "off"),
        ],
        "ACHILLES_AUTH_SIGNUP_MODE",
        "",
    );
}

#[test]
fn email_verification_required_is_refused_until_email_delivery_exists() {
    for mode in ["invite_only", "open"] {
        assert_rejects(
            &[
                ("ACHILLES_AUTH_SIGNUP_MODE", mode),
                ("ACHILLES_AUTH_EMAIL_VERIFICATION", "required"),
            ],
            "ACHILLES_AUTH_EMAIL_VERIFICATION",
            "",
        );
    }
}

#[test]
fn unknown_auth_mode_values_are_rejected() {
    assert_rejects(
        &[("ACHILLES_AUTH_SIGNUP_MODE", "Invite_Only")],
        "ACHILLES_AUTH_SIGNUP_MODE",
        "Invite_Only",
    );
    assert_rejects(
        &[("ACHILLES_AUTH_EMAIL_VERIFICATION", "maybe")],
        "ACHILLES_AUTH_EMAIL_VERIFICATION",
        "maybe",
    );
}

#[test]
fn cookie_secure_is_a_strict_boolean() {
    assert!(
        !load(&[("ACHILLES_COOKIE_SECURE", "false")])
            .unwrap()
            .auth
            .cookie_secure
    );
    assert!(
        load(&[("ACHILLES_COOKIE_SECURE", "true")])
            .unwrap()
            .auth
            .cookie_secure
    );
    for bad in ["yes", "1", "TRUE", "off"] {
        assert_rejects(
            &[("ACHILLES_COOKIE_SECURE", bad)],
            "ACHILLES_COOKIE_SECURE",
            "",
        );
    }
}

#[test]
fn cors_origins_are_exact_lowercased_origins() {
    let config = load(&[(
        "ACHILLES_CORS_ALLOWED_ORIGINS",
        "https://A.test:8443, http://b.test",
    )])
    .unwrap();
    assert_eq!(
        config.web.cors_allowed_origins,
        vec!["https://a.test:8443".to_owned(), "http://b.test".to_owned()]
    );
    assert!(
        load(&[("ACHILLES_CORS_ALLOWED_ORIGINS", "")])
            .unwrap()
            .web
            .cors_allowed_origins
            .is_empty()
    );
}

#[test]
fn cors_origins_reject_wildcards_paths_and_empty_segments() {
    for bad in [
        "*",
        "null",
        "https://a.test/",
        "https://a.test/x",
        "https://a.test?x=1",
        "https://a.test#x",
        "https://user@a.test",
        "ftp://a.test",
        "a.test",
        "https://",
        "https://a.test:0",
        "https://a.test:65536",
        "https://a.test,,https://b.test",
        "https://a.test,",
    ] {
        assert_rejects(
            &[("ACHILLES_CORS_ALLOWED_ORIGINS", bad)],
            "ACHILLES_CORS_ALLOWED_ORIGINS",
            "a.test/x",
        );
    }
}

#[test]
fn web_origin_uses_the_same_origin_rules() {
    let config = load(&[("ACHILLES_WEB_ORIGIN", "https://App.Example.com")]).unwrap();
    assert_eq!(config.web.web_origin, "https://app.example.com");
    for bad in ["", "*", "https://app.example.com/", "app.example.com"] {
        if bad.is_empty() {
            // An empty value means unset, like every other variable.
            assert_eq!(
                load(&[("ACHILLES_WEB_ORIGIN", bad)])
                    .unwrap()
                    .web
                    .web_origin,
                "http://localhost:5173"
            );
            continue;
        }
        assert_rejects(&[("ACHILLES_WEB_ORIGIN", bad)], "ACHILLES_WEB_ORIGIN", "");
    }
}

#[test]
fn trusted_proxies_accept_addresses_and_cidrs() {
    let config = load(&[("ACHILLES_TRUSTED_PROXIES", "10.0.0.0/8, ::1,192.168.1.7")]).unwrap();
    let proxies = &config.web.trusted_proxies;
    assert_eq!(proxies.len(), 3);
    let ip = |s: &str| s.parse::<IpAddr>().unwrap();
    assert!(proxies[0].contains(ip("10.200.3.4")));
    assert!(!proxies[0].contains(ip("11.0.0.1")));
    assert!(proxies[1].contains(ip("::1")));
    assert!(!proxies[1].contains(ip("::2")));
    assert!(proxies[2].contains(ip("192.168.1.7")));
    assert!(!proxies[2].contains(ip("192.168.1.8")));
    assert!(!proxies[0].contains(ip("::ffff:10.0.0.1")) || proxies[0].contains(ip("10.0.0.1")));
    for bad in [
        "10.0.0.0/33",
        "::1/129",
        "nope",
        "10.0.0.0/",
        "10.0.0.0/8,,::1",
    ] {
        assert_rejects(
            &[("ACHILLES_TRUSTED_PROXIES", bad)],
            "ACHILLES_TRUSTED_PROXIES",
            "nope",
        );
    }
}

#[test]
fn session_lifetimes_have_ranges_and_idle_cannot_exceed_ttl() {
    let config = load(&[
        ("ACHILLES_SESSION_TTL_SECONDS", "86400"),
        ("ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS", "3600"),
    ])
    .unwrap();
    assert_eq!(config.auth.session_ttl, Duration::from_secs(86_400));
    assert_eq!(config.auth.session_idle_timeout, Duration::from_secs(3_600));

    for bad in ["299", "7776001", "-1", "1h"] {
        assert_rejects(
            &[("ACHILLES_SESSION_TTL_SECONDS", bad)],
            "ACHILLES_SESSION_TTL_SECONDS",
            "",
        );
    }
    assert_rejects(
        &[("ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS", "700000")],
        "ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS",
        "",
    );
    assert_rejects(
        &[("ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS", "299")],
        "ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS",
        "",
    );
}
