#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The `migrate` subcommand against a real PostgreSQL (plan behaviour 33). Needs
//! `--features pg-tests` and `TEST_DATABASE_URL`; `scripts/contract.sh` runs it.
//! Written by the lead before the build; do not edit to make a test pass.

use std::process::{Command, Output, Stdio};

#[path = "postgres/contact_hooks.rs"]
mod contact_hooks;

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");

fn migrate(url: &str) -> Output {
    Command::new(BIN)
        .env_clear()
        .env("DATABASE_URL", url)
        .arg("migrate")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .unwrap()
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap()
}

#[test]
fn migrate_applies_then_is_a_no_op() {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
    let first = migrate(&url);
    assert_eq!(first.status.code(), Some(0), "{}", text(&first.stderr));
    let second = migrate(&url);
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
