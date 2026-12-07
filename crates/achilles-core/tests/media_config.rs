#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W3-5 media plane configuration. Written by the lead before the build; do
//! not edit to make them pass.

use std::collections::HashMap;

use achilles_core::config::{Config, ConfigError, MediaPlaneMode};

const URL: &str = "postgres://achilles:s3cret-pw@localhost:5432/achilles";
const SECRET: &str = "a-livekit-secret-of-at-least-32-bytes";

const LIVEKIT: [(&str, &str); 3] = [
    ("ACHILLES_LIVEKIT_URL", "http://livekit:7880"),
    ("ACHILLES_LIVEKIT_API_KEY", "APIstagingkey"),
    ("ACHILLES_LIVEKIT_API_SECRET", SECRET),
];

fn load(pairs: &[(&str, &str)]) -> Result<Config, ConfigError> {
    let mut map: HashMap<String, String> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    map.entry("DATABASE_URL".to_owned())
        .or_insert_with(|| URL.to_owned());
    Config::from_lookup(move |key| map.get(key).cloned())
}

fn with<'a>(base: &[(&'a str, &'a str)], extra: &[(&'a str, &'a str)]) -> Vec<(&'a str, &'a str)> {
    let mut pairs: Vec<(&str, &str)> = base
        .iter()
        .filter(|(k, _)| !extra.iter().any(|(e, _)| e == k))
        .copied()
        .collect();
    pairs.extend_from_slice(extra);
    pairs
}

fn assert_rejects(pairs: &[(&str, &str)], variable: &str) {
    let err = load(pairs).expect_err(&format!("{pairs:?} should be rejected"));
    assert_eq!(err.variable(), variable, "wrong variable for {pairs:?}");
    let text = err.to_string();
    assert!(text.contains(variable), "{text:?} does not name {variable}");
    assert!(!text.contains(SECRET), "{text:?} echoes the secret");
}

#[test]
fn without_livekit_variables_the_server_boots_with_no_media_plane() {
    let config = load(&[]).unwrap();
    assert!(config.media.is_none());
    assert!(config.media_incomplete.is_empty());
}

#[test]
fn empty_values_count_as_unset() {
    let config = load(&[
        ("ACHILLES_MEDIA_PLANE", ""),
        ("ACHILLES_LIVEKIT_URL", ""),
        ("ACHILLES_LIVEKIT_API_KEY", ""),
        ("ACHILLES_LIVEKIT_API_SECRET", ""),
    ])
    .unwrap();
    assert!(config.media.is_none());
    assert!(config.media_incomplete.is_empty());
}

#[test]
fn the_three_livekit_variables_give_a_livekit_media_plane() {
    let media = load(&LIVEKIT).unwrap().media.expect("media configured");
    assert_eq!(media.mode, MediaPlaneMode::LiveKit);
    assert_eq!(media.url.as_deref(), Some("http://livekit:7880"));
    let keys = media.keys.as_ref().expect("keys");
    assert_eq!(keys.api_key, "APIstagingkey");
    assert_eq!(keys.api_secret, SECRET);
    // Derived from the default ACHILLES_WEB_ORIGIN, http://localhost:5173.
    assert_eq!(media.public_url, "ws://localhost:5173");
}

#[test]
fn the_public_url_follows_the_web_origin_unless_set() {
    let https = with(
        &LIVEKIT,
        &[("ACHILLES_WEB_ORIGIN", "https://192.168.18.171:8443")],
    );
    let media = load(&https).unwrap().media.unwrap();
    assert_eq!(media.public_url, "wss://192.168.18.171:8443");

    let explicit = with(
        &https,
        &[("ACHILLES_LIVEKIT_PUBLIC_URL", "wss://meet.example.test")],
    );
    let media = load(&explicit).unwrap().media.unwrap();
    assert_eq!(media.public_url, "wss://meet.example.test");
}

