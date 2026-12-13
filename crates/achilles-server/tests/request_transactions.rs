#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Mechanical check: a request opens its transaction with `achilles_db::begin_request`, so a
//! lock wait in a request gives up after 5 s instead of holding a pool connection without a
//! limit. This scan fails on a new unbounded begin outside a listed background site, and on a
//! write executed straight on a pool outside a listed exception.
//!
//! The bodies of `#[cfg(test)] mod` items are left out. It cannot catch a write on an acquired
//! connection, a generic executor, SQL held in a variable, or a request that calls a listed
//! background function.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

/// Background begins: relative file, exact finding count, why no request reaches the code.
const BEGIN_ALLOW: &[(&str, usize, &str)] = &[
    (
        "achilles-db/src/request_tx.rs",
        2,
        "the helper itself: its begin_with plus the BEGIN statement it sends",
    ),
    (
        "achilles-db/src/jobs/sweeper.rs",
        3,
        "background job sweeper; no request reaches it",
    ),
    (
        "achilles-db/src/outbox/dispatch.rs",
        2,
        "background outbox dispatcher, including the savepoint inside its transaction",
    ),
    (
        "achilles-notify/src/consumer.rs",
        1,
        "background notification consumer poll; no request reaches it",
    ),
    (
        "achilles-contacts/src/bootstrap.rs",
        1,
        "one-time organization bootstrap command; no request reaches it",
    ),
    (
        "achilles-blobs/src/service/trusted_write.rs",
        1,
        "trusted server-side writes such as seed-dev room photos; no request reaches it",
    ),
    (
        "achilles-server/src/seed_dev/apply.rs",
        3,
        "seed-dev command writes; no request reaches it",
    ),
];

/// Whole crates still pending migration to `begin_request`, with the reason.
const BEGIN_PENDING_CRATES: &[(&str, &str)] = &[
    (
        "achilles-calendar",
        "pending: calendar moves to begin_request in a later slice",
    ),
    (
        "achilles-meetings",
        "pending: meetings move to begin_request in a later slice",
    ),
];

/// Pool-direct writes: relative file, exact finding count, why the pool is acceptable there.
const POOL_WRITE_ALLOW: &[(&str, usize, &str)] = &[
    (
        "achilles-auth/src/service.rs",
        1,
        "the authenticate session touch: throttle and predicates inside a SKIP LOCKED subquery",
    ),
    (
        "achilles-message/src/service/read.rs",
        1,
        "seed-only seed_set_last_read_seq; no request reaches it",
    ),
    (
        "achilles-db/src/jobs/store.rs",
        1,
        "background sweeper pruning finished jobs on the pool",
    ),
    (
        "achilles-db/src/outbox/dispatch.rs",
        1,
        "background dispatcher closing write on the pool",
    ),
];

#[derive(Debug, PartialEq, Eq)]
struct BeginFinding {
    line: usize,
    pattern: &'static str,
}

#[derive(Debug, PartialEq, Eq)]
struct PoolWriteFinding {
    line: usize,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Scan {
    begins: Vec<BeginFinding>,
    pool_writes: Vec<PoolWriteFinding>,
}

/// Scans one source text: comments and `#[cfg(test)] mod` bodies are left out.
fn scan_source(source: &str) -> Scan {
    let cleaned = blank_test_mods(&strip_comments(source));
    let code_view = blank_strings(&cleaned);
    Scan {
        begins: find_begins(&cleaned, &code_view),
        pool_writes: find_pool_writes(&cleaned),
    }
}

fn find_begins(sql_view: &str, code_view: &str) -> Vec<BeginFinding> {
    let mut findings = Vec::new();
    for pattern in [
        ".begin(",
        ".begin_with(",
        ".try_begin",
        "Transaction::begin",
    ] {
        for pos in find_all(code_view, pattern) {
            findings.push(BeginFinding {
                line: line_of(code_view, pos),
                pattern,
            });
        }
    }
    for pos in word_positions(sql_view, "BEGIN") {
        findings.push(BeginFinding {
            line: line_of(sql_view, pos),
            pattern: "BEGIN",
        });
    }
    for pos in word_positions(sql_view, "START TRANSACTION") {
        findings.push(BeginFinding {
            line: line_of(sql_view, pos),
            pattern: "START TRANSACTION",
        });
    }
    findings.sort_by_key(|finding| finding.line);
    findings
}

fn find_all(haystack: &str, needle: &str) -> Vec<usize> {
    let mut positions = Vec::new();
    let mut from = 0;
    while let Some(rel) = haystack[from..].find(needle) {
        let pos = from + rel;
        positions.push(pos);
        from = pos + 1;
    }
    positions
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn word_positions(haystack: &str, word: &str) -> Vec<usize> {
    let bytes = haystack.as_bytes();
    find_all(haystack, word)
        .into_iter()
        .filter(|pos| {
            let before_ok = pos == &0 || !is_word_byte(bytes[pos - 1]);
            let after = pos + word.len();
            let after_ok = after >= bytes.len() || !is_word_byte(bytes[after]);
            before_ok && after_ok
        })
        .collect()
}

fn line_of(source: &str, pos: usize) -> usize {
    source.as_bytes()[..pos]
        .iter()
        .filter(|b| **b == b'\n')
        .count()
        + 1
}

/// Index just past the closing quote of the string starting at `start` (the opening quote).
fn skip_quoted(bytes: &[u8], start: usize) -> usize {
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => return i + 1,
            _ => i += 1,
        }
    }
    bytes.len()
}

