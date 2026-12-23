#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W1-5 S3 and blob configuration (plan behaviour 15). Written by the lead
//! before the build; do not edit to make them pass.

use std::collections::HashMap;
use std::time::Duration;

use achilles_core::config::{Config, ConfigError};

const URL: &str = "postgres://achilles:s3cret-pw@localhost:5432/achilles";
const SECRET: &str = "very-secret-key-value";

const REQUIRED: [(&str, &str); 4] = [
    ("ACHILLES_S3_ENDPOINT", "http://seaweedfs:8333"),
    ("ACHILLES_S3_BUCKET", "achilles-local"),
    ("ACHILLES_S3_ACCESS_KEY_ID", "local-access-key"),
    ("ACHILLES_S3_SECRET_ACCESS_KEY", SECRET),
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

/// The four required variables plus `extra`, where `extra` overrides a required one.
fn with_required<'a>(extra: &[(&'a str, &'a str)]) -> Vec<(&'a str, &'a str)> {
    let mut pairs: Vec<(&str, &str)> = REQUIRED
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
fn without_s3_variables_the_server_still_boots_with_blobs_off() {
    let config = load(&[]).unwrap();
    assert!(config.s3.is_none());
}

#[test]
fn the_four_required_variables_give_the_documented_defaults() {
    let s3 = load(&REQUIRED).unwrap().s3.expect("s3 configured");
    assert_eq!(s3.endpoint, "http://seaweedfs:8333");
    assert_eq!(s3.public_endpoint, "http://seaweedfs:8333");
    assert_eq!(s3.bucket, "achilles-local");
    assert_eq!(s3.region, "us-east-1");
    assert_eq!(s3.access_key_id, "local-access-key");
    assert_eq!(s3.secret_access_key, SECRET);
    assert_eq!(s3.timeout, Duration::from_millis(30_000));
    assert_eq!(s3.upload_ttl, Duration::from_secs(900));
    assert_eq!(s3.download_ttl, Duration::from_secs(300));
    assert_eq!(s3.max_size_bytes, 26_214_400);
}

#[test]
fn every_optional_variable_is_read() {
    let s3 = load(&with_required(&[
        ("ACHILLES_S3_PUBLIC_ENDPOINT", "https://files.example.com"),
        ("ACHILLES_S3_REGION", "ap-southeast-3"),
        ("ACHILLES_S3_TIMEOUT_MS", "500"),
        ("ACHILLES_BLOB_UPLOAD_TTL_SECONDS", "3600"),
        ("ACHILLES_BLOB_DOWNLOAD_TTL_SECONDS", "30"),
        ("ACHILLES_BLOB_MAX_SIZE_BYTES", "104857600"),
    ]))
    .unwrap()
    .s3
    .unwrap();
    assert_eq!(s3.public_endpoint, "https://files.example.com");
    assert_eq!(s3.region, "ap-southeast-3");
    assert_eq!(s3.timeout, Duration::from_millis(500));
    assert_eq!(s3.upload_ttl, Duration::from_secs(3600));
    assert_eq!(s3.download_ttl, Duration::from_secs(30));
    assert_eq!(s3.max_size_bytes, 104_857_600);
}

#[test]
fn a_partial_set_names_the_first_missing_variable() {
    for (index, (missing, _)) in REQUIRED.iter().enumerate() {
        let pairs: Vec<(&str, &str)> = REQUIRED
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != index)
            .map(|(_, pair)| *pair)
            .collect();
        assert_rejects(&pairs, missing);
    }
    // Only the secret set: the endpoint is the first missing one.
    assert_rejects(
        &[("ACHILLES_S3_SECRET_ACCESS_KEY", SECRET)],
        "ACHILLES_S3_ENDPOINT",
    );
}

#[test]
fn an_optional_variable_without_the_required_four_is_rejected() {
    for (name, value) in [
        ("ACHILLES_S3_PUBLIC_ENDPOINT", "http://localhost:8333"),
        ("ACHILLES_S3_REGION", "us-east-1"),
        ("ACHILLES_S3_TIMEOUT_MS", "1000"),
        ("ACHILLES_BLOB_UPLOAD_TTL_SECONDS", "900"),
        ("ACHILLES_BLOB_DOWNLOAD_TTL_SECONDS", "300"),
        ("ACHILLES_BLOB_MAX_SIZE_BYTES", "1024"),
    ] {
        assert_rejects(&[(name, value)], name);
    }
}