#[test]
fn a_partial_livekit_config_fails_closed_and_names_what_is_missing() {
    let config = load(&[
        ("ACHILLES_LIVEKIT_API_KEY", "APIstagingkey"),
        ("ACHILLES_LIVEKIT_API_SECRET", SECRET),
    ])
    .unwrap();
    assert!(config.media.is_none());
    assert_eq!(config.media_incomplete, vec!["ACHILLES_LIVEKIT_URL"]);

    let config = load(&[("ACHILLES_LIVEKIT_URL", "http://livekit:7880")]).unwrap();
    assert!(config.media.is_none());
    assert_eq!(
        config.media_incomplete,
        vec!["ACHILLES_LIVEKIT_API_KEY", "ACHILLES_LIVEKIT_API_SECRET"]
    );
}

#[test]
fn malformed_livekit_values_stop_the_boot() {
    assert_rejects(
        &with(&LIVEKIT, &[("ACHILLES_LIVEKIT_URL", "livekit:7880")]),
        "ACHILLES_LIVEKIT_URL",
    );
    assert_rejects(
        &with(&LIVEKIT, &[("ACHILLES_LIVEKIT_URL", "ws://livekit:7880")]),
        "ACHILLES_LIVEKIT_URL",
    );
    assert_rejects(
        &with(&LIVEKIT, &[("ACHILLES_LIVEKIT_API_SECRET", "too-short")]),
        "ACHILLES_LIVEKIT_API_SECRET",
    );
    assert_rejects(
        &with(
            &LIVEKIT,
            &[("ACHILLES_LIVEKIT_PUBLIC_URL", "https://meet.example.test")],
        ),
        "ACHILLES_LIVEKIT_PUBLIC_URL",
    );
    assert_rejects(
        &with(&LIVEKIT, &[("ACHILLES_MEDIA_PLANE", "janus")]),
        "ACHILLES_MEDIA_PLANE",
    );
}

#[test]
fn noop_is_allowed_only_in_development_and_test() {
    for env in ["development", "test"] {
        let media = load(&[("ACHILLES_ENV", env), ("ACHILLES_MEDIA_PLANE", "noop")])
            .unwrap()
            .media
            .expect("noop media plane");
        assert_eq!(media.mode, MediaPlaneMode::Noop);
        assert!(media.keys.is_none());
    }
    for env in ["staging", "production"] {
        assert_rejects(
            &[("ACHILLES_ENV", env), ("ACHILLES_MEDIA_PLANE", "noop")],
            "ACHILLES_MEDIA_PLANE",
        );
    }
    // Unset ACHILLES_ENV is production.
    assert_rejects(&[("ACHILLES_MEDIA_PLANE", "noop")], "ACHILLES_MEDIA_PLANE");
}

#[test]
fn noop_takes_optional_keys_for_tokens_and_webhooks() {
    let media = load(&[
        ("ACHILLES_ENV", "test"),
        ("ACHILLES_MEDIA_PLANE", "noop"),
        ("ACHILLES_LIVEKIT_API_KEY", "contract-livekit-key"),
        ("ACHILLES_LIVEKIT_API_SECRET", SECRET),
    ])
    .unwrap()
    .media
    .unwrap();
    assert_eq!(media.mode, MediaPlaneMode::Noop);
    assert_eq!(media.keys.unwrap().api_key, "contract-livekit-key");

    assert_rejects(
        &[
            ("ACHILLES_ENV", "test"),
            ("ACHILLES_MEDIA_PLANE", "noop"),
            ("ACHILLES_LIVEKIT_API_KEY", "contract-livekit-key"),
        ],
        "ACHILLES_LIVEKIT_API_SECRET",
    );
}

#[test]
fn debug_output_never_shows_the_secret() {
    let config = load(&LIVEKIT).unwrap();
    let text = format!("{config:?}");
    assert!(!text.contains(SECRET), "{text}");
}
