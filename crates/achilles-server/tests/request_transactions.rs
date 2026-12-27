#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Mechanical check: a request opens its transaction with `achilles_db::begin_request`, so a
//! lock wait gives up after 5 s. This scan fails on a new unbounded begin, a pool-direct write,
//! a lock wait or write on a connection that the same function acquired from the pool, or an
//! error-propagating `.await` that follows a `.commit()` in the same function body (`.await?`,
//! `.await.map_err(...)?`, a tail `.await`, a tail or `return`ed `.await.map_err(...)`),
//! outside a listed row. It works on lines of rustfmt-formatted source: `#[cfg(test)] mod` bodies
//! and `//` comment lines are left out, strings are not lexed, a statement ends at a line ending
//! in `;` or at a blank line, and a function body ends at the line that is its indent plus `}`.
//! A commit keeps its state across plain block closes; an early exit at the commit's indent, an
//! `else` or a sibling match arm, a fresh transaction begin, or the end of the function clears it.
//! It cannot see a lock or write in a helper whose name holds neither `for_update` nor `lock_` and
//! is not in `LOCK_FLAG_HELPERS`, on a connection bound by a pattern (`let Ok(mut conn) = ...`,
//! `if let`), borrowed under a second name or acquired by another function, when SQL sits in a
//! variable or a `const`, when a generic executor runs it, when the lock is a `LOCK TABLE` or an
//! advisory lock, or when a request calls a listed background function. It also cannot see a
//! commit hidden inside a helper, a post-commit error handed to `match` instead of `?`
//! (`match foo().await { Err(e) => return Err(e), ... }`), or a tail `.await.map_err(...)` that
//! closes inside a larger expression (`Ok(...)`).

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// Background begins: relative file, exact finding count, why no request reaches the code.
#[rustfmt::skip]
const BEGIN_ALLOW: &[(&str, usize, &str)] = &[
    ("achilles-db/src/request_tx.rs", 2, "the helper itself: its begin_with plus the BEGIN statement it sends"),
    ("achilles-db/src/jobs/sweeper.rs", 3, "background job sweeper; only the test-environment route that runs due jobs also reaches it"),
    ("achilles-db/src/jobs/recovery.rs", 2, "background recovery of failed jobs; the server starts it at boot, no request reaches it"),
    ("achilles-db/src/outbox/dispatch.rs", 2, "background outbox dispatcher, including the savepoint inside its transaction"),
    ("achilles-notify/src/consumer.rs", 1, "background notification consumer poll; no request reaches it"),
    ("achilles-contacts/src/bootstrap.rs", 1, "one-time organization bootstrap command; no request reaches it"),
    ("achilles-server/src/seed_dev/apply.rs", 3, "seed-dev command writes; no request reaches it"),
    ("achilles-calendar/src/settings.rs", 1, "seed_with_id only; the seed-dev command calls it, no request reaches it"),
    ("achilles-tasks/src/items/images.rs", 1, "read-only nested transaction / savepoint in WorkQuotaContributor::used_bytes for transaction-local set_config"),
    ("achilles-server/src/crdt/revocation_pg_tests.rs", 4, "a test file of its own, built only for tests; no request reaches it"),
];

/// Pool-direct writes: relative file, exact finding count, why the pool is acceptable there.
#[rustfmt::skip]
const POOL_WRITE_ALLOW: &[(&str, usize, &str)] = &[
    ("achilles-auth/src/service.rs", 1, "the authenticate session touch: throttle and predicates inside a SKIP LOCKED subquery"),
    ("achilles-message/src/service/read.rs", 1, "seed-only seed_set_last_read_seq; no request reaches it"),
    ("achilles-db/src/jobs/store.rs", 1, "background sweeper pruning finished jobs on the pool"),
    ("achilles-db/src/outbox/dispatch.rs", 2, "background dispatcher owed-attempts and closing writes on the pool"),
];

/// Lock waits and writes on a connection a function acquired from the pool: relative file,
/// exact finding count, why waiting there is acceptable.
#[rustfmt::skip]
const ACQUIRED_ALLOW: &[(&str, usize, &str)] = &[
    ("achilles-server/src/crdt/revocation_pg_tests.rs", 1, "a test file of its own, built only for tests; no request reaches it"),
];