#[test]
fn ranges_include_both_ends_and_reject_outside() {
    let cases: [(&str, &str, &str, &str, &str); 4] = [
        ("ACHILLES_S3_TIMEOUT_MS", "500", "120000", "499", "120001"),
        (
            "ACHILLES_BLOB_UPLOAD_TTL_SECONDS",
            "60",
            "3600",
            "59",
            "3601",
        ),
        (
            "ACHILLES_BLOB_DOWNLOAD_TTL_SECONDS",
            "30",
            "3600",
            "29",
            "3601",
        ),
        (
            "ACHILLES_BLOB_MAX_SIZE_BYTES",
            "1",
            "104857600",
            "0",
            "104857601",
        ),
    ];
    for (name, low, high, below, above) in cases {
        assert!(load(&with_required(&[(name, low)])).is_ok(), "{name}={low}");
        assert!(
            load(&with_required(&[(name, high)])).is_ok(),
            "{name}={high}"
        );
        assert_rejects(&with_required(&[(name, below)]), name);
        assert_rejects(&with_required(&[(name, above)]), name);
        assert_rejects(&with_required(&[(name, "ten")]), name);
        assert_rejects(&with_required(&[(name, "-1")]), name);
    }
}

#[test]
fn endpoints_are_origins_with_default_ports_stripped() {
    for (raw, expected) in [
        ("http://seaweedfs:8333", "http://seaweedfs:8333"),
        ("HTTP://S3.Example.com", "http://s3.example.com"),
        ("http://s3.example.com:80", "http://s3.example.com"),
        ("https://s3.example.com:443", "https://s3.example.com"),
        ("https://s3.example.com:8443", "https://s3.example.com:8443"),
        ("http://[::1]:8333", "http://[::1]:8333"),
    ] {
        let s3 = load(&with_required(&[
            ("ACHILLES_S3_ENDPOINT", raw),
            ("ACHILLES_S3_PUBLIC_ENDPOINT", raw),
        ]))
        .unwrap_or_else(|err| panic!("{raw}: {err}"))
        .s3
        .unwrap();
        assert_eq!(s3.endpoint, expected, "{raw}");
        assert_eq!(s3.public_endpoint, expected, "{raw}");
    }
    for name in ["ACHILLES_S3_ENDPOINT", "ACHILLES_S3_PUBLIC_ENDPOINT"] {
        for bad in [
            "seaweedfs:8333",
            "ftp://s3.example.com",
            "http://s3.example.com/prefix",
            "http://s3.example.com/",
            "http://user:pw@s3.example.com",
            "http://s3.example.com?x=1",
            "http://s3.example.com#f",
            "http://s3.example .com",
            "http://s3.example.com:0",
            "http://s3.example.com:70000",
        ] {
            assert_rejects(&with_required(&[(name, bad)]), name);
        }
    }
}

#[test]
fn the_public_endpoint_may_not_be_the_web_origin() {
    assert_rejects(
        &with_required(&[
            ("ACHILLES_WEB_ORIGIN", "https://app.example.com"),
            ("ACHILLES_S3_PUBLIC_ENDPOINT", "https://app.example.com"),
        ]),
        "ACHILLES_S3_PUBLIC_ENDPOINT",
    );
    // The default web origin counts too: an endpoint left to default to it is rejected.
    assert_rejects(
        &with_required(&[("ACHILLES_S3_ENDPOINT", "http://localhost:5173")]),
        "ACHILLES_S3_PUBLIC_ENDPOINT",
    );
    // Default ports are compared stripped, on both sides.
    assert_rejects(
        &with_required(&[
            ("ACHILLES_WEB_ORIGIN", "https://app.example.com:443"),
            ("ACHILLES_S3_PUBLIC_ENDPOINT", "https://app.example.com"),
        ]),
        "ACHILLES_S3_PUBLIC_ENDPOINT",
    );
    assert_rejects(
        &with_required(&[
            ("ACHILLES_WEB_ORIGIN", "http://app.example.com"),
            ("ACHILLES_S3_PUBLIC_ENDPOINT", "http://app.example.com:80"),
        ]),
        "ACHILLES_S3_PUBLIC_ENDPOINT",
    );
    // A credentialed CORS origin is an app origin too.
    assert_rejects(
        &with_required(&[
            (
                "ACHILLES_CORS_ALLOWED_ORIGINS",
                "https://admin.example.com, https://files.example.com",
            ),
            ("ACHILLES_S3_PUBLIC_ENDPOINT", "https://files.example.com"),
        ]),
        "ACHILLES_S3_PUBLIC_ENDPOINT",
    );
    // Another port on the same host is another origin.
    assert!(
        load(&with_required(&[
            ("ACHILLES_WEB_ORIGIN", "http://localhost:5173"),
            ("ACHILLES_S3_PUBLIC_ENDPOINT", "http://localhost:8333"),
        ]))
        .is_ok()
    );
}

