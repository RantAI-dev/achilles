#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for `achilles-server seed-dev <path>` that need no database (W1-4a): the
//! `ACHILLES_ENV=development` guard and the argument checks. The database behaviour is in
//! `tests/contract/seed-dev.contract.test.ts`. Written by the lead before the build; do not edit
//! to make them pass.

use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");

fn fixtures_dir() -> String {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../apps/web/src/demo/fixtures");
    dir.to_str().unwrap().to_owned()
}

fn closed_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn run(args: &[&str], envs: &[(&str, String)]) -> Output {
    let mut command = Command::new(BIN);
    command.env_clear().args(args);
    for (key, value) in envs {
        command.env(key, value);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .unwrap()
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap()
}

/// A database that refuses connections, with a password that must never be printed. A refusal
/// that mentions the database or takes the connect timeout means the guard ran too late.
fn unreachable_db() -> Vec<(&'static str, String)> {
    vec![
        (
            "DATABASE_URL",
            format!("postgres://u:s3cret-pw@127.0.0.1:{}/db", closed_port()),
        ),
        ("ACHILLES_DB_ACQUIRE_TIMEOUT_MS", "300".to_owned()),
    ]
}

fn assert_refused(output: &Output, label: &str) {
    assert_eq!(
        output.status.code(),
        Some(1),
        "{label}: {}",
        text(&output.stderr)
    );
    assert!(output.stdout.is_empty(), "{label}: nothing on stdout");
    let stderr = text(&output.stderr);
    let lines: Vec<&str> = stderr.trim_end().lines().collect();
    assert_eq!(lines.len(), 1, "{label}: one line: {stderr}");
    assert!(
        lines[0].starts_with("seed-dev error: "),
        "{label}: prefix: {stderr}"
    );
    assert!(
        lines[0].contains("ACHILLES_ENV"),
        "{label}: names the variable: {stderr}"
    );
    assert!(
        !stderr.contains("s3cret-pw"),
        "{label}: never echoes the URL"
    );
    assert!(
        !stderr.to_lowercase().contains("database"),
        "{label}: refused before touching the database: {stderr}"
    );
}

#[test]
fn refuses_unless_achilles_env_is_exactly_development() {
    let dir = fixtures_dir();
    let cases: [(&str, Option<&str>); 7] = [
        ("unset", None),
        ("empty", Some("")),
        ("production", Some("production")),
        ("staging", Some("staging")),
        ("capitalised", Some("Development")),
        ("padded", Some(" development")),
        ("short", Some("dev")),
    ];
    for (label, value) in cases {
        let mut envs = unreachable_db();
        if let Some(value) = value {
            envs.push(("ACHILLES_ENV", value.to_owned()));
        }
        let output = run(&["seed-dev", &dir], &envs);
        assert_refused(&output, label);
    }
}

#[test]
fn refuses_before_reading_the_fixtures_or_the_config() {
    // A missing path and a broken DATABASE_URL still produce the ACHILLES_ENV refusal.
    let output = run(
        &["seed-dev", "/nonexistent/fixtures"],
        &[
            ("DATABASE_URL", "not a url s3cret-pw".to_owned()),
            ("ACHILLES_ENV", "production".to_owned()),
        ],
    );
    assert_refused(&output, "production with bad config");
    assert!(!text(&output.stderr).contains("/nonexistent"));
}

#[test]
fn bad_arguments_print_usage_and_exit_2() {
    let envs = vec![("ACHILLES_ENV", "development".to_owned())];
    for args in [
        &["seed-dev"][..],
        &["seed-dev", "a", "b"],
        &["seed-dev", "--path"],
    ] {
        let output = run(args, &envs);
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        assert!(text(&output.stderr).contains("seed-dev <path>"), "{args:?}");
    }
}

#[test]
fn development_with_an_unreachable_database_fails_without_echoing_secrets() {
    let mut envs = unreachable_db();
    envs.push(("ACHILLES_ENV", "development".to_owned()));
    let output = run(&["seed-dev", &fixtures_dir()], &envs);
    assert_eq!(output.status.code(), Some(1), "{}", text(&output.stderr));
    assert!(output.stdout.is_empty());
    let stderr = text(&output.stderr);
    assert!(!stderr.contains("s3cret-pw"), "{stderr}");
    assert!(
        stderr.lines().any(|l| l.starts_with("seed-dev error: ")),
        "{stderr}"
    );
}