/// Error-propagating `.await` expressions after `.commit()` in the same function body: relative
/// file, exact finding count, why the post-commit await is acceptable.
#[rustfmt::skip]
const POST_COMMIT_AWAIT_ALLOW: &[(&str, usize, &str)] = &[
    ("achilles-auth/src/service.rs", 2, "issue_invite and issue_password_reset deliver mail after commit; mail is non-transactional"),
    ("achilles-contacts/src/admin.rs", 2, "issue_password_reset and resend_invite deliver mail after commit; mail is non-transactional"),
    ("achilles-calendar/src/events/recurrence/edit.rs", 1, "run_post_commit_conference logs failures and returns Ok(ev); no error is propagated"),
    ("achilles-server/src/seed_dev/apply.rs", 1, "seed-dev command only; activates and logs out each seeded org owner after commit"),
    ("achilles-meetings/src/service.rs", 1, "join_meeting reads activeRecording on the pool after commit, as late as possible; a read error fails the request"),
];

/// Helpers whose last argument says whether they lock the rows they read.
const LOCK_FLAG_HELPERS: &[&str] = &["fetch_event_row", "find_active_org_members"];

const BEGIN_GUIDANCE: &str = "Use achilles_db::begin_request for a request transaction, or add a row with a reason when no request can reach the code.";
const POOL_GUIDANCE: &str = "Run the write in a request transaction opened with achilles_db::begin_request, or add a row with a reason when no request can reach the code.";
const ACQUIRED_GUIDANCE: &str = "Take the lock inside a request transaction opened with achilles_db::begin_request (a pooled connection must not wait), or add a row with a reason when no request can reach the code.";
const POST_COMMIT_AWAIT_GUIDANCE: &str = "Move the read or check inside the transaction before commit, handle post-commit errors locally without propagating, or add a row with a reason when non-transactional.";

#[rustfmt::skip]
const BEGIN_PATTERNS: &[&str] = &[".begin(", ".begin_with(", ".try_begin", "Transaction::begin"];
#[rustfmt::skip]
const EXECUTOR_PATTERNS: &[&str] = &[".execute(", ".fetch_one(", ".fetch_optional(", ".fetch_all(", ".fetch("];

type Actual = BTreeMap<String, Vec<String>>;

