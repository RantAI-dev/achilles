#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Mechanical check: a request opens its transaction with `achilles_db::begin_request`, so a
//! lock wait gives up after 5 s. This scan fails on a new unbounded begin or pool-direct
//! write outside a listed row. It works on lines: `#[cfg(test)] mod` bodies and `//` comment
//! lines are left out, strings are not lexed, and a statement ends at a line ending in `;` or
//! at a blank line. It cannot catch a write on an acquired connection, a generic executor, SQL
//! held in a variable, or a request that calls a listed background function.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// Background begins: relative file, exact finding count, why no request reaches the code.
#[rustfmt::skip]
const BEGIN_ALLOW: &[(&str, usize, &str)] = &[
    ("achilles-db/src/request_tx.rs", 2, "the helper itself: its begin_with plus the BEGIN statement it sends"),
    ("achilles-db/src/jobs/sweeper.rs", 3, "background job sweeper; only the test-environment route that runs due jobs also reaches it"),
    ("achilles-db/src/outbox/dispatch.rs", 2, "background outbox dispatcher, including the savepoint inside its transaction"),
    ("achilles-notify/src/consumer.rs", 1, "background notification consumer poll; no request reaches it"),
    ("achilles-contacts/src/bootstrap.rs", 1, "one-time organization bootstrap command; no request reaches it"),
    ("achilles-blobs/src/service/trusted_write.rs", 1, "trusted server-side writes such as seed-dev room photos; no request reaches it"),
    ("achilles-server/src/seed_dev/apply.rs", 3, "seed-dev command writes; no request reaches it"),
];

/// Whole crates still pending migration to `begin_request`, with the reason.
#[rustfmt::skip]
const BEGIN_PENDING_CRATES: &[(&str, &str)] = &[
    ("achilles-calendar", "pending: calendar moves to begin_request in a later slice"),
    ("achilles-meetings", "pending: meetings move to begin_request in a later slice"),
];

/// Pool-direct writes: relative file, exact finding count, why the pool is acceptable there.
#[rustfmt::skip]
const POOL_WRITE_ALLOW: &[(&str, usize, &str)] = &[
    ("achilles-auth/src/service.rs", 1, "the authenticate session touch: throttle and predicates inside a SKIP LOCKED subquery"),
    ("achilles-message/src/service/read.rs", 1, "seed-only seed_set_last_read_seq; no request reaches it"),
    ("achilles-db/src/jobs/store.rs", 1, "background sweeper pruning finished jobs on the pool"),
    ("achilles-db/src/outbox/dispatch.rs", 2, "background dispatcher owed-attempts and closing writes on the pool"),
];

const BEGIN_GUIDANCE: &str = "Use achilles_db::begin_request for a request transaction, or add a row with a reason when no request can reach the code.";
const POOL_GUIDANCE: &str = "Run the write in a request transaction opened with achilles_db::begin_request, or add a row with a reason when no request can reach the code.";

#[rustfmt::skip]
const BEGIN_PATTERNS: &[&str] = &[".begin(", ".begin_with(", ".try_begin", "Transaction::begin"];
#[rustfmt::skip]
const EXECUTOR_PATTERNS: &[&str] = &[".execute(", ".fetch_one(", ".fetch_optional(", ".fetch_all(", ".fetch("];

type Actual = BTreeMap<String, Vec<String>>;

struct Scan {
    begins: Vec<String>,
    pool_writes: Vec<String>,
}

/// Marks `#[cfg(test)] mod` bodies and `//` comment lines. A test module is the
/// `#[cfg(test)]` line, optional further attribute lines, a `mod` line ending in
/// `{`, and everything to the next line that is exactly `}` at the same indent.
fn excluded_lines(lines: &[&str]) -> Vec<bool> {
    let mut excluded = vec![false; lines.len()];
    let mut close: Option<String> = None;
    let mut after_cfg = false;
    let mut open_attr = false;
    for (index, line) in lines.iter().enumerate() {
        if let Some(close_line) = &close {
            excluded[index] = true;
            if line == close_line {
                close = None;
            }
            continue;
        }
        if line.trim_start().starts_with("//") {
            excluded[index] = true;
            continue;
        }
        if after_cfg {
            let text = line.trim_start();
            if open_attr || text.starts_with("#[") {
                excluded[index] = true;
                open_attr = !text.contains(']');
                continue;
            }
            after_cfg = false;
            let is_mod = (text.starts_with("mod ")
                || text.starts_with("pub mod ")
                || text.starts_with("pub(crate) mod "))
                && text.trim_end().ends_with('{');
            if is_mod {
                excluded[index] = true;
                close = Some(format!("{}}}", &line[..line.len() - text.len()]));
            }
            continue;
        }
        if line.trim() == "#[cfg(test)]" {
            excluded[index] = true;
            after_cfg = true;
        }
    }
    excluded
}

