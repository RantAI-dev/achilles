#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W1-6 configuration (plan behaviour 1). Written by the lead before the build;
//! do not edit to make them pass.

use std::collections::HashMap;

use achilles_core::config::{Config, ConfigError};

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

#[test]
fn unset_means_the_web_origin_alone() {
    let config = load(&[]).unwrap();
    assert_eq!(config.ws.allowed_origins, vec!["http://localhost:5173"]);
}

#[test]
fn unset_means_the_web_origin_plus_every_cors_origin() {
    let config = load(&[
        ("ACHILLES_WEB_ORIGIN", "https://app.example.test"),
        (
            "ACHILLES_CORS_ALLOWED_ORIGINS",
            "https://a.example.test,https://b.example.test",
        ),
    ])
    .unwrap();
    assert_eq!(
        config.ws.allowed_origins,
        vec![
            "https://app.example.test",
            "https://a.example.test",
            "https://b.example.test",
        ]
    );
}

#[test]
fn an_empty_value_counts_as_unset() {
    let config = load(&[
        ("ACHILLES_WEB_ORIGIN", "https://app.example.test"),
        ("ACHILLES_WS_ALLOWED_ORIGINS", ""),
    ])
    .unwrap();
    assert_eq!(config.ws.allowed_origins, vec!["https://app.example.test"]);
}

#[test]
fn a_set_value_replaces_the_default_and_is_lowercased_like_cors() {
    let config = load(&[
        ("ACHILLES_WEB_ORIGIN", "https://app.example.test"),
        ("ACHILLES_CORS_ALLOWED_ORIGINS", "https://a.example.test"),
        (
            "ACHILLES_WS_ALLOWED_ORIGINS",
            "https://WS.example.test, http://localhost:5173",
        ),
    ])
    .unwrap();
    let cors = load(&[("ACHILLES_CORS_ALLOWED_ORIGINS", "https://WS.example.test")]).unwrap();
    assert_eq!(
        config.ws.allowed_origins,
        vec![
            cors.web.cors_allowed_origins[0].clone(),
            "http://localhost:5173".to_owned(),
        ]
    );
}

#[test]
fn an_invalid_entry_stops_boot_naming_the_variable() {
    for bad in [
        "not-an-origin",
        "https://a.test/path",
        "https://a.test,",
        "*",
    ] {
        let err = load(&[("ACHILLES_WS_ALLOWED_ORIGINS", bad)])
            .expect_err(&format!("{bad:?} should be rejected"));
        assert_eq!(err.variable(), "ACHILLES_WS_ALLOWED_ORIGINS", "{bad:?}");
    }
}