struct Scan {
    begins: Vec<String>,
    pool_writes: Vec<String>,
    acquired: Vec<String>,
    post_commit_awaits: Vec<String>,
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

fn word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn contains_word(text: &str, word: &str) -> bool {
    text.split(|c: char| !word_char(c)).any(|t| t == word)
}

/// The name that a `let [mut] NAME =` or `let [mut] NAME:` line binds, if it binds one name.
fn let_name(text: &str) -> Option<&str> {
    let rest = text.strip_prefix("let ")?.trim_start();
    let rest = rest.strip_prefix("mut ").unwrap_or(rest).trim_start();
    let end = rest.find(|c: char| !word_char(c)).unwrap_or(rest.len());
    let after = rest[end..].trim_start();
    (end > 0 && (after.starts_with('=') || after.starts_with(':'))).then(|| &rest[..end])
}

/// Whether a trimmed line opens a function body. A `;` ends a trait item and a `}` ends a
/// one-line body.
fn opens_fn_body(text: &str) -> bool {
    if text.ends_with(';') || text.ends_with('}') {
        return false;
    }
    text.match_indices("fn ").any(|(pos, _)| {
        let bounded = pos == 0 || !word_char(char::from(text.as_bytes()[pos - 1]));
        bounded && text[pos + 3..].starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
    })
}

/// Whether a statement acquires a connection from the pool. Rustfmt breaks long chains, so
/// the whitespace goes first.
fn acquires_pool(text: &str) -> bool {
    let joined: String = text.split_whitespace().collect();
    joined.contains("pool.acquire()") || joined.contains("pool().acquire()")
}

/// Whether the call whose arguments start at `args` passes anything but `false` last.
fn last_argument_locks(args: &str) -> bool {
    let mut depth = 1_usize;
    let end = args.find(|c: char| {
        depth = match c {
            '(' => depth + 1,
            ')' => depth - 1,
            _ => depth,
        };
        depth == 0
    });
    let list = args[..end.unwrap_or(args.len())].trim_end();
    let list = list.strip_suffix(',').unwrap_or(list);
    list.rsplit(',').next().map(str::trim) != Some("false")
}

/// Whether a statement waits for a row lock or writes rows. A call counts when its name
/// contains `for_update` or `lock_`, or when it sets the flag of a `LOCK_FLAG_HELPERS` row. SQL counts when it writes or locks and holds no SKIP
/// LOCKED. SQL keywords are uppercase in this repository, so `.update(` is no match.
fn waits_or_writes(text: &str) -> bool {
    let calls_lock = text.match_indices('(').any(|(open, _)| {
        let name = text[..open]
            .rsplit(|c: char| !word_char(c))
            .next()
            .unwrap_or_default();
        let flagged = LOCK_FLAG_HELPERS.contains(&name) && last_argument_locks(&text[open + 1..]);
        let named = name.contains("for_update") || name.contains("lock_");
        flagged || (named && name != "is_lock_timeout")
    });
    let tokens: Vec<&str> = text
        .split(|c: char| !word_char(c))
        .filter(|t| !t.is_empty())
        .collect();
    let writes_or_locks = tokens.iter().enumerate().any(|(i, token)| match *token {
        "INSERT" | "UPDATE" | "DELETE" => true,
        "SHARE" => i > 0 && matches!(tokens[i - 1], "FOR" | "KEY"),
        _ => false,
    });
    let skip_locked = tokens.windows(2).any(|pair| pair == ["SKIP", "LOCKED"]);
    calls_lock || (writes_or_locks && !skip_locked)
}

/// A function body the rule is inside: its closing line, the connections it acquired, and the
/// statement read since the last statement end (`start` is its 1-based first line, `bound`
/// the name a `let` statement binds).
#[derive(Default)]
struct Body {
    close: String,
    conns: Vec<String>,
    start: usize,
    chunk: String,
    bound: Option<String>,
}

impl Body {
    /// Ends the open statement: a finding when it names an acquired connection and waits or
    /// writes. A `let` then records the connection it acquires, or forgets the name it rebinds.
    fn end_statement(&mut self, findings: &mut Vec<String>) {
        let text = std::mem::take(&mut self.chunk);
        let named = self.conns.iter().find(|conn| contains_word(&text, conn));
        if let Some(conn) = named.filter(|_| waits_or_writes(&text)) {
            findings.push(format!("line {} (lock or write on {conn})", self.start));
        }
        if let Some(name) = self.bound.take() {
            self.conns.retain(|conn| *conn != name);
            if acquires_pool(&text) {
                self.conns.push(name);
            }
        }
    }
}

/// Findings for lock waits and writes on a pooled connection: inside a function body, a
/// statement after `let NAME = ...pool.acquire()` that names NAME and waits or writes.
fn scan_acquired(lines: &[&str], excluded: &[bool]) -> Vec<String> {
    let mut findings = Vec::new();
    let mut bodies: Vec<Body> = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if excluded[index] {
            continue;
        }
        let text = line.trim();
        let closing = line.trim_end();
        if let Some(depth) = bodies.iter().rposition(|body| body.close == closing) {
            for mut body in bodies.split_off(depth) {
                body.end_statement(&mut findings);
            }
            continue;
        }
        if opens_fn_body(text) {
            if let Some(outer) = bodies.last_mut() {
                outer.end_statement(&mut findings);
            }
            let indent = &line[..line.len() - line.trim_start().len()];
            bodies.push(Body {
                close: format!("{indent}}}"),
                start: index + 1,
                ..Body::default()
            });
            continue;
        }
        let Some(body) = bodies.last_mut() else {
            continue;
        };
        if text.is_empty() {
            body.end_statement(&mut findings);
            continue;
        }
        if let Some(name) = let_name(text) {
            body.end_statement(&mut findings);
            body.bound = Some(name.to_owned());
        }
        if body.chunk.is_empty() {
            body.start = index + 1;
        }
        body.chunk.push_str(text);
        body.chunk.push('\n');
        // A `let` that opens a block (`let mut conn = match ... {`) ends where the block starts.
        if text.ends_with(';') || (body.bound.is_some() && text.ends_with('{')) {
            body.end_statement(&mut findings);
        }
    }
    for mut body in bodies {
        body.end_statement(&mut findings);
    }
    findings
}

