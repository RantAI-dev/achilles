#![cfg(target_os = "linux")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The child runner, with a shell script as the program.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use achilles_office::{ChildLimits, OfficeError, OfficeSemaphore, OfficeWorker};

const PROGRAM: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/worker-program.sh"
);
const MIB: u64 = 1 << 20;

const LIMITS: ChildLimits = ChildLimits {
    wall: Duration::from_secs(20),
    heap_bytes: 64 * MIB,
    output_bytes: 32 * MIB,
};

async fn run_with(
    task: &str,
    args: &[&str],
    input: Vec<u8>,
    limits: ChildLimits,
) -> Result<Vec<u8>, OfficeError> {
    OfficeWorker::with_program(PROGRAM)
        .run((), task, args, input, limits)
        .await
}

async fn run(task: &str, args: &[&str]) -> Result<Vec<u8>, OfficeError> {
    run_with(task, args, Vec::new(), LIMITS).await
}

/// The `key=value` lines a task printed.
async fn pairs(task: &str, limits: ChildLimits) -> HashMap<String, String> {
    let output = run_with(task, &[], Vec::new(), limits).await.unwrap();
    String::from_utf8(output)
        .unwrap()
        .lines()
        .filter_map(|line| line.split_once('='))
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect()
}

/// The processes whose command line holds `marker`.
fn processes_with(marker: &str) -> Vec<u32> {
    std::fs::read_dir("/proc")
        .unwrap()
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse::<u32>().ok())
        .filter(|pid| {
            std::fs::read(format!("/proc/{pid}/cmdline"))
                .is_ok_and(|line| String::from_utf8_lossy(&line).contains(marker))
        })
        .collect()
}

async fn started(marker: &str) -> u32 {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(&pid) = processes_with(marker).first() {
            return pid;
        }
        assert!(Instant::now() < deadline, "the child never started");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// A marker no other test or run has.
fn marker(name: &str) -> String {
    format!("marker-{name}-{}", std::process::id())
}

#[tokio::test]
async fn the_shell_sets_every_limit() {
    let limits = ChildLimits {
        wall: Duration::from_millis(6_500),
        ..LIMITS
    };
    let set = pairs("limits", limits).await;

    // Wall time, rounded up, and 5.
    assert_eq!(set["cpu"], "12");
    assert_eq!(set["cpuHard"], "13");
    // The heap, the calculation's stack and the program, in KiB.
    assert_eq!(set["addressSpace"], ((64 + 256 + 128) * 1024).to_string());
    for key in ["core", "coreHard", "fileSize", "fileSizeHard"] {
        assert_eq!(set[key], "0", "{key}");
    }
    assert_eq!(set["oomScoreAdj"], "1000");
}

#[tokio::test]
async fn the_child_sees_nothing_of_the_server() {
    // Cargo gives this test process variables of its own.
    assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some());

    let seen = pairs("surroundings", LIMITS).await;

    let mut names: Vec<&str> = seen.keys().map(String::as_str).collect();
    names.sort_unstable();
    // `PWD` is the shell's own.
    assert_eq!(
        names,
        ["MALLOC_ARENA_MAX", "PWD", "cwd", "stderr", "stdout"]
    );
    assert_eq!(seen["MALLOC_ARENA_MAX"], "1");
    assert_eq!(seen["cwd"], "/");
    assert_eq!(seen["stdout"], "/dev/null");
    assert_eq!(seen["stderr"], "/dev/null");
}

#[tokio::test]
async fn only_what_is_written_to_the_result_descriptor_is_the_result() {
    assert_eq!(run("noise", &[]).await, Ok(b"result".to_vec()));
}

#[tokio::test]
async fn both_pipes_carry_much_data_at_once() {
    let input: Vec<u8> = (0..20 * MIB).map(|i| (i % 251) as u8).collect();

    let output = run_with("echo", &[], input.clone(), LIMITS).await.unwrap();

    assert!(output == input, "{} bytes came back", output.len());
}

#[tokio::test]
async fn a_child_that_does_not_read_its_input_is_no_error() {
    let input = vec![0; (8 * MIB) as usize];

    assert_eq!(
        run_with("deaf", &[], input, LIMITS).await,
        Ok(b"done".to_vec())
    );
}

#[tokio::test]
async fn an_answer_at_the_limit_passes_and_one_byte_more_does_not() {
    let limits = ChildLimits {
        output_bytes: MIB,
        ..LIMITS
    };
    let zeros = |length: u64| async move {
        run_with("zeros", &[&length.to_string()], Vec::new(), limits)
            .await
            .map(|output| output.len() as u64)
    };

    assert_eq!(zeros(MIB).await, Ok(MIB));
    assert_eq!(zeros(MIB + 1).await, Err(OfficeError::PayloadTooLarge));
    assert_eq!(
        run_with("flood", &[], Vec::new(), limits).await,
        Err(OfficeError::PayloadTooLarge)
    );
}

