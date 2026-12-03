#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for the W1-2 binary: the pre-hijacking boot guard, the `migrate` subcommand and
//! the single error prefix (plan behaviours 2, 32 to 34 and 37). The `#[ignore]`d test needs
//! `TEST_DATABASE_URL`; `scripts/contract.sh` runs it. Written by the lead before the build; do not
//! edit to make them pass.

use std::net::TcpListener;
use std::process::{Command, Output, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");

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

fn unreachable_db() -> Vec<(&'static str, String)> {
    vec![
        (
            "DATABASE_URL",
            format!("postgres://u:s3cret-pw@127.0.0.1:{}/db", closed_port()),
        ),
        ("ACHILLES_DB_ACQUIRE_TIMEOUT_MS", "300".to_owned()),
    ]
}

#[test]
fn open_signup_without_verification_refuses_to_boot() {
    let mut envs = unreachable_db();
    envs.push(("ACHILLES_AUTH_SIGNUP_MODE", "open".to_owned()));
    let output = run(&[], &envs);
    assert_eq!(output.status.code(), Some(1));
    let stderr = text(&output.stderr);
    assert!(stderr.contains("ACHILLES_AUTH_SIGNUP_MODE"), "{stderr}");
    assert_eq!(stderr.trim_end().lines().count(), 1, "one line: {stderr}");
    assert!(output.stdout.is_empty(), "nothing on stdout");
}

#[test]
fn a_start_failure_prints_one_prefix() {
    let output = run(
        &[],
        &[(
            "DATABASE_URL",
            "postgres://u:s3cret-pw@127.0.0.1:notaport/db".to_owned(),
        )],
    );
    assert_eq!(output.status.code(), Some(1));
    let stderr = text(&output.stderr);
    assert!(
        !stderr.contains("server error: configuration error"),
        "doubled prefix: {stderr}"
    );
    assert_eq!(stderr.matches("error:").count(), 1, "one prefix: {stderr}");
}

#[test]
fn migrate_with_extra_arguments_is_wrong_usage() {
    let output = run(&["migrate", "extra"], &unreachable_db());
    assert_eq!(output.status.code(), Some(2));
    let stderr = text(&output.stderr);
    assert!(
        stderr.contains("usage: achilles-server [openapi|migrate]"),
        "{stderr}"
    );
}

#[test]
fn unknown_subcommand_usage_names_migrate() {
    let output = run(&["nope"], &unreachable_db());
    assert_eq!(output.status.code(), Some(2));
    assert!(
        text(&output.stderr).contains("usage: achilles-server [openapi|migrate]"),
        "{}",
        text(&output.stderr)
    );
}

#[test]
fn migrate_against_an_unreachable_database_exits_1() {
    let output = run(&["migrate"], &unreachable_db());
    assert_eq!(output.status.code(), Some(1));
    let stderr = text(&output.stderr);
    assert!(
        stderr
            .lines()
            .any(|line| line.starts_with("migrate error: ")),
        "{stderr}"
    );
    assert!(!stderr.contains("s3cret-pw"), "{stderr}");
    assert!(output.stdout.is_empty(), "subcommands log to stderr");
}

#[test]
fn migrate_with_a_bad_config_exits_1_naming_the_variable() {
    let output = run(&["migrate"], &[]);
    assert_eq!(output.status.code(), Some(1));
    assert!(
        text(&output.stderr).contains("DATABASE_URL"),
        "{}",
        text(&output.stderr)
    );
}

#[test]
#[ignore = "needs TEST_DATABASE_URL; scripts/contract.sh runs it"]
fn migrate_applies_then_is_a_no_op() {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
    let envs = [("DATABASE_URL", url)];
    let first = run(&["migrate"], &envs);
    assert_eq!(first.status.code(), Some(0), "{}", text(&first.stderr));
    let second = run(&["migrate"], &envs);
    assert_eq!(second.status.code(), Some(0), "{}", text(&second.stderr));
    assert!(second.stdout.is_empty(), "subcommands log to stderr");
    let stderr = text(&second.stderr);
    let applied = stderr
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find(|line| line["msg"] == "migrations applied")
        .unwrap_or_else(|| panic!("no 'migrations applied' line: {stderr}"));
    assert_eq!(applied["count"], 0, "{applied}");
}
