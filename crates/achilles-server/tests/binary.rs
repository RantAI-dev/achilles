#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for the W1-1 binary (plan behaviours 15 and 16). They start the real
//! `achilles-server` with a database URL where nothing listens, so no PostgreSQL is needed.
//! Written before the build; do not edit to make them pass.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn server(envs: &[(&str, String)]) -> Command {
    let mut command = Command::new(BIN);
    command.env_clear();
    for (key, value) in envs {
        command.env(key, value);
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    command
}

fn http_get(port: u16, path: &str) -> Option<String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    let request = format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).ok()?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply).ok()?;
    Some(reply)
}

fn wait_until_serving(child: &mut Child, port: u16) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if let Some(reply) = http_get(port, "/health") {
            assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
            return;
        }
        if let Some(status) = child.try_wait().unwrap() {
            panic!("server exited early with {status}");
        }
        sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    panic!("server did not answer /health within 20 s");
}

#[test]
fn missing_database_url_exits_1_naming_it() {
    let output = server(&[]).output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains("DATABASE_URL"), "{stderr}");
    assert_eq!(stderr.trim_end().lines().count(), 1, "one line: {stderr}");
}

#[test]
fn invalid_port_exits_1_naming_it_without_the_value() {
    let output = server(&[
        ("DATABASE_URL", "postgres://u:p@127.0.0.1:1/db".to_owned()),
        ("PORT", "eighty".to_owned()),
    ])
    .output()
    .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains("PORT"), "{stderr}");
    assert!(!stderr.contains("eighty"), "{stderr}");
}

#[test]
fn unparseable_database_url_exits_1_naming_it_without_the_value() {
    let output = server(&[(
        "DATABASE_URL",
        "postgres://u:s3cret-pw@127.0.0.1:notaport/db".to_owned(),
    )])
    .output()
    .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains("DATABASE_URL"), "{stderr}");
    assert!(!stderr.contains("s3cret-pw"), "{stderr}");
    assert!(!stderr.contains("notaport"), "{stderr}");
    assert_eq!(stderr.trim_end().lines().count(), 1, "one line: {stderr}");
}

#[test]
fn boots_without_postgres_reports_503_and_exits_0_on_sigterm() {
    let port = free_port();
    let db_port = free_port();
    let mut child = server(&[
        (
            "DATABASE_URL",
            format!("postgres://u:s3cret-pw@127.0.0.1:{db_port}/db"),
        ),
        ("ACHILLES_HOST", "127.0.0.1".to_owned()),
        ("PORT", port.to_string()),
        ("ACHILLES_DB_ACQUIRE_TIMEOUT_MS", "300".to_owned()),
        ("ACHILLES_READY_TIMEOUT_MS", "500".to_owned()),
    ])
    .spawn()
    .unwrap();
    wait_until_serving(&mut child, port);

    let ready = http_get(port, "/ready").unwrap();
    assert!(ready.starts_with("HTTP/1.1 503"), "{ready}");
    assert!(
        ready.contains(r#"{"status":"degraded","checks":{"postgres":"failed"}}"#),
        "{ready}"
    );

    let killed = Command::new("kill")
        .arg("-TERM")
        .arg(child.id().to_string())
        .status()
        .unwrap();
    assert!(killed.success());
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("server did not exit within 10 s of SIGTERM");
        }
        sleep(Duration::from_millis(50));
    };
    assert_eq!(status.code(), Some(0), "exit after SIGTERM");

    let mut stdout = String::new();
    child
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut stdout)
        .unwrap();
    assert!(
        stdout.contains("\"msg\":\"server started\""),
        "the server logs its start on stdout: {stdout}"
    );
    assert!(
        !stdout.contains("s3cret-pw"),
        "the database password never reaches the log"
    );
    for line in stdout.lines().filter(|l| !l.trim().is_empty()) {
        assert!(
            line.starts_with("{\"ts\":"),
            "every stdout line is a JSON log line: {line}"
        );
    }
}