/// Whether a trimmed statement starts with an early-exit keyword (`return`, `continue`, `break`).
fn is_early_exit(text: &str) -> bool {
    let trimmed = text.trim_start();
    ["return", "continue", "break"].iter().any(|kw| {
        trimmed
            .strip_prefix(kw)
            .is_some_and(|rest| rest.is_empty() || !word_char(rest.chars().next().unwrap_or(' ')))
    })
}

/// Whether `text` begins a fresh transaction (`begin_request` or any `BEGIN_PATTERNS`).
fn begins_transaction(text: &str) -> bool {
    text.contains("begin_request(") || BEGIN_PATTERNS.iter().any(|p| text.contains(p))
}

/// Whether `joined` ends with a `.map_err(...)` call: the final paren closes that call.
fn ends_with_map_err_call(joined: &str) -> bool {
    if !joined.ends_with(')') {
        return false;
    }
    let mut depth = 0_usize;
    for (index, ch) in joined.char_indices().rev() {
        match ch {
            ')' => depth += 1,
            '(' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return joined[..index].ends_with(".map_err");
                }
            }
            _ => {}
        }
    }
    false
}

/// Whether `text` is a statement that propagates an error from an `.await` expression:
/// `.await?`, `.await.map_err(...)?`, a tail `.await`, a tail `.await.map_err(...)`, or
/// `return ... .await` / `return ... .await.map_err(...)`.
fn is_error_propagating_await(text: &str, is_tail: bool) -> bool {
    let trimmed = text.trim();
    let joined: String = trimmed.split_whitespace().collect();
    if joined.match_indices(".await").any(|(pos, _)| {
        let after = &joined[pos + 6..];
        after.starts_with('?')
            || (after.starts_with('.') && (trimmed.ends_with("?;") || trimmed.ends_with('?')))
    }) {
        return true;
    }
    let starts_return = trimmed
        .strip_prefix("return")
        .is_some_and(|rest| rest.starts_with(char::is_whitespace));
    if !(is_tail || starts_return) {
        return false;
    }
    let expression = joined
        .strip_prefix("return")
        .filter(|_| starts_return)
        .unwrap_or(&joined);
    let expression = expression.strip_suffix(';').unwrap_or(expression);
    expression.ends_with(".await")
        || (expression.contains(".await") && ends_with_map_err_call(expression))
}

/// A function body tracked by the post-commit `.await` rule.
#[derive(Default)]
struct PostCommitBody {
    close: String,
    commit_indent: Option<usize>,
    chunk_indent: usize,
    start: usize,
    chunk: String,
    paren_depth: usize,
}

impl PostCommitBody {
    fn end_statement(&mut self, is_tail: bool, findings: &mut Vec<String>) {
        let text = std::mem::take(&mut self.chunk);
        self.paren_depth = 0;
        if text.trim().is_empty() {
            return;
        }
        if begins_transaction(&text) {
            self.commit_indent = None;
            return;
        }
        if text.contains("=>") && self.commit_indent.is_some_and(|ci| self.chunk_indent <= ci) {
            // A sibling match arm opens: it runs without the committing arm's commit.
            self.commit_indent = None;
        }
        if text.contains(".commit(") {
            self.commit_indent = Some(self.chunk_indent);
            return;
        }
        if let Some(ci) = self.commit_indent {
            if is_error_propagating_await(&text, is_tail) {
                findings.push(format!("line {}", self.start));
            }
            if self.chunk_indent == ci && is_early_exit(&text) {
                self.commit_indent = None;
            }
        }
    }
}

fn is_closing_brace(text: &str) -> bool {
    text == "}"
        || text == "};"
        || text == "},"
        || text.starts_with("} else")
        || text.starts_with("} =>")
}

