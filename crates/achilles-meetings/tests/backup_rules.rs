#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
//! What a backup must leave out: the rows of `meeting_recording_log_keys`, so that a deleted key does
//! not come back from a dump, and the raw recording logs under `recording-logs/`.

use std::fs;
use std::path::Path;

const EXCLUSION: &str = "--exclude-table-data=public.meeting_recording_log_keys";
const RAW_LOG_PREFIX: &str = "recording-logs/";

fn script(path: &str) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(path);
    fs::read_to_string(&path).unwrap_or_else(|e| unreachable!("{}: {e}", path.display()))
}

/// The commands that run `pg_dump`, each on one line, without comments and without the function
/// `stg_pg_dump`.
fn dump_commands(script: &str) -> Vec<String> {
    script
        .replace("\\\n", " ")
        .lines()
        .filter(|line| !line.trim_start().starts_with('#'))
        .filter(|line| line.split_whitespace().any(|word| word == "pg_dump"))
        .map(str::to_owned)
        .collect()
}

fn dumps_leave_out_the_log_keys(script: &str) -> bool {
    let commands = dump_commands(script);
    !commands.is_empty()
        && commands
            .iter()
            .all(|line| line.split_whitespace().any(|word| word == EXCLUSION))
}

/// The entries of `PREFIXES = ("...", ...)`, or `None` when the constant is gone or holds anything
/// but quoted strings.
fn copied_prefixes(script: &str) -> Option<Vec<&str>> {
    let (_, rest) = script.split_once("\nPREFIXES = (")?;
    let (entries, _) = rest.split_once(')')?;
    let prefixes: Vec<&str> = entries
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(|entry| entry.strip_prefix('"')?.strip_suffix('"'))
        .collect::<Option<_>>()?;
    (!prefixes.is_empty()).then_some(prefixes)
}

fn object_backup_skips_raw_logs(script: &str) -> bool {
    copied_prefixes(script).is_some_and(|prefixes| {
        prefixes
            .iter()
            .all(|p| !RAW_LOG_PREFIX.starts_with(p) && !p.starts_with(RAW_LOG_PREFIX))
    })
}

#[test]
fn the_database_dump_leaves_out_the_log_keys() {
    let script = script("../../deploy/staging/bin/lib.sh");
    assert!(
        dumps_leave_out_the_log_keys(&script),
        "every pg_dump in lib.sh needs {EXCLUSION}: {:?}",
        dump_commands(&script)
    );
}

#[test]
fn the_object_backup_does_not_copy_raw_logs() {
    let script = script("../../deploy/staging/bin/object-backup.sh");
    assert!(
        object_backup_skips_raw_logs(&script),
        "PREFIXES in object-backup.sh is gone or covers {RAW_LOG_PREFIX}: {:?}",
        copied_prefixes(&script)
    );
}

#[test]
fn the_dump_rule_notices_a_missing_exclusion() {
    let good = format!("  pg_dump -Fc {EXCLUSION} -d achilles");
    let on_two_lines = format!("  pg_dump -Fc \\\n    {EXCLUSION} -d achilles");
    assert!(dumps_leave_out_the_log_keys(&good));
    assert!(dumps_leave_out_the_log_keys(&on_two_lines));
    for bad in [
        String::new(),
        "  pg_dump -Fc -d achilles".to_owned(),
        format!("# {EXCLUSION}\n  pg_dump -Fc -d achilles"),
        format!("  pg_dump -Fc {EXCLUSION}_old -d achilles"),
        format!("{good}\n  pg_dump -Fc -d achilles"),
    ] {
        assert!(!dumps_leave_out_the_log_keys(&bad), "{bad}");
    }
}

#[test]
fn the_copy_rule_notices_a_missing_constant_and_a_covering_prefix() {
    assert!(object_backup_skips_raw_logs(
        "\nPREFIXES = (\"blobs/\", \"egress/\")\n"
    ));
    for bad in [
        "",
        "\nPREFIXES = ()\n",
        "\nPREFIXES = (BLOBS, \"egress/\")\n",
        "\nPREFIXES = (\"blobs/\", \"\")\n",
        "\nPREFIXES = (\"blobs/\", \"rec\")\n",
        "\nPREFIXES = (\"blobs/\", \"recording-logs/\")\n",
        "\nPREFIXES = (\n    \"blobs/\",\n    \"recording-logs/a\",\n)\n",
    ] {
        assert!(!object_backup_skips_raw_logs(bad), "{bad}");
    }
}
