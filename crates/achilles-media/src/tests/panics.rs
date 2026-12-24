//! A panic on the engine thread ends the process.
//!
//! Each test starts this test binary once more as a child process, lets the child's engine
//! thread panic, and looks at how the child ended and what it logged.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

use std::process::{Command, Output};
use std::time::Duration;

use crabkit_proto as pb;
use pb::signal_request::Message as Req;

use super::{ROOM, join_params, listening_config, started};
use crate::fault::{Fault, SECRET_IN_THE_MESSAGE};
use crate::{PANIC_EXIT_CODE, Started};

/// Set for the child, with the place where it shall panic.
const CHILD: &str = "ACHILLES_MEDIA_PANIC_IN";
/// The child ends with this if its engine thread did not end the process.
const SURVIVED: i32 = 3;

#[derive(Clone, Copy)]
enum Place {
    Command,
    ReceiveLoop,
    ParticipantTask,
}

impl Place {
    fn name(self) -> &'static str {
        match self {
            Self::Command => "command",
            Self::ReceiveLoop => "receive-loop",
            Self::ParticipantTask => "participant-task",
        }
    }
}

/// What the child logged about the panic: file, line and column.
struct Report {
    file: String,
    line: usize,
}

/// In the parent: runs `test` again as a child and returns what it reported. In the child:
/// panics on the engine thread at `place` and never returns.
fn panic_in_a_child(test: &str, place: Place) -> Report {
    if std::env::var(CHILD).is_ok_and(|asked| asked == place.name()) {
        child(place);
    }
    let path = format!("{}::{test}", module_path!().split_once("::").unwrap().1);
    let child = Command::new(std::env::current_exe().unwrap())
        .args([path.as_str(), "--exact", "--nocapture", "--test-threads=1"])
        .env(CHILD, place.name())
        .output()
        .unwrap();
    report_of(&child)
}

fn report_of(child: &Output) -> Report {
    let (out, err) = (
        String::from_utf8_lossy(&child.stdout),
        String::from_utf8_lossy(&child.stderr),
    );
    let all = format!("{out}\n{err}");
    assert_eq!(
        child.status.code(),
        Some(PANIC_EXIT_CODE),
        "the child's output:\n{all}"
    );
    let lines: Vec<&str> = all
        .lines()
        .filter(|line| line.contains("media engine panicked"))
        .collect();
    let [line] = lines.as_slice() else {
        panic!("one log line about the panic:\n{all}")
    };
    assert!(
        !all.contains(SECRET_IN_THE_MESSAGE),
        "the text of the panic is not logged:\n{all}"
    );
    assert!(
        !all.contains("panicked at"),
        "no other report of the panic:\n{all}"
    );
    let field = |name: &str| {
        let (_, value) = line.split_once(&format!("{name}=")).expect("the field");
        value
            .split_whitespace()
            .next()
            .unwrap()
            .trim_matches('"')
            .to_owned()
    };
    Report {
        file: field("file"),
        line: field("line").parse().unwrap(),
    }
}

fn child(place: Place) -> ! {
    tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(std::io::stderr)
        .init();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let Started {
            handle,
            events: _events,
            thread: _thread,
        } = started(listening_config());
        let session = handle.join(join_params(ROOM, "maya")).await.unwrap();
        match place {
            Place::Command => drop(handle.fault(Fault::Command).await),
            Place::ReceiveLoop => drop(handle.fault(Fault::ReceiveLoop).await),
            Place::ParticipantTask => {
                handle.fault(Fault::SessionTask(session.id)).await.unwrap();
                // The answer to a ping is the next message her task has to hand over.
                let ping = pb::SignalRequest {
                    message: Some(Req::Ping(1)),
                };
                drop(handle.signal(session.id, ping).await);
            }
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
    });
    std::process::exit(SURVIVED)
}

#[test]
fn a_panic_in_a_command_ends_the_process() {
    let report = panic_in_a_child("a_panic_in_a_command_ends_the_process", Place::Command);
    assert!(report.file.ends_with("src/host.rs"), "{}", report.file);
}

#[test]
fn a_panic_in_a_participant_task_ends_the_process() {
    let report = panic_in_a_child(
        "a_panic_in_a_participant_task_ends_the_process",
        Place::ParticipantTask,
    );
    assert!(report.file.ends_with("src/session.rs"), "{}", report.file);
}

/// The receive loop is a task of the copied engine, not one this crate spawned. The test leaves
/// the engine borrowed and sends it a packet, so the loop panics on its own line.
#[test]
fn a_panic_in_the_receive_loop_ends_the_process() {
    let report = panic_in_a_child(
        "a_panic_in_the_receive_loop_ends_the_process",
        Place::ReceiveLoop,
    );
    assert!(
        report.file.ends_with("crates/rtc/src/lib.rs"),
        "{}",
        report.file
    );
    let source = include_str!("../../../../vendor/crabkit/crates/rtc/src/lib.rs");
    let line = source.lines().nth(report.line - 1).unwrap();
    assert!(
        line.contains("on_datagram"),
        "line {} is the receive loop: {line}",
        report.line
    );
}