/// Findings for error-propagating `.await` expressions after `.commit()` within the same function
/// body, before an early exit at the commit indent, another branch, or a fresh transaction begin.
fn scan_post_commit_awaits(lines: &[&str], excluded: &[bool]) -> Vec<String> {
    let mut findings = Vec::new();
    let mut bodies: Vec<PostCommitBody> = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if excluded[index] {
            continue;
        }
        let text = line.trim();
        let closing = line.trim_end();
        let indent = line.len() - line.trim_start().len();

        if let Some(depth) = bodies.iter().rposition(|body| body.close == closing) {
            for mut body in bodies.split_off(depth) {
                body.end_statement(true, &mut findings);
            }
            continue;
        }
        if opens_fn_body(text) {
            if let Some(outer) = bodies.last_mut() {
                outer.end_statement(false, &mut findings);
            }
            let fn_indent = &line[..indent];
            bodies.push(PostCommitBody {
                close: format!("{fn_indent}}}"),
                start: index + 1,
                ..PostCommitBody::default()
            });
            continue;
        }
        let Some(body) = bodies.last_mut() else {
            continue;
        };
        if text.is_empty() {
            body.end_statement(false, &mut findings);
            continue;
        }

        if is_closing_brace(text) {
            body.end_statement(true, &mut findings);
            // Only the `else` of an `if` whose body held the commit starts a branch the commit
            // did not cover; a plain block close falls through with the commit still pending.
            if let Some(ci) = body.commit_indent
                && indent < ci
                && text.starts_with("} else")
            {
                body.commit_indent = None;
            }
            continue;
        }

        if body.chunk.is_empty() {
            body.start = index + 1;
            body.chunk_indent = indent;
        }
        for ch in text.chars() {
            match ch {
                '(' => body.paren_depth += 1,
                ')' => body.paren_depth = body.paren_depth.saturating_sub(1),
                _ => {}
            }
        }
        body.chunk.push_str(text);
        body.chunk.push('\n');

        if text.ends_with(';') || (body.paren_depth == 0 && text.ends_with('{')) {
            body.end_statement(false, &mut findings);
        }
    }
    for mut body in bodies {
        body.end_statement(true, &mut findings);
    }
    findings
}