#[test]
fn bucket_region_and_keys_are_checked() {
    for bad in [
        "ab",
        "Upper-Case",
        "-leading",
        "trailing-",
        "has_underscore",
        "has/slash",
    ] {
        assert_rejects(
            &with_required(&[("ACHILLES_S3_BUCKET", bad)]),
            "ACHILLES_S3_BUCKET",
        );
    }
    let long_bucket = "a".repeat(64);
    assert_rejects(
        &with_required(&[("ACHILLES_S3_BUCKET", long_bucket.as_str())]),
        "ACHILLES_S3_BUCKET",
    );
    assert!(load(&with_required(&[("ACHILLES_S3_BUCKET", "abc")])).is_ok());
    assert!(load(&with_required(&[("ACHILLES_S3_BUCKET", "my.bucket-1")])).is_ok());

    for bad in ["US-EAST-1", "us east 1", "us/east"] {
        assert_rejects(
            &with_required(&[("ACHILLES_S3_REGION", bad)]),
            "ACHILLES_S3_REGION",
        );
    }

    for name in ["ACHILLES_S3_ACCESS_KEY_ID", "ACHILLES_S3_SECRET_ACCESS_KEY"] {
        for bad in ["has space", "tab\there", "nul\0", "caf\u{e9}"] {
            assert_rejects(&with_required(&[(name, bad)]), name);
        }
    }
}

#[test]
fn debug_output_hides_the_keys() {
    let config = load(&REQUIRED).unwrap();
    let shown = format!("{config:?}");
    assert!(!shown.contains(SECRET), "{shown}");
    assert!(!shown.contains("local-access-key"), "{shown}");
    assert!(shown.contains("achilles-local"), "{shown}");
}

#[test]
fn large_file_settings_come_with_s3_and_default() {
    assert!(load(&[]).unwrap().large_files.is_none());
    let large = load(&REQUIRED).unwrap().large_files.expect("s3 configured");
    assert_eq!(large.multipart_max_size_bytes, 1_073_741_824);
    assert_eq!(large.media_download_ttl, Duration::from_secs(300));
    let large = load(&with_required(&[
        ("ACHILLES_BLOB_MULTIPART_MAX_SIZE_BYTES", "33554432"),
        ("ACHILLES_BLOB_MEDIA_DOWNLOAD_TTL_SECONDS", "600"),
    ]))
    .unwrap()
    .large_files
    .unwrap();
    assert_eq!(large.multipart_max_size_bytes, 33_554_432);
    assert_eq!(large.media_download_ttl, Duration::from_secs(600));
}

#[test]
fn large_file_settings_without_the_required_four_are_rejected() {
    for (name, value) in [
        ("ACHILLES_BLOB_MULTIPART_MAX_SIZE_BYTES", "33554432"),
        ("ACHILLES_BLOB_MEDIA_DOWNLOAD_TTL_SECONDS", "600"),
    ] {
        assert_rejects(&[(name, value)], name);
    }
}

#[test]
fn large_file_ranges_include_both_ends_and_reject_outside() {
    let cases: [(&str, &str, &str, &str, &str); 2] = [
        (
            "ACHILLES_BLOB_MULTIPART_MAX_SIZE_BYTES",
            "16777216",
            "4294967296",
            "16777215",
            "4294967297",
        ),
        (
            "ACHILLES_BLOB_MEDIA_DOWNLOAD_TTL_SECONDS",
            "30",
            "900",
            "29",
            "901",
        ),
    ];
    for (name, low, high, below, above) in cases {
        assert!(load(&with_required(&[(name, low)])).is_ok(), "{name}={low}");
        assert!(
            load(&with_required(&[(name, high)])).is_ok(),
            "{name}={high}"
        );
        assert_rejects(&with_required(&[(name, below)]), name);
        assert_rejects(&with_required(&[(name, above)]), name);
        assert_rejects(&with_required(&[(name, "ten")]), name);
    }
}