/// Index just past a raw string starting at `start` (the `r`), if one starts there.
fn skip_raw_string(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'r') {
        return None;
    }
    let mut i = start + 1;
    let mut hashes = 0usize;
    while bytes.get(i) == Some(&b'#') {
        hashes += 1;
        i += 1;
    }
    if bytes.get(i) != Some(&b'"') {
        return None;
    }
    i += 1;
    while i < bytes.len() {
        if bytes[i] == b'"' && bytes[i + 1..].iter().take(hashes).all(|b| *b == b'#') {
            return Some(i + 1 + hashes);
        }
        i += 1;
    }
    Some(bytes.len())
}

/// Index just past a char literal starting at `start`, if one starts there. Lifetimes are none.
fn skip_char_literal(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'\'') {
        return None;
    }
    let mut i = start + 1;
    match bytes.get(i) {
        Some(b'\\') => {
            i += 1;
            if bytes.get(i) == Some(&b'u') && bytes.get(i + 1) == Some(&b'{') {
                i += 2;
                while i < bytes.len() && bytes[i] != b'}' {
                    i += 1;
                }
                i += 1;
            } else {
                i += 1;
            }
        }
        Some(c) if *c != b'\'' && *c != b'\n' => {
            // One byte only: a multi-byte char is left as a lifetime-shaped token, which the
            // scanners here only step over one byte at a time.
            i += 1;
        }
        _ => return None,
    }
    if bytes.get(i) == Some(&b'\'') {
        Some(i + 1)
    } else {
        None
    }
}

fn string_end_at(bytes: &[u8], i: usize) -> Option<usize> {
    if bytes[i] == b'"' {
        return Some(skip_quoted(bytes, i));
    }
    if bytes[i] == b'r' && (i == 0 || !is_word_byte(bytes[i - 1])) {
        return skip_raw_string(bytes, i);
    }
    None
}

fn blank_byte(out: &mut Vec<u8>, byte: u8) {
    out.push(if byte == b'\n' { b'\n' } else { b' ' });
}