#[tokio::test]
async fn a_wall_time_past_the_end_of_the_clock_still_runs_the_child() {
    let limits = ChildLimits {
        wall: Duration::MAX,
        ..LIMITS
    };

    let result = run_with("noise", &[], Vec::new(), limits).await;

    assert_eq!(result, Ok(b"result".to_vec()));
}

#[tokio::test]
async fn a_shared_input_is_still_the_callers_after_the_run() {
    let input = Arc::new(b"a file".to_vec());

    let output = OfficeWorker::with_program(PROGRAM)
        .run((), "echo", &[], Arc::clone(&input), LIMITS)
        .await;

    assert_eq!(output, Ok(b"a file".to_vec()));
    assert_eq!(input.as_slice(), b"a file");
    assert_eq!(Arc::strong_count(&input), 1);
}

#[tokio::test]
async fn a_child_over_its_time_is_killed() {
    let limits = ChildLimits {
        wall: Duration::from_millis(300),
        ..LIMITS
    };
    let marker = marker("time");
    let begun = Instant::now();

    let result = run_with("spin", &[&marker], Vec::new(), limits).await;

    assert_eq!(result, Err(OfficeError::PayloadTooLarge));
    assert!(begun.elapsed() >= limits.wall);
    // Well before the CPU limit of the child could have ended it.
    assert!(begun.elapsed() < Duration::from_secs(4));
    assert_eq!(processes_with(&marker), Vec::<u32>::new());
}

#[tokio::test]
async fn a_signal_says_why_the_child_ended() {
    for signal in ["ABRT", "XCPU"] {
        assert_eq!(
            run("signal", &[signal]).await,
            Err(OfficeError::PayloadTooLarge),
            "{signal}"
        );
    }
    assert_eq!(
        run("signal", &["KILL"]).await,
        Err(OfficeError::Overloaded {
            retry_after_secs: 10
        })
    );
    assert_eq!(
        run("signal", &["SEGV"]).await.unwrap_err().code(),
        "internal"
    );
}

#[tokio::test]
async fn each_exit_code_is_one_error() {
    for (code, error) in [
        (65, OfficeError::Invalid),
        (66, OfficeError::PayloadTooLarge),
        (67, OfficeError::UnsupportedMediaType),
        (68, OfficeError::UnsafeXml),
    ] {
        assert_eq!(achilles_office::exit_code(&error), code);
        assert_eq!(
            run("exit", &[&code.to_string()]).await,
            Err(error),
            "{code}"
        );
    }
    for code in [1, 2, 70, 71, 101, 127] {
        assert_eq!(
            run("exit", &[&code.to_string()]).await.unwrap_err().code(),
            "internal",
            "{code}"
        );
    }
    assert_eq!(run("exit", &["0"]).await, Ok(b"partial".to_vec()));
}

#[tokio::test]
async fn a_program_that_cannot_run_is_an_internal_error() {
    let worker = OfficeWorker::with_program("/nonexistent/program");

    let result = worker.run((), "echo", &[], Vec::new(), LIMITS).await;

    assert_eq!(result.unwrap_err().code(), "internal");
}

#[tokio::test]
async fn arguments_arrive_unchanged_and_run_nothing() {
    let args = [
        "it's \"quoted\"",
        "two  spaces ",
        "$(echo ran)",
        "`echo ran`",
        "a\nb",
        "; exit 3",
        "$HOME *",
        "",
        "-n",
    ];

    let output = run("args", &args).await.unwrap();

    let mut expected: Vec<u8> = Vec::new();
    for arg in args {
        expected.extend_from_slice(arg.as_bytes());
        expected.push(0);
    }
    assert_eq!(
        String::from_utf8(output).unwrap(),
        String::from_utf8(expected).unwrap()
    );
}

/// Set by the test below on the copy of itself that runs under a low hard limit.
const UNDER_A_LOW_LIMIT: &str = "OFFICE_WORKER_TEST_UNDER_A_LOW_LIMIT";

#[tokio::test]
async fn a_limit_that_cannot_be_set_keeps_the_program_from_running() {
    if std::env::var_os(UNDER_A_LOW_LIMIT).is_some() {
        // More CPU seconds than the hard limit allows.
        let limits = ChildLimits {
            wall: Duration::from_secs(2_000),
            ..LIMITS
        };
        let error = run_with("noise", &[], Vec::new(), limits)
            .await
            .unwrap_err();
        assert_eq!(error.code(), "internal");
        assert!(format!("{error}").contains("exit code 71"), "{error}");
        return;
    }
    let status = std::process::Command::new("/bin/sh")
        .args([
            "-c",
            "ulimit -S -t 1000 && ulimit -H -t 1000 && exec \"$@\"",
        ])
        .arg("sh")
        .arg(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "a_limit_that_cannot_be_set_keeps_the_program_from_running",
        ])
        .env(UNDER_A_LOW_LIMIT, "1")
        .output()
        .unwrap();

    let report = String::from_utf8_lossy(&status.stdout);
    assert!(status.status.success(), "{report}");
    assert!(report.contains("1 passed"), "{report}");
}

