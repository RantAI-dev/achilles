//! The command of one child. Unsafe code is forbidden here and no crate sets limits for us, so a
//! shell sets them and then becomes the program.

use std::path::Path;
use std::process::Stdio;

use tokio::process::Command;

use super::{ChildLimits, SUBCOMMAND};

/// Fixed text, in the words of dash. Whatever a person can choose travels as an argument. `$1` is
/// the address space in KiB, `-` for none, `$2` and `$3` the soft and hard CPU seconds. The first
/// line offers the child to the kernel first when the machine runs out of memory, and only that:
/// the program starts also where it cannot. The pipe of the result moves to descriptor 3
/// ([`super::RESULT_PATH`]).
const SCRIPT: &str = r#"echo 1000 >/proc/self/oom_score_adj
{ [ "$1" = - ] || ulimit -v "$1"; } && ulimit -S -t "$2" && ulimit -H -t "$3" && ulimit -c 0 && ulimit -f 0 || exit "$4"
shift 4
exec 3>&1 1>/dev/null
exec "$@""#;

/// The exit code of the shell when a limit cannot be set. The program then never starts.
const NO_LIMIT: u8 = 71;

/// The stack the sheet calculation reserves (achilles-sheet-calc), which counts as address space.
const STACK_BYTES: u64 = 256 << 20;

/// The address space of the program itself, its libraries and the stacks of its own threads.
const PROGRAM_BYTES: u64 = 128 << 20;

/// CPU seconds past the wall time, so that a child whose server died also ends.
const CPU_SPARE_SECS: u64 = 5;

pub(super) fn command(program: &Path, task: &str, args: &[String], limits: ChildLimits) -> Command {
    let address_space = if cfg!(target_os = "linux") {
        let bytes = limits
            .heap_bytes
            .saturating_add(STACK_BYTES)
            .saturating_add(PROGRAM_BYTES);
        (bytes / 1024).to_string()
    } else {
        "-".to_owned()
    };
    let seconds = limits
        .wall
        .as_secs()
        .saturating_add(u64::from(limits.wall.subsec_nanos() > 0))
        .saturating_add(CPU_SPARE_SECS);
    let mut command = Command::new("/bin/sh");
    command
        .arg("-c")
        .arg(SCRIPT)
        .arg("sh")
        .arg(address_space)
        .arg(seconds.to_string())
        // Past the soft limit the signal says why; the hard one is a plain kill.
        .arg(seconds.saturating_add(1).to_string())
        .arg(NO_LIMIT.to_string())
        .arg(program)
        .arg(SUBCOMMAND)
        .arg(task)
        .args(args)
        // The server's environment holds its passwords. One arena: each further one reserves
        // address space of its own.
        .env_clear()
        .env("MALLOC_ARENA_MAX", "1")
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // A panic message can quote the text of a cell.
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
}