/// Positions of query constructors: a name followed by `(` or by a `::<`
/// turbofish, with or without a `sqlx::` prefix.
fn constructor_positions(text: &str) -> Vec<usize> {
    let bytes = text.as_bytes();
    let is_word = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    let mut positions = Vec::new();
    for name in ["query_scalar", "query_as", "query_with", "raw_sql", "query"] {
        for (pos, _) in text.match_indices(name) {
            let after = pos + name.len();
            let before_ok = pos == 0 || !is_word(bytes[pos - 1]);
            let after_ok = after >= bytes.len() || !is_word(bytes[after]);
            let is_call = text[after..].starts_with('(') || text[after..].starts_with("::<");
            if before_ok && after_ok && is_call {
                positions.push(pos);
            }
        }
    }
    positions.sort_unstable();
    positions
}

/// Flags a statement chunk that holds write SQL and runs a constructor on a
/// pool: an executor argument whose last segment is `pool` or `pool()`.
fn check_statement(start_line: usize, text: &str, findings: &mut Vec<String>) {
    let lower = text.to_lowercase();
    let has_word = lower
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|token| matches!(token, "insert" | "update" | "delete"));
    let joined = lower.split_whitespace().collect::<Vec<_>>().join(" ");
    let locks = ["for update", "for share", "for key share"];
    if !has_word && !locks.iter().any(|lock| joined.contains(lock)) {
        return;
    }
    let constructors = constructor_positions(text);
    for (index, pos) in constructors.iter().enumerate() {
        let limit = constructors.get(index + 1).copied().unwrap_or(text.len());
        let zone = &text[*pos..limit];
        let best = EXECUTOR_PATTERNS
            .iter()
            .filter_map(|pattern| zone.find(pattern).map(|rel| (rel, *pattern)))
            .min_by_key(|(rel, _)| *rel);
        let Some((rel, pattern)) = best else { continue };
        let open = pos + rel + pattern.len() - 1;
        let Some(rel_close) = text[open + 1..].find(')') else {
            continue;
        };
        let mut close = open + 1 + rel_close;
        // `db.pool()` closes its own paren first; the executor closes at the next one.
        if text[open + 1..close].ends_with('(') {
            let Some(next_close) = text[close + 1..].find(')') else {
                continue;
            };
            close += 1 + next_close;
        }
        let arg: String = text[open + 1..close].split_whitespace().collect();
        let arg = arg.trim_start_matches('&');
        let is_pool =
            arg == "pool" || arg == "pool()" || arg.ends_with(".pool") || arg.ends_with(".pool()");
        if is_pool {
            findings.push(format!(
                "line {}",
                start_line + text[..*pos].matches('\n').count()
            ));
        }
    }
}

fn scan_source(source: &str) -> Scan {
    let lines: Vec<&str> = source.lines().collect();
    let excluded = excluded_lines(&lines);
    let mut scan = Scan {
        begins: Vec::new(),
        pool_writes: Vec::new(),
    };
    for (index, line) in lines.iter().enumerate() {
        if excluded[index] {
            continue;
        }
        for pattern in BEGIN_PATTERNS {
            for _ in line.match_indices(pattern) {
                scan.begins.push(format!("line {} ({pattern})", index + 1));
            }
        }
        let words: Vec<&str> = line
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .collect();
        for _ in words.iter().filter(|word| **word == "BEGIN") {
            scan.begins.push(format!("line {} (BEGIN)", index + 1));
        }
        for _ in words
            .windows(2)
            .filter(|pair| pair[0] == "START" && pair[1] == "TRANSACTION")
        {
            scan.begins
                .push(format!("line {} (START TRANSACTION)", index + 1));
        }
        if !constructor_positions(line).is_empty() {
            let mut text = (*line).to_owned();
            if !line.trim_end().ends_with(';') {
                for (offset, next) in lines.iter().skip(index + 1).enumerate() {
                    if excluded[index + 1 + offset] {
                        continue;
                    }
                    if next.trim().is_empty() {
                        break;
                    }
                    text.push('\n');
                    text.push_str(next);
                    if next.trim_end().ends_with(';') {
                        break;
                    }
                }
            }
            check_statement(index + 1, &text, &mut scan.pool_writes);
        }
    }
    scan
}