/// Set by the test below on the copy of itself that removes its own file.
const OWN_FILE_GONE: &str = "OFFICE_WORKER_TEST_OWN_FILE_GONE";

#[tokio::test]
async fn the_running_binary_still_runs_after_its_file_is_gone() {
    if std::env::var_os(OWN_FILE_GONE).is_some() {
        std::fs::remove_file(std::env::current_exe().unwrap()).unwrap();
        let worker = OfficeWorker::from_current_process().unwrap();
        // The test harness takes the arguments as name filters, runs nothing and ends with 0.
        let result = worker
            .run((), "no-such-test", &[], Vec::new(), LIMITS)
            .await;
        assert_eq!(result, Ok(Vec::new()));
        return;
    }
    // A second name of this binary: removing it stands for a deploy that replaces the file.
    let copy =
        Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("worker-gone-{}", std::process::id()));
    std::fs::hard_link(std::env::current_exe().unwrap(), &copy).unwrap();
    let status = std::process::Command::new(&copy)
        .args([
            "--exact",
            "the_running_binary_still_runs_after_its_file_is_gone",
        ])
        .env(OWN_FILE_GONE, "1")
        .output()
        .unwrap();

    let report = String::from_utf8_lossy(&status.stdout);
    assert!(status.status.success(), "{report}");
    assert!(report.contains("1 passed"), "{report}");
}

/// Tells, when it is dropped, whether the child's process still existed.
struct Held {
    child: Arc<OnceLock<u32>>,
    dropped: Option<tokio::sync::oneshot::Sender<bool>>,
}

impl Drop for Held {
    fn drop(&mut self) {
        // A process that is dead but not waited for still has its entry.
        let alive = self
            .child
            .get()
            .is_none_or(|pid| Path::new(&format!("/proc/{pid}")).exists());
        if let Some(dropped) = self.dropped.take() {
            let _ = dropped.send(alive);
        }
    }
}

#[tokio::test]
async fn a_caller_that_goes_away_leaves_no_child_and_only_then_the_hold_goes() {
    let marker = marker("caller");
    let child = Arc::new(OnceLock::new());
    let (dropped, mut told) = tokio::sync::oneshot::channel();
    let held = Held {
        child: Arc::clone(&child),
        dropped: Some(dropped),
    };
    let caller = tokio::spawn({
        let marker = marker.clone();
        async move {
            OfficeWorker::with_program(PROGRAM)
                .run(held, "spin", &[&marker], Vec::new(), LIMITS)
                .await
        }
    });
    child.set(started(&marker).await).unwrap();
    assert!(told.try_recv().is_err(), "held while the child runs");

    caller.abort();
    let alive = tokio::time::timeout(Duration::from_secs(5), told)
        .await
        .expect("the hold is dropped long before the child's time is over")
        .unwrap();

    assert!(
        !alive,
        "the hold was dropped while the child was still there"
    );
}

#[tokio::test]
async fn a_permit_goes_back_with_the_child_and_not_before() {
    let semaphore = OfficeSemaphore::with_wait_timeout(1, Duration::from_millis(50));
    let permit = semaphore.acquire().await.unwrap();
    let marker = marker("permit");
    let worker = OfficeWorker::with_program(PROGRAM);
    let limits = ChildLimits {
        wall: Duration::from_secs(1),
        ..LIMITS
    };
    let args = [marker.as_str()];
    let run = worker.run(permit, "spin", &args, Vec::new(), limits);
    let during = async {
        started(&marker).await;
        semaphore.active_permits()
    };

    let (result, held) = tokio::join!(run, during);

    assert_eq!(held, 1);
    assert_eq!(result, Err(OfficeError::PayloadTooLarge));
    assert_eq!(semaphore.active_permits(), 0);
}

#[test]
fn a_runtime_that_shuts_down_leaves_no_child_running() {
    let marker = marker("shutdown");
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let pid = runtime.block_on(async {
        let marker = marker.clone();
        let task_marker = marker.clone();
        tokio::spawn(async move {
            OfficeWorker::with_program(PROGRAM)
                .run((), "spin", &[&task_marker], Vec::new(), LIMITS)
                .await
        });
        started(&marker).await
    });

    drop(runtime);

    let deadline = Instant::now() + Duration::from_secs(3);
    // Dead but not yet waited for is state `Z`: it runs no more.
    while std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .is_ok_and(|stat| !stat.contains(") Z "))
    {
        assert!(Instant::now() < deadline, "the child still runs");
        std::thread::sleep(Duration::from_millis(10));
    }
}