fn scan_source(source: &str) -> Scan {
    let lines: Vec<&str> = source.lines().collect();
    let excluded = excluded_lines(&lines);
    let mut scan = Scan {
        begins: Vec::new(),
        pool_writes: Vec::new(),
        acquired: scan_acquired(&lines, &excluded),
        post_commit_awaits: scan_post_commit_awaits(&lines, &excluded),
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

fn scan_crates(
    dir: &Path,
    root: &Path,
    begins: &mut Actual,
    pools: &mut Actual,
    acquired: &mut Actual,
    post_commit: &mut Actual,
) {
    let entries = std::fs::read_dir(dir).expect("the crates directory is readable");
    for entry in entries {
        let path = entry.expect("directory entries are readable").path();
        if path.is_dir() {
            scan_crates(&path, root, begins, pools, acquired, post_commit);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            let rel = path
                .strip_prefix(root)
                .expect("collected files sit under the crates directory")
                .to_string_lossy()
                .replace('\\', "/");
            let mut parts = rel.split('/');
            parts.next();
            if parts.next() != Some("src") {
                continue;
            }
            let text = std::fs::read_to_string(&path).expect("source files are readable");
            let scan = scan_source(&text);
            if !scan.begins.is_empty() {
                begins.insert(rel.clone(), scan.begins);
            }
            if !scan.pool_writes.is_empty() {
                pools.insert(rel.clone(), scan.pool_writes);
            }
            if !scan.acquired.is_empty() {
                acquired.insert(rel.clone(), scan.acquired);
            }
            if !scan.post_commit_awaits.is_empty() {
                post_commit.insert(rel, scan.post_commit_awaits);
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
    let mut begin_actual: Actual = BTreeMap::new();
    let mut pool_actual: Actual = BTreeMap::new();
    let mut acquired_actual: Actual = BTreeMap::new();
    let mut post_commit_actual: Actual = BTreeMap::new();
    scan_crates(
        &root,
        &root,
        &mut begin_actual,
        &mut pool_actual,
        &mut acquired_actual,
        &mut post_commit_actual,
    );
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
    compare_counts(
        &mut problems,
        "acquired-connection lock or write",
        ACQUIRED_GUIDANCE,
        &acquired_actual,
        ACQUIRED_ALLOW,
    );
    compare_counts(
        &mut problems,
        "post-commit error-propagating await",
        POST_COMMIT_AWAIT_GUIDANCE,
        &post_commit_actual,
        POST_COMMIT_AWAIT_ALLOW,
    );
    assert!(
        problems.is_empty(),
        "request transaction scan differences:\n{}\nThe module comment lists what this scan \
         cannot see.",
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

    #[test]
    fn locks_on_an_acquired_connection_are_found_only_in_that_function() {
        for (source, expected) in [
            // A `for_update` helper and a `lock_` helper wait without a limit.
            (
                "fn f() {\n    let mut conn = self.pool.acquire().await?;\n    fetch_rows_for_update(&mut conn).await?;\n}",
                1,
            ),
            (
                "fn f() {\n    let mut conn = pool.acquire().await?;\n    lock_counter(&mut conn).await?;\n}",
                1,
            ),
            // A query that locks or writes on the acquired connection.
            (
                "fn f() {\n    let mut conn = self.pool.acquire().await?;\n    sqlx::query(\"SELECT id FROM t FOR KEY SHARE\").fetch_all(&mut conn).await?;\n}",
                1,
            ),
            (
                "fn f() {\n    let mut conn = self.pool.acquire().await?;\n    sqlx::query(\"DELETE FROM t WHERE id = $1\").execute(&mut *conn).await?;\n}",
                1,
            ),
            // A call that spans lines is found.
            (
                "fn f() {\n    let mut conn = svc.pool.acquire().await?;\n    let rows = fetch_rows_for_update(\n        &mut conn,\n    )\n    .await?;\n}",
                1,
            ),
            // An acquire that spans lines, in a multi-line signature and a `match` block.
            (
                "async fn f(\n    svc: &Svc,\n) -> Result<()> {\n    let mut conn = match svc.pool.acquire().await {\n        Ok(conn) => conn,\n        Err(err) => return Err(err),\n    };\n    lock_counter(&mut conn).await?;\n}",
                1,
            ),
            // SKIP LOCKED never waits.
            (
                "fn f() {\n    let mut conn = self.pool.acquire().await?;\n    sqlx::query(\"SELECT id FROM t FOR UPDATE SKIP LOCKED\").fetch_all(&mut conn).await?;\n}",
                0,
            ),
            // A lock before the acquire is not after it, and a plain read takes no lock.
            (
                "fn f() {\n    fetch_rows_for_update(&mut conn).await?;\n    let mut conn = self.pool.acquire().await?;\n    fetch_event_row(&mut conn, org, id, false).await?;\n}",
                0,
            ),
            // A helper that locks when its last argument says so.
            (
                "fn f() {\n    let mut conn = self.pool.acquire().await?;\n    fetch_event_row(&mut conn, org, id(), true).await?;\n}",
                1,
            ),
            (
                "fn f() {\n    let mut conn = self.pool.acquire().await?;\n    let active = find_active_org_members(\n        &mut conn,\n        &ids,\n        lock,\n    )\n    .await?;\n}",
                1,
            ),
            // A lock on a transaction is bounded by begin_request, and a later function does not inherit the connection.
            (
                "fn f() {\n    let mut conn = self.pool.acquire().await?;\n    let mut tx = begin_request(&self.pool).await?;\n    fetch_rows_for_update(&mut tx).await?;\n}\nfn g() {\n    fetch_rows_for_update(&mut conn).await?;\n}",
                0,
            ),
            // Reading a lock timeout takes no lock, and an acquire that is not on the pool is no pool connection.
            (
                "fn f() {\n    let mut conn = self.pool.acquire().await?;\n    let _ = is_lock_timeout(&format!(\"{conn}\"));\n}\nfn g() {\n    let mut conn = self.cache.acquire().await?;\n    fetch_rows_for_update(&mut conn).await?;\n}",
                0,
            ),
        ] {
            assert_eq!(scan_source(source).acquired.len(), expected, "{source}");
        }
    }

    #[test]
    fn post_commit_error_propagating_awaits_are_caught_only_when_reachable() {
        for (source, expected) in [
            // Direct `.await?`, `.await.map_err(...)?`, and tail `.await` after `.commit()`.
            (
                "async fn f() -> Result<(), E> {\n    tx.commit().await?;\n    self.load_me(&self.pool).await?;\n    Ok(())\n}",
                1,
            ),
            (
                "async fn f() -> Result<(), E> {\n    tx.commit().await?;\n    self.load_me(&self.pool)\n        .await\n        .map_err(|e| e.to_string())?;\n    Ok(())\n}",
                1,
            ),
            (
                "async fn f() -> Result<(), E> {\n    tx.commit().await?;\n    self.deliver(prepared).await\n}",
                1,
            ),
            (
                "async fn f() -> Result<(), E> {\n    match res {\n        Ok(()) => {\n            tx.commit().await?;\n            run_follow_up().await\n        }\n        Err(e) => Err(e),\n    }\n}",
                1,
            ),
            // Non-error-propagating `.await` and `Ok(expr.await)` are allowed.
            (
                "async fn f() -> Result<T, E> {\n    tx.commit().await?;\n    try_pending_notices().await;\n    Ok(attach_call().await)\n}",
                0,
            ),
            // Early exit at commit indent, another branch, or fresh transaction begin clears the state.
            (
                "async fn f() -> Result<(), E> {\n    if fast {\n        tx.commit().await?;\n        return Ok(());\n    }\n    self.load_me().await?;\n    Ok(())\n}",
                0,
            ),
            (
                "async fn f() -> Result<(), E> {\n    if fast {\n        tx.commit().await?;\n    } else {\n        self.load_me().await?;\n    }\n    Ok(())\n}",
                0,
            ),
            (
                "async fn f() -> Result<(), E> {\n    tx.commit().await?;\n    let mut tx2 = achilles_db::begin_request(&self.pool).await?;\n    self.load_me(&mut *tx2).await?;\n    tx2.commit().await?;\n    Ok(())\n}",
                0,
            ),
            // Early exit inside an inner `if` does not clear the outer commit indent.
            (
                "async fn f() -> Result<(), E> {\n    tx.commit().await?;\n    if skip {\n        return Ok(());\n    }\n    self.load_me(&self.pool).await?;\n    Ok(())\n}",
                1,
            ),
            // A commit inside a block, a bare `if`, or the last match arm falls through with the
            // commit still pending, so the load after it reports.
            (
                "async fn f() -> Result<(), E> {\n    let id = {\n        let mut tx = begin_request(&self.pool).await?;\n        tx.commit().await?;\n        id\n    };\n    self.load(id).await?;\n    Ok(())\n}",
                1,
            ),
            (
                "async fn f() -> Result<(), E> {\n    if changed {\n        tx.commit().await?;\n    }\n    self.load(id).await?;\n    Ok(())\n}",
                1,
            ),
            (
                "async fn f() -> Result<(), E> {\n    match res {\n        Err(e) => Err(e),\n        Ok(()) => {\n            tx.commit().await?;\n        }\n    }\n    self.load(id).await?;\n    Ok(())\n}",
                1,
            ),
            // A branch that commits and returns early leaves nothing for the next branch.
            (
                "async fn f() -> Result<(), E> {\n    match res {\n        Ok(()) => {\n            tx.commit().await?;\n            return Ok(());\n        }\n        Err(e) => {\n            self.load_me().await?;\n        }\n    }\n    Ok(())\n}",
                0,
            ),
            // A tail or returned `.await.map_err(...)` propagates to the caller too.
            (
                "async fn f() -> Result<(), E> {\n    tx.commit().await?;\n    self.load(id).await.map_err(E::from)\n}",
                1,
            ),
            (
                "async fn f() -> Result<(), E> {\n    tx.commit().await?;\n    return self.load(id).await.map_err(E::from);\n}",
                1,
            ),
            // A `match` after a commit, or matching the commit result itself, keeps the commit live.
            (
                "async fn f() -> Result<(), E> {\n    tx.commit().await?;\n    match notice {\n        Some(n) => log(n),\n        None => {}\n    }\n    self.load_me(&self.pool).await?;\n    Ok(())\n}",
                1,
            ),
            (
                "async fn f() -> Result<(), E> {\n    match tx.commit().await {\n        Ok(()) => {}\n        Err(e) => return Err(e),\n    }\n    self.load_me(&self.pool).await?;\n    Ok(())\n}",
                1,
            ),
        ] {
            assert_eq!(
                scan_source(source).post_commit_awaits.len(),
                expected,
                "{source}"
            );
        }
    }
}