fn scan_crates(dir: &Path, root: &Path, begins: &mut Actual, pools: &mut Actual) {
    let entries = std::fs::read_dir(dir).expect("the crates directory is readable");
    for entry in entries {
        let path = entry.expect("directory entries are readable").path();
        if path.is_dir() {
            scan_crates(&path, root, begins, pools);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            let rel = path
                .strip_prefix(root)
                .expect("collected files sit under the crates directory")
                .to_string_lossy()
                .replace('\\', "/");
            let mut parts = rel.split('/');
            let crate_name = parts.next().unwrap_or_default();
            let pending = BEGIN_PENDING_CRATES
                .iter()
                .any(|(name, _)| *name == crate_name);
            if parts.next() != Some("src") || pending {
                continue;
            }
            let text = std::fs::read_to_string(&path).expect("source files are readable");
            let scan = scan_source(&text);
            if !scan.begins.is_empty() {
                begins.insert(rel.clone(), scan.begins);
            }
            if !scan.pool_writes.is_empty() {
                pools.insert(rel, scan.pool_writes);
            }
        }
    }
}

fn compare_counts(
    problems: &mut Vec<String>,
    kind: &str,
    guidance: &str,
    actual: &Actual,
    allow: &[(&str, usize, &str)],
) {
    let allow_map: BTreeMap<&str, (usize, &str)> =
        allow.iter().copied().map(|(f, c, r)| (f, (c, r))).collect();
    let mut files: BTreeSet<&str> = BTreeSet::new();
    files.extend(actual.keys().map(String::as_str));
    files.extend(allow_map.keys().copied());
    for file in files {
        let (expected, reason) = allow_map.get(file).copied().unwrap_or((0, ""));
        let findings = actual.get(file).cloned().unwrap_or_default();
        if findings.len() != expected {
            let expected_text = if reason.is_empty() {
                "no row allows it".to_owned()
            } else {
                format!("{expected} ({reason})")
            };
            problems.push(format!(
                "{file}: {kind} count {} at {}, expected {expected_text}. {guidance}",
                findings.len(),
                findings.join(", ")
            ));
        }
    }
}

#[test]
fn request_transactions_stay_bounded_and_pool_writes_are_listed() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("the server manifest sits inside the crates directory")
        .to_path_buf();
    let mut problems: Vec<String> = Vec::new();
    for (crate_name, reason) in BEGIN_PENDING_CRATES {
        if !root.join(crate_name).join("src").is_dir() {
            problems.push(format!(
                "pending crate {crate_name} ({reason}) is not there"
            ));
        }
    }
    let mut begin_actual: Actual = BTreeMap::new();
    let mut pool_actual: Actual = BTreeMap::new();
    scan_crates(&root, &root, &mut begin_actual, &mut pool_actual);
    compare_counts(
        &mut problems,
        "begin",
        BEGIN_GUIDANCE,
        &begin_actual,
        BEGIN_ALLOW,
    );
    compare_counts(
        &mut problems,
        "pool write",
        POOL_GUIDANCE,
        &pool_actual,
        POOL_WRITE_ALLOW,
    );
    assert!(
        problems.is_empty(),
        "request transaction scan differences:\n{}\nThis scan cannot catch a write on an \
         acquired connection, a generic executor, SQL held in a variable, or a request that \
         calls a listed background function.",
        problems.join("\n")
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn begins_are_found_only_in_code() {
        for (source, expected) in [
            ("fn f() { let mut tx = self.pool.begin().await?; }", 1),
            (
                "#[cfg(test)]\nmod tests {\nfn f() { self.pool.begin(); }\n}\n",
                0,
            ),
            (
                "#[cfg(test)]\nfn helper() {}\nfn f() { self.pool.begin(); }",
                1,
            ),
            ("// let mut tx = self.pool.begin().await?;\nfn f() {}", 0),
        ] {
            assert_eq!(scan_source(source).begins.len(), expected, "{source}");
        }
    }

    #[test]
    fn pool_writes_are_found_only_on_a_pool() {
        for (source, expected) in [
            (
                "sqlx::query(\n\"UPDATE t SET x = $1\",\n).execute(&self.pool).await?;",
                1,
            ),
            (
                "sqlx::query_scalar::<_, Uuid>(\"UPDATE sessions\").fetch_optional(&self.pool)",
                1,
            ),
            (
                "sqlx::query_scalar::<_, Uuid>(\"UPDATE sessions\").fetch_optional(&mut *tx)",
                0,
            ),
            (
                "sqlx::query(\"SELECT id FROM t\").fetch_all(&self.pool).await?;",
                0,
            ),
            (
                "sqlx::query(\"SELECT id FROM t FOR UPDATE\").fetch_optional(&self.pool)",
                1,
            ),
        ] {
            assert_eq!(scan_source(source).pool_writes.len(), expected, "{source}");
        }
    }
}