/// Replaces every comment with spaces, keeping strings and newlines. Length is preserved.
fn strip_comments(source: &str) -> String {
    let bytes = source.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if let Some(end) = string_end_at(bytes, i) {
            out.extend_from_slice(&bytes[i..end]);
            i = end;
        } else if let Some(end) = skip_char_literal(bytes, i) {
            out.extend_from_slice(&bytes[i..end]);
            i = end;
        } else if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'/') {
            while i < bytes.len() && bytes[i] != b'\n' {
                blank_byte(&mut out, bytes[i]);
                i += 1;
            }
        } else if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
            let mut depth = 1usize;
            blank_byte(&mut out, b'/');
            blank_byte(&mut out, b'*');
            i += 2;
            while i < bytes.len() && depth > 0 {
                if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                    depth += 1;
                    blank_byte(&mut out, b'/');
                    blank_byte(&mut out, b'*');
                    i += 2;
                } else if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                    depth -= 1;
                    blank_byte(&mut out, b'*');
                    blank_byte(&mut out, b'/');
                    i += 2;
                } else {
                    blank_byte(&mut out, bytes[i]);
                    i += 1;
                }
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Replaces every string and char literal with spaces, keeping newlines. Length is preserved.
fn blank_strings(source: &str) -> String {
    let bytes = source.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let end = string_end_at(bytes, i).or_else(|| skip_char_literal(bytes, i));
        match end {
            Some(end) => {
                for byte in &bytes[i..end] {
                    blank_byte(&mut out, *byte);
                }
                i = end;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn blank_range(source: &str, start: usize, end: usize) -> String {
    let mut bytes = source.as_bytes().to_vec();
    for byte in &mut bytes[start..end] {
        if *byte != b'\n' {
            *byte = b' ';
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn skip_attributes(source: &str, mut i: usize) -> usize {
    loop {
        i = skip_ws(source.as_bytes(), i);
        if !source[i..].starts_with("#[") {
            return i;
        }
        match source[i..].find(']') {
            Some(rel) => i += rel + 1,
            None => return i,
        }
    }
}

fn matching_brace(bytes: &[u8], open: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut i = open;
    while i < bytes.len() {
        if let Some(end) = string_end_at(bytes, i).or_else(|| skip_char_literal(bytes, i)) {
            i = end;
            continue;
        }
        match bytes[i] {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// Blanks the body of each `#[cfg(test)] mod` item. A `#[cfg(test)]` single item keeps the
/// code around it, so findings after it still count.
fn blank_test_mods(source: &str) -> String {
    let mut text = source.to_owned();
    let mut search_from = 0usize;
    while search_from < text.len() {
        let Some(rel) = text[search_from..].find("#[cfg") else {
            break;
        };
        let attr_start = search_from + rel;
        let Some(close_rel) = text[attr_start..].find(']') else {
            break;
        };
        let attr_end = attr_start + close_rel + 1;
        let compact: String = text[attr_start..attr_end]
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        if compact != "#[cfg(test)]" {
            search_from = attr_end;
            continue;
        }
        let mut i = skip_attributes(&text, attr_end);
        if text[i..].starts_with("pub")
            && text[i + 3..]
                .chars()
                .next()
                .is_some_and(|c| !c.is_alphanumeric() && c != '_')
        {
            i = skip_ws(text.as_bytes(), i + 3);
            if text[i..].starts_with('(') {
                match text[i..].find(')') {
                    Some(paren_rel) => i = skip_ws(text.as_bytes(), i + paren_rel + 1),
                    None => {
                        search_from = attr_end;
                        continue;
                    }
                }
            }
        }
        let after_mod = i + 3;
        let is_mod = text[i..].starts_with("mod")
            && text[after_mod..]
                .chars()
                .next()
                .is_some_and(|c| c.is_whitespace());
        if !is_mod {
            search_from = attr_end;
            continue;
        }
        i = skip_ws(text.as_bytes(), after_mod);
        let ident_start = i;
        while i < text.len() && is_word_byte(text.as_bytes()[i]) {
            i += 1;
        }
        if i == ident_start {
            search_from = attr_end;
            continue;
        }
        i = skip_ws(text.as_bytes(), i);
        if text.as_bytes().get(i) != Some(&b'{') {
            search_from = attr_end;
            continue;
        }
        let Some(close) = matching_brace(text.as_bytes(), i) else {
            search_from = attr_end;
            continue;
        };
        text = blank_range(&text, attr_start, close + 1);
        search_from = attr_start;
    }
    text
}

fn matching_paren(bytes: &[u8], open: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut i = open;
    while i < bytes.len() {
        if let Some(end) = string_end_at(bytes, i).or_else(|| skip_char_literal(bytes, i)) {
            i = end;
            continue;
        }
        match bytes[i] {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// The closing paren of the call opened at `open`, and the semicolon ending its statement.
fn chain_bounds(bytes: &[u8], open: usize) -> Option<(usize, usize)> {
    let mut depth = 0usize;
    let mut query_close = None;
    let mut i = open;
    while i < bytes.len() {
        if let Some(end) = string_end_at(bytes, i).or_else(|| skip_char_literal(bytes, i)) {
            i = end;
            continue;
        }
        match bytes[i] {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 && query_close.is_none() {
                    query_close = Some(i);
                }
            }
            b';' if depth == 0 => return query_close.map(|close| (close, i)),
            _ => {}
        }
        i += 1;
    }
    query_close.map(|close| (close, bytes.len()))
}

/// Concatenated contents of the string literals between `from` and `to`.
fn string_contents(source: &str, from: usize, to: usize) -> String {
    let bytes = source.as_bytes();
    let mut content: Vec<u8> = Vec::new();
    let mut i = from;
    while i < to {
        if bytes[i] == b'"' {
            let end = skip_quoted(bytes, i).min(to);
            let mut j = i + 1;
            while j + 1 < end {
                if bytes[j] == b'\\' && bytes.get(j + 1) != Some(&b'\n') {
                    j += 1;
                }
                content.push(bytes[j]);
                j += 1;
            }
            i = end;
        } else if bytes[i] == b'r' && i + 1 < to && (i == 0 || !is_word_byte(bytes[i - 1])) {
            match skip_raw_string(&bytes[..to], i) {
                Some(end) => {
                    let mut j = i + 1;
                    while bytes[j] != b'"' {
                        j += 1;
                    }
                    let hashes = j - i - 1;
                    content.extend_from_slice(&bytes[j + 1..end - 1 - hashes]);
                    i = end;
                }
                None => i += 1,
            }
        } else {
            i += 1;
        }
    }
    String::from_utf8_lossy(&content).into_owned()
}

fn is_write_sql(sql: &str) -> bool {
    let lower = sql.to_lowercase();
    let has_word = lower
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|token| token == "insert" || token == "update" || token == "delete");
    let joined = lower.split_whitespace().collect::<Vec<_>>().join(" ");
    has_word || joined.contains("for update") || joined.contains("for share")
}

fn executor_arg(source: &str, from: usize, to: usize) -> Option<String> {
    let zone = &source[from..to];
    let mut best: Option<(usize, &'static str)> = None;
    for pattern in [
        ".execute(",
        ".fetch_one(",
        ".fetch_optional(",
        ".fetch_all(",
    ] {
        if let Some(rel) = zone.find(pattern) {
            if best.is_none_or(|(best_rel, _)| rel < best_rel) {
                best = Some((rel, pattern));
            }
        }
    }
    let (rel, pattern) = best?;
    let open = from + rel + pattern.len() - 1;
    let close = matching_paren(source.as_bytes(), open)?;
    Some(source[open + 1..close].to_owned())
}

fn is_pool_arg(arg: &str) -> bool {
    let normalized: String = arg.chars().filter(|c| !c.is_whitespace()).collect();
    normalized == "pool" || normalized == "&pool" || normalized.ends_with(".pool")
}

fn find_pool_writes(source: &str) -> Vec<PoolWriteFinding> {
    let mut findings = Vec::new();
    for start in find_all(source, "sqlx::query(") {
        let open = start + "sqlx::query".len();
        let Some((query_close, chain_end)) = chain_bounds(source.as_bytes(), open) else {
            continue;
        };
        if !is_write_sql(&string_contents(source, open + 1, query_close)) {
            continue;
        }
        let Some(arg) = executor_arg(source, query_close, chain_end) else {
            continue;
        };
        if is_pool_arg(&arg) {
            findings.push(PoolWriteFinding {
                line: line_of(source, start),
            });
        }
    }
    findings
}

fn crates_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("the server manifest sits inside the crates directory")
        .to_path_buf()
}

fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let mut entries: Vec<PathBuf> = std::fs::read_dir(dir)
        .expect("the crates directory is readable")
        .map(|entry| entry.expect("directory entries are readable").path())
        .collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            out.push(path);
        }
    }
}

fn compare_counts(
    problems: &mut Vec<String>,
    kind: &str,
    guidance: &str,
    actual: &BTreeMap<String, (usize, String)>,
    allow: &[(&str, usize, &str)],
) {
    let allow_map: BTreeMap<&str, (usize, &str)> = allow
        .iter()
        .map(|(file, count, reason)| (*file, (*count, *reason)))
        .collect();
    let mut files: BTreeSet<&str> = BTreeSet::new();
    files.extend(actual.keys().map(String::as_str));
    files.extend(allow_map.keys().copied());
    for file in files {
        let (expected, reason) = allow_map.get(file).copied().unwrap_or((0, ""));
        let (count, lines) = actual.get(file).cloned().unwrap_or((0, String::new()));
        if count != expected {
            let expected_text = if reason.is_empty() {
                "no row allows it".to_owned()
            } else {
                format!("{expected} ({reason})")
            };
            problems.push(format!(
                "{file}: {kind} count {count} at {lines}, expected {expected_text}. {guidance}"
            ));
        }
    }
}

#[test]
fn request_transactions_stay_bounded_and_pool_writes_are_listed() {
    let root = crates_root();
    let mut problems: Vec<String> = Vec::new();
    for (crate_name, reason) in BEGIN_PENDING_CRATES {
        if !root.join(crate_name).join("src").is_dir() {
            problems.push(format!(
                "pending row for {crate_name} ({reason}) names a crate that is not there"
            ));
        }
    }
    let mut files = Vec::new();
    collect_rs_files(&root, &mut files);
    let mut begin_actual: BTreeMap<String, (usize, String)> = BTreeMap::new();
    let mut pool_actual: BTreeMap<String, (usize, String)> = BTreeMap::new();
    for path in files {
        let rel = path
            .strip_prefix(&root)
            .expect("collected files sit under the crates directory")
            .to_string_lossy()
            .replace('\\', "/");
        let mut parts = rel.split('/');
        let crate_name = parts.next().unwrap_or_default();
        if parts.next() != Some("src") {
            continue;
        }
        if BEGIN_PENDING_CRATES
            .iter()
            .any(|(pending, _)| *pending == crate_name)
        {
            continue;
        }
        let text = std::fs::read_to_string(&path).expect("source files are readable");
        let scan = scan_source(&text);
        if !scan.begins.is_empty() {
            let lines = scan
                .begins
                .iter()
                .map(|finding| format!("line {} ({})", finding.line, finding.pattern))
                .collect::<Vec<_>>()
                .join(", ");
            begin_actual.insert(rel.clone(), (scan.begins.len(), lines));
        }
        if !scan.pool_writes.is_empty() {
            let lines = scan
                .pool_writes
                .iter()
                .map(|finding| format!("line {}", finding.line))
                .collect::<Vec<_>>()
                .join(", ");
            pool_actual.insert(rel.clone(), (scan.pool_writes.len(), lines));
        }
    }
    compare_counts(
        &mut problems,
        "begin",
        "Use achilles_db::begin_request for a request transaction, or add a row with a reason \
         when no request can reach the code.",
        &begin_actual,
        BEGIN_ALLOW,
    );
    compare_counts(
        &mut problems,
        "pool write",
        "Run the write in a request transaction opened with achilles_db::begin_request, or add \
         a row with a reason when no request can reach the code.",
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
    fn a_begin_in_normal_code_is_found() {
        let scan = scan_source("fn f() { let mut tx = self.pool.begin().await?; }");
        assert_eq!(scan.begins.len(), 1);
        assert_eq!(scan.begins[0].pattern, ".begin(");
    }

    #[test]
    fn a_begin_inside_a_cfg_test_mod_is_not_found() {
        let source = "#[cfg(test)]\n\
            mod tests {\n\
            \x20fn f() { let mut tx = self.pool.begin().await?; }\n\
            }\n";
        let scan = scan_source(source);
        assert_eq!(scan.begins.len(), 0);
    }

    #[test]
    fn a_begin_after_a_single_cfg_test_item_is_found() {
        let source =
            "#[cfg(test)]\nfn helper() {}\nfn f() { let mut tx = self.pool.begin().await?; }";
        let scan = scan_source(source);
        assert_eq!(scan.begins.len(), 1);
    }

    #[test]
    fn a_begin_in_a_comment_is_not_found() {
        let source = "// let mut tx = self.pool.begin().await?;\n\
            /* self.pool.begin() */\nfn f() {}";
        let scan = scan_source(source);
        assert_eq!(scan.begins.len(), 0);
    }

    #[test]
    fn a_pool_update_is_found() {
        let source = "let result = sqlx::query(\n    \"UPDATE t SET x = $1\",\n)\n.bind(1)\n.execute(&self.pool)\n.await?;";
        let scan = scan_source(source);
        assert_eq!(scan.pool_writes.len(), 1);
    }

    #[test]
    fn the_same_update_on_a_transaction_is_not_found() {
        let source = "let result = sqlx::query(\n    \"UPDATE t SET x = $1\",\n)\n.bind(1)\n.execute(&mut *tx)\n.await?;";
        let scan = scan_source(source);
        assert_eq!(scan.pool_writes.len(), 0);
    }

    #[test]
    fn a_select_on_a_pool_is_not_found() {
        let source = "let rows = sqlx::query(\"SELECT id FROM t\").fetch_all(&self.pool).await?;";
        let scan = scan_source(source);
        assert_eq!(scan.pool_writes.len(), 0);
    }
}
