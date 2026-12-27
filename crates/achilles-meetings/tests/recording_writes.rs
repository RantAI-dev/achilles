#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Verifies that `meeting_recordings.status` and `meeting_recordings.ended_at` are only
//! written in `achilles-meetings/src/recordings/transitions.rs` and its `composing` module, that
//! server objects are registered only from the allowed files (see
//! `egress_keys_register_only_by_the_recording_hash_worker`), that every start names the
//! `egress` recorder (see `every_start_outside_tests_names_the_egress_recorder`), and that no
//! code but the control module names the calls of a recorder worker (see
//! `only_the_control_module_names_the_calls_of_a_recorder_worker`).

use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Eq)]
struct Violation {
    line: usize,
    reason: String,
}

#[derive(Debug)]
enum Token {
    Word(String, usize),
    Delim(char),
}

fn byte_at(bytes: &[u8], idx: usize) -> Option<u8> {
    bytes.get(idx).copied()
}

/// Length of the char literal that starts at `idx` (a `'`), or `None` for a lifetime.
fn char_literal_len(src: &str, idx: usize) -> Option<usize> {
    let body = src.get(idx + 1..)?;
    let first = body.chars().next()?;
    if first == '\\' {
        // The escaped character itself may be a quote, so look for the close after it.
        return Some(body.get(2..)?.find('\'')? + 4);
    }
    let close = first.len_utf8();
    (body.as_bytes().get(close) == Some(&b'\'')).then_some(close + 2)
}

fn normalize_with_lines(src: &str) -> (String, Vec<usize>) {
    let bytes = src.as_bytes();
    let mut norm = String::with_capacity(bytes.len());
    let mut lines = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let mut line = 1usize;

    #[derive(Clone, Copy)]
    enum State {
        Code,
        Str,
        RawStr(usize),
        LineComment,
        BlockComment,
    }
    let mut state = State::Code;

    let push = |norm: &mut String, lines: &mut Vec<usize>, ch: char, ln: usize| {
        // One byte per `lines` entry, or a word near the end of the file loses its line.
        norm.push(if ch.is_ascii() { ch } else { '?' });
        lines.push(ln);
    };
    let push_space = |norm: &mut String, lines: &mut Vec<usize>, ln: usize| {
        if !norm.ends_with(' ') {
            norm.push(' ');
            lines.push(ln);
        }
    };

    while let Some(b) = byte_at(bytes, i) {
        match state {
            State::LineComment => {
                if b == b'\n' {
                    line += 1;
                    push_space(&mut norm, &mut lines, line);
                    state = State::Code;
                }
                i += 1;
            }
            State::BlockComment => {
                if b == b'*' && byte_at(bytes, i + 1) == Some(b'/') {
                    i += 2;
                    push_space(&mut norm, &mut lines, line);
                    state = State::Code;
                } else {
                    if b == b'\n' {
                        line += 1;
                    }
                    i += 1;
                }
            }
            State::RawStr(hashes) => {
                if b == b'"' {
                    let matched = (0..hashes)
                        .take_while(|k| byte_at(bytes, i + 1 + k) == Some(b'#'))
                        .count();
                    if matched == hashes {
                        push(&mut norm, &mut lines, '"', line);
                        i += 1 + hashes;
                        state = State::Code;
                    } else {
                        push_space(&mut norm, &mut lines, line);
                        i += 1;
                    }
                } else if b == b'\\' && matches!(byte_at(bytes, i + 1), Some(b'\n' | b'\r')) {
                    i += 1;
                    if byte_at(bytes, i) == Some(b'\r') && byte_at(bytes, i + 1) == Some(b'\n') {
                        i += 1;
                    }
                    if byte_at(bytes, i) == Some(b'\n') {
                        line += 1;
                        i += 1;
                    }
                    push_space(&mut norm, &mut lines, line);
                } else if b.is_ascii_whitespace() {
                    if b == b'\n' {
                        line += 1;
                    }
                    push_space(&mut norm, &mut lines, line);
                    i += 1;
                } else {
                    push(&mut norm, &mut lines, b.to_ascii_lowercase() as char, line);
                    i += 1;
                }
            }
            State::Str => {
                if b == b'\\' {
                    if matches!(byte_at(bytes, i + 1), Some(b'\n' | b'\r')) {
                        i += 1;
                        if byte_at(bytes, i) == Some(b'\r') && byte_at(bytes, i + 1) == Some(b'\n')
                        {
                            i += 1;
                        }
                        if byte_at(bytes, i) == Some(b'\n') {
                            line += 1;
                            i += 1;
                        }
                        while matches!(byte_at(bytes, i), Some(b' ' | b'\t')) {
                            i += 1;
                        }
                        push_space(&mut norm, &mut lines, line);
                    } else if byte_at(bytes, i + 1).is_some() {
                        push_space(&mut norm, &mut lines, line);
                        i += 2;
                    } else {
                        i += 1;
                    }
                } else if b == b'"' {
                    push(&mut norm, &mut lines, '"', line);
                    i += 1;
                    state = State::Code;
                } else if b.is_ascii_whitespace() {
                    if b == b'\n' {
                        line += 1;
                    }
                    push_space(&mut norm, &mut lines, line);
                    i += 1;
                } else {
                    push(&mut norm, &mut lines, b.to_ascii_lowercase() as char, line);
                    i += 1;
                }
            }
            State::Code => {
                if b == b'/' && byte_at(bytes, i + 1) == Some(b'/') {
                    i += 2;
                    state = State::LineComment;
                } else if b == b'/' && byte_at(bytes, i + 1) == Some(b'*') {
                    i += 2;
                    state = State::BlockComment;
                } else if b == b'r' {
                    let hashes = (i + 1..)
                        .take_while(|&j| byte_at(bytes, j) == Some(b'#'))
                        .count();
                    if byte_at(bytes, i + 1 + hashes) == Some(b'"') {
                        push(&mut norm, &mut lines, '"', line);
                        i += 2 + hashes;
                        state = State::RawStr(hashes);
                    } else {
                        push(&mut norm, &mut lines, 'r', line);
                        i += 1;
                    }
                } else if b == b'\''
                    && let Some(len) = char_literal_len(src, i)
                {
                    push_space(&mut norm, &mut lines, line);
                    i += len;
                } else if b == b'"' {
                    push(&mut norm, &mut lines, '"', line);
                    i += 1;
                    state = State::Str;
                } else if b.is_ascii_whitespace() {
                    if b == b'\n' {
                        line += 1;
                    }
                    push_space(&mut norm, &mut lines, line);
                    i += 1;
                } else {
                    push(&mut norm, &mut lines, b.to_ascii_lowercase() as char, line);
                    i += 1;
                }
            }
        }
    }

    (norm, lines)
}

fn tokenize(norm: &str, lines: &[usize]) -> Vec<Token> {
    let bytes = norm.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0;

    while let Some(b) = byte_at(bytes, i) {
        if b == b' ' {
            i += 1;
        } else if b.is_ascii_alphanumeric() || b == b'_' {
            let start = i;
            while byte_at(bytes, i).is_some_and(|c| c.is_ascii_alphanumeric() || c == b'_') {
                i += 1;
            }
            if let (Some(slice), Some(&ln)) = (norm.get(start..i), lines.get(start)) {
                tokens.push(Token::Word(slice.to_owned(), ln));
            }
        } else {
            // A `'` is a plain delimiter: an apostrophe in a string must not hide what follows.
            tokens.push(Token::Delim(b as char));
            i += 1;
        }
    }
    tokens
}

fn word_at(tokens: &[Token], idx: usize) -> Option<(&str, usize)> {
    match tokens.get(idx) {
        Some(Token::Word(w, ln)) => Some((w.as_str(), *ln)),
        _ => None,
    }
}

fn is_delim(tokens: &[Token], idx: usize, ch: char) -> bool {
    matches!(tokens.get(idx), Some(Token::Delim(c)) if *c == ch)
}

fn table_at(tokens: &[Token], idx: usize) -> Option<(&str, usize)> {
    let mut j = idx;
    if let Some(("only", _)) = word_at(tokens, j) {
        j += 1;
    }
    loop {
        let segment = if is_delim(tokens, j, '{') {
            while !is_delim(tokens, j, '}') {
                tokens.get(j)?;
                j += 1;
            }
            "{"
        } else {
            word_at(tokens, j)?.0
        };
        if !is_delim(tokens, j + 1, '.') {
            return Some((segment, j + 1));
        }
        j += 2;
    }
}

fn scan_set_list_for_column(
    tokens: &[Token],
    start: usize,
    column: &str,
    reason: &str,
    violations: &mut Vec<Violation>,
) {
    let mut j = start;
    let mut depth = 0usize;
    let mut expect_lhs = true;
    let mut in_tuple_lhs = false;

    while let Some(tok) = tokens.get(j) {
        match tok {
            Token::Delim(';' | '"') if depth == 0 => break,
            Token::Delim('(') => {
                if depth == 0 && expect_lhs {
                    in_tuple_lhs = true;
                }
                depth += 1;
            }
            Token::Delim(')') => {
                if depth == 0 {
                    break;
                }
                depth -= 1;
                if depth == 0 {
                    in_tuple_lhs = false;
                }
            }
            Token::Delim(',') if depth == 0 => {
                expect_lhs = true;
            }
            Token::Delim('=') if depth == 0 => {
                expect_lhs = false;
            }
            Token::Word(w, ln) => {
                if depth == 0 && matches!(w.as_str(), "where" | "from" | "returning") {
                    break;
                }
                if ((depth == 0 && expect_lhs) || (depth == 1 && in_tuple_lhs)) && w == column {
                    violations.push(Violation {
                        line: *ln,
                        reason: reason.to_owned(),
                    });
                }
            }
            Token::Delim(_) => {}
        }
        j += 1;
    }
}

fn scan_text(src: &str, allow_writes: bool) -> Vec<Violation> {
    if allow_writes {
        return Vec::new();
    }
    let (norm, lines) = normalize_with_lines(src);
    let tokens = tokenize(&norm, &lines);
    let mut violations = Vec::new();
    let mut i = 0;

    while i < tokens.len() {
        if let Some(("insert", ln)) = word_at(&tokens, i)
            && let Some(("into", _)) = word_at(&tokens, i + 1)
            && let Some(("meeting_recordings", _)) = table_at(&tokens, i + 2)
        {
            violations.push(Violation {
                line: ln,
                reason: "INSERT INTO meeting_recordings outside transitions.rs".to_owned(),
            });
        }

        if let Some(("merge", ln)) = word_at(&tokens, i)
            && let Some(("into", _)) = word_at(&tokens, i + 1)
            && let Some(("meeting_recordings", _)) = table_at(&tokens, i + 2)
        {
            violations.push(Violation {
                line: ln,
                reason: "MERGE INTO meeting_recordings outside transitions.rs".to_owned(),
            });
        }

        if let Some(("update", _)) = word_at(&tokens, i)
            && let Some((table, after)) = table_at(&tokens, i + 1)
            && table == "meeting_recordings"
        {
            let mut j = after;
            if let Some(("as", _)) = word_at(&tokens, j) {
                j += 1;
            }
            if let Some((next_w, _)) = word_at(&tokens, j)
                && next_w != "set"
            {
                j += 1;
            }
            if let Some(("set", _)) = word_at(&tokens, j) {
                scan_set_list_for_column(
                    &tokens,
                    j + 1,
                    "status",
                    "SET list writes meeting_recordings.status",
                    &mut violations,
                );
                scan_set_list_for_column(
                    &tokens,
                    j + 1,
                    "ended_at",
                    "SET list writes meeting_recordings.ended_at",
                    &mut violations,
                );
            }
        }

        i += 1;
    }

    violations
}

fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), Box<dyn Error>> {
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_dir() {
            collect_rs_files(&path, out)?;
        } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
            out.push(path);
        }
    }
    Ok(())
}

#[test]
fn scan_rejects_recording_status_and_ended_at_writes_and_allows_other_updates_and_tables() {
    for forbidden in [
        "INSERT INTO meeting_recordings (id, status) VALUES ($1, 'starting')",
        "INSERT INTO public.meeting_recordings (id, status) VALUES ($1, 'starting')",
        "UPDATE meeting_recordings SET status = 'recording' WHERE id = $1",
        "UPDATE public.meeting_recordings AS r SET updated_at = now(), status = 'failed' WHERE id = $1",
        "UPDATE ONLY meeting_recordings SET \"status\" = 'stopping' WHERE id = $1",
        "UPDATE meeting_recordings SET (updated_at, status) = (now(), 'failed') WHERE id = $1",
        "MERGE INTO meeting_recordings USING s ON true WHEN MATCHED THEN UPDATE SET status = 'failed'",
        "UPDATE meeting_recordings SET ended_at = now() WHERE id = $1",
        "UPDATE \"meeting_recordings\" SET \"ended_at\" = now() WHERE id = $1",
        "-- don't lock the row\nUPDATE meeting_recordings SET status = 'failed' WHERE id = $1",
        "UPDATE meeting_recordings SET end_reason = 'it''s, lost', ended_at = now() WHERE id = $1",
        "UPDATE meeting_recordings SET (updated_at, ended_at) = (now(), now()) WHERE id = $1",
        "UPDATE public.meeting_recordings AS r SET end_reason = 'egress_lost', ended_at = NULL WHERE id = $1",
    ] {
        assert_eq!(
            scan_text(&format!("r#\"{forbidden}\"#"), false).len(),
            1,
            "{forbidden}"
        );
    }
    assert_eq!(
        scan_text(
            "\"UPDATE meeting_recordings SET \\\"status\\\" = 'stopping' WHERE id = $1\"",
            false
        )
        .len(),
        1
    );

    for allowed in [
        "UPDATE meetings SET status = 'live' WHERE id = $1",
        "UPDATE meetings SET ended_at = now() WHERE id = $1",
        "UPDATE blobs SET status = 'ready' WHERE id = $1",
        "UPDATE meeting_recordings SET updated_at = CASE WHEN ended_at IS NULL THEN now() ELSE ended_at END WHERE id = $1",
        "SELECT ended_at FROM meeting_recordings WHERE ended_at > now() - interval '24 hours'",
        "UPDATE meeting_recordings SET processing_lease_until = now(), processing_attempts = processing_attempts + 1 WHERE id = $1 AND status = 'processing'",
        "UPDATE meeting_recordings SET egress_id = $2, updated_at = now() WHERE id = $1 AND egress_id IS NULL",
        "UPDATE meeting_recordings SET updated_at = CASE WHEN status = 'processing' THEN now() ELSE updated_at END WHERE id = $1",
        "SELECT status FROM meeting_recordings WHERE status = 'starting'",
        "DELETE FROM meeting_recordings WHERE id = $1 AND status IN ('ready', 'failed')",
    ] {
        assert!(
            scan_text(&format!("\"{allowed}\""), false).is_empty(),
            "{allowed}"
        );
    }
}

#[test]
fn crates_only_write_recording_status_and_ended_at_in_transitions() -> Result<(), Box<dyn Error>> {
    let crates_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .ok_or("crates dir missing")?;
    let mut rs_files = Vec::new();
    for entry in fs::read_dir(crates_dir)? {
        let src_dir = entry?.path().join("src");
        if src_dir.is_dir() {
            collect_rs_files(&src_dir, &mut rs_files)?;
        }
    }
    rs_files.sort();
    assert!(!rs_files.is_empty());

    let owners = [
        crates_dir.join("achilles-meetings/src/recordings/transitions.rs"),
        crates_dir.join("achilles-meetings/src/recordings/transitions/composing.rs"),
    ];
    let mut all_violations = Vec::new();
    for path in rs_files {
        let src = fs::read_to_string(&path)?;
        for v in scan_text(&src, owners.contains(&path)) {
            all_violations.push(format!("{}:{}: {}", path.display(), v.line, v.reason));
        }
    }

    assert!(
        all_violations.is_empty(),
        "forbidden recording status SQL writes found:\n{}",
        all_violations.join("\n")
    );
    Ok(())
}

/// Names that put a server object in `blobs`, each with the only production files (relative
/// to `crates/`) that may mention it: where it is defined, and the recording hash worker's path.
const EGRESS_REGISTRATION_FUNCTIONS: [(&str, &[&str]); 4] = [
    (
        "register_server_object",
        &["achilles-blobs/src/service/server_object.rs"],
    ),
    (
        "insert_server_object_in_tx",
        &["achilles-blobs/src/service/server_object.rs"],
    ),
    (
        "insert_verified_object_in_tx",
        &[
            "achilles-blobs/src/service/server_object.rs",
            "achilles-server/src/recordings/blob_store.rs",
        ],
    ),
    (
        "insert_blob",
        &[
            "achilles-meetings/src/recordings/hash_worker.rs",
            "achilles-meetings/src/recordings/store.rs",
            "achilles-server/src/recordings/blob_store.rs",
        ],
    ),
];

/// Production files that may hold an `INSERT INTO blobs` statement.
const BLOB_INSERT_FILES: [&str; 4] = [
    "achilles-blobs/src/service.rs",
    "achilles-blobs/src/service/multipart_start.rs",
    "achilles-blobs/src/service/server_object.rs",
    "achilles-blobs/src/service/trusted_write.rs",
];

/// If a `#[cfg(test)] mod name {` attribute starts at `idx`, returns the index of its `{`.
fn cfg_test_mod_open_brace(tokens: &[Token], idx: usize) -> Option<usize> {
    if !is_delim(tokens, idx, '#') || !is_delim(tokens, idx + 1, '[') {
        return None;
    }
    if word_at(tokens, idx + 2).map(|(w, _)| w) != Some("cfg") {
        return None;
    }
    if !is_delim(tokens, idx + 3, '(') || word_at(tokens, idx + 4).map(|(w, _)| w) != Some("test") {
        return None;
    }
    let mut j = idx + 5;
    // Skip any further `cfg` arguments, then the closing `)]`.
    let mut depth = 1usize;
    while let Some(tok) = tokens.get(j) {
        match tok {
            Token::Delim('(') => depth += 1,
            Token::Delim(')') => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            _ => {}
        }
        j += 1;
    }
    if !is_delim(tokens, j, ')') || !is_delim(tokens, j + 1, ']') {
        return None;
    }
    j += 2;
    if word_at(tokens, j).map(|(w, _)| w) != Some("mod") {
        return None;
    }
    j += 1;
    // Skip the module name (and any `::` path segments are not valid here).
    let _ = word_at(tokens, j)?;
    j += 1;
    if is_delim(tokens, j, '{') {
        Some(j)
    } else {
        None
    }
}

/// The index of the `}` that closes the block opened by the `{` at `open`, braces balanced. A
/// brace inside a string does not count.
fn block_end(tokens: &[Token], open: usize) -> usize {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut j = open;
    while let Some(tok) = tokens.get(j) {
        match tok {
            Token::Delim('"') => in_string = !in_string,
            _ if in_string => {}
            Token::Delim('{') => depth += 1,
            Token::Delim('}') => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            _ => {}
        }
        j += 1;
    }
    j
}

/// `file` is the path relative to `crates/`.
fn scan_egress_registration(src: &str, file: &str) -> Vec<Violation> {
    let (norm, lines) = normalize_with_lines(src);
    let tokens = tokenize(&norm, &lines);
    let mut violations = Vec::new();
    let mut i = 0;

    while i < tokens.len() {
        if let Some(open) = cfg_test_mod_open_brace(&tokens, i) {
            // Skip the whole `#[cfg(test)] mod … { … }` block.
            i = block_end(&tokens, open) + 1;
            continue;
        }
        if let Some((w, ln)) = word_at(&tokens, i)
            && EGRESS_REGISTRATION_FUNCTIONS
                .iter()
                .any(|(name, files)| *name == w && !files.contains(&file))
        {
            violations.push(Violation {
                line: ln,
                reason: format!(
                    "calls {w}: a key under `egress/` may be registered only by the \
                     recording hash worker"
                ),
            });
        }
        if let Some(("insert", ln)) = word_at(&tokens, i)
            && let Some(("into", _)) = word_at(&tokens, i + 1)
            && let Some(("blobs", _)) = table_at(&tokens, i + 2)
            && !BLOB_INSERT_FILES.contains(&file)
        {
            violations.push(Violation {
                line: ln,
                reason: "INSERT INTO blobs outside achilles-blobs".to_owned(),
            });
        }
        i += 1;
    }

    violations
}

#[test]
fn scan_rejects_new_egress_registration_callers_and_skips_cfg_test_modules() {
    const OTHER_FILE: &str = "achilles-message/src/service.rs";
    for forbidden in [
        "let blob = svc.register_server_object(org_id, key, name, ct, 1024).await;",
        "svc.insert_server_object_in_tx(&mut tx, input).await",
        "svc.insert_verified_object_in_tx(&mut tx, input).await",
        "#[cfg(test)] mod tests { fn t() { svc.register_server_object(a, b, c, d, e); } } \
         svc.insert_verified_object_in_tx(&mut tx, input).await",
        "store.insert_blob(&mut tx, input).await",
        "#[cfg(test)] mod tests { const OPEN: &str = \"{\"; } fn f() { svc.insert_blob(a); }",
        "sqlx::query(\"INSERT INTO blobs (id, status) VALUES ($1, 'ready')\")",
        "fn n() -> &'static str { svc.register_server_object(a); } fn f<'a>(x: &'a str) {}",
        "let q = '\"'; svc.register_server_object(a); let r = '\"';",
        "let q = '\\''; svc.register_server_object(a); let r = '\\\\';",
        "let s = \"éééééééééé\"; svc.insert_blob(a)",
    ] {
        assert_eq!(
            scan_egress_registration(forbidden, OTHER_FILE).len(),
            1,
            "{forbidden}"
        );
    }
    for allowed in [
        "#[cfg(test)] mod tests { fn t() { svc.register_server_object(a, b, c, d, e); } }",
        "let blob = svc.verify_server_object(key, ct, 1024).await;",
        "let q = '\"'; // register_server_object",
    ] {
        assert!(
            scan_egress_registration(allowed, OTHER_FILE).is_empty(),
            "{allowed}"
        );
    }
    // A file is allowed its own names only.
    let adapter = "achilles-server/src/recordings/blob_store.rs";
    assert!(scan_egress_registration("svc.insert_verified_object_in_tx(a)", adapter).is_empty());
    assert_eq!(
        scan_egress_registration("svc.register_server_object(a)", adapter).len(),
        1
    );
}

#[test]
fn egress_keys_register_only_by_the_recording_hash_worker() -> Result<(), Box<dyn Error>> {
    let crates_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .ok_or("crates dir missing")?;
    let mut rs_files = Vec::new();
    for entry in fs::read_dir(crates_dir)? {
        let src_dir = entry?.path().join("src");
        if src_dir.is_dir() {
            collect_rs_files(&src_dir, &mut rs_files)?;
        }
    }
    rs_files.sort();
    assert!(!rs_files.is_empty());

    let mut all_violations = Vec::new();
    for path in rs_files {
        let rel = path
            .strip_prefix(crates_dir)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        let src = fs::read_to_string(&path)?;
        for v in scan_egress_registration(&src, &rel) {
            all_violations.push(format!("{}:{}: {}", path.display(), v.line, v.reason));
        }
    }

    assert!(
        all_violations.is_empty(),
        "forbidden egress registration calls found (a key under `egress/` may be \
         registered only by the recording hash worker):\n{}",
        all_violations.join("\n")
    );
    Ok(())
}

/// The file whose `for_test` module wraps the transitions for integration tests.
const FOR_TEST_FILE: &str = "achilles-meetings/src/recordings/mod.rs";

/// The index after the last token of the call whose `(` is at `open`, and whether its last
/// argument is `StartBackend::Egress`, written out.
fn last_argument_is_egress(tokens: &[Token], open: usize) -> (usize, bool) {
    let mut depth = 0usize;
    let mut last_arg_start = open + 1;
    let mut end = open;
    let mut j = open;
    while let Some(tok) = tokens.get(j) {
        match tok {
            Token::Delim('(' | '[' | '{') => depth += 1,
            Token::Delim(')' | ']' | '}') => {
                depth -= 1;
                if depth == 0 {
                    end = j;
                    break;
                }
            }
            // A comma before the closing bracket ends the last argument and starts none.
            Token::Delim(',') if depth == 1 && !is_delim(tokens, j + 1, ')') => {
                last_arg_start = j + 1;
            }
            _ => {}
        }
        j += 1;
    }
    let mut arg_end = end;
    if arg_end > 0 && is_delim(tokens, arg_end - 1, ',') {
        arg_end -= 1;
    }
    let is_egress = arg_end == last_arg_start + 4
        && word_at(tokens, last_arg_start).map(|(w, _)| w) == Some("startbackend")
        && is_delim(tokens, last_arg_start + 1, ':')
        && is_delim(tokens, last_arg_start + 2, ':')
        && word_at(tokens, last_arg_start + 3).map(|(w, _)| w) == Some("egress");
    (end + 1, is_egress)
}

/// The file of the start handler, the one place that may choose a recorder.
const START_FILE: &str = "achilles-meetings/src/recordings/service.rs";

/// Finds starts that could name another recorder than `egress`: a call of `insert_starting`
/// whose last argument is not `StartBackend::Egress` as written, save one such call in
/// [`START_FILE`], and any use of the wrapper that starts a `rust` recording. `file` is the path relative to `crates/`. Inline test modules are
/// skipped, and so is the `for_test` module of [`FOR_TEST_FILE`].
fn scan_start_backend(src: &str, file: &str) -> Vec<Violation> {
    let (norm, lines) = normalize_with_lines(src);
    let tokens = tokenize(&norm, &lines);
    let mut violations = Vec::new();
    let mut may_choose = file == START_FILE;
    let mut i = 0;

    while i < tokens.len() {
        if let Some(open) = cfg_test_mod_open_brace(&tokens, i) {
            i = block_end(&tokens, open) + 1;
            continue;
        }
        if file == FOR_TEST_FILE
            && word_at(&tokens, i).map(|(w, _)| w) == Some("mod")
            && word_at(&tokens, i + 1).map(|(w, _)| w) == Some("for_test")
            && is_delim(&tokens, i + 2, '{')
        {
            i = block_end(&tokens, i + 2) + 1;
            continue;
        }
        if let Some(("insert_starting_rust", ln)) = word_at(&tokens, i) {
            violations.push(Violation {
                line: ln,
                reason: "uses insert_starting_rust: nothing outside the tests starts a `rust` \
                         recording"
                    .to_owned(),
            });
        }
        if let Some(("insert_starting", ln)) = word_at(&tokens, i)
            && is_delim(&tokens, i + 1, '(')
            && (i == 0 || word_at(&tokens, i - 1).map(|(w, _)| w) != Some("fn"))
        {
            let (after, is_egress) = last_argument_is_egress(&tokens, i + 1);
            if !is_egress && !std::mem::take(&mut may_choose) {
                violations.push(Violation {
                    line: ln,
                    reason: "calls insert_starting without `StartBackend::Egress` as its last \
                             argument"
                        .to_owned(),
                });
            }
            i = after;
            continue;
        }
        i += 1;
    }

    violations
}

#[test]
fn scan_rejects_a_start_that_does_not_name_the_egress_recorder() {
    const OTHER_FILE: &str = "achilles-server/src/meetings/recordings.rs";
    for forbidden in [
        "insert_starting(&mut tx, &new, StartBackend::Rust { key_salt: &salt, master_key_id: id }).await",
        "insert_starting(&mut tx, &new, backend).await",
        "insert_starting(&mut tx, &new, self.backend()).await",
        "insert_starting(&mut tx, &new, pick(StartBackend::Egress)).await",
        "insert_starting(&mut tx, &NewRecording { id, org_id }, if on { rust } else { StartBackend::Egress })",
        "insert_starting(&mut tx, &new)",
        "transitions::insert_starting(conn, new, StartBackend :: Rust { key_salt, master_key_id }).await",
        "insert_starting_rust(&mut tx, &new, &salt, id).await",
        "for_test::insert_starting_rust(&mut tx, &new, &salt, id).await",
        "#[cfg(test)] mod tests { fn t() { insert_starting(a, b, StartBackend::Rust { .. }); } } \
         insert_starting(a, b, c)",
        "mod for_test { fn f() {} } fn g() { insert_starting(a, b, c); }",
    ] {
        assert_eq!(
            scan_start_backend(forbidden, OTHER_FILE).len(),
            1,
            "{forbidden}"
        );
    }
    for allowed in [
        "insert_starting(&mut tx, &new, StartBackend::Egress).await",
        "insert_starting(\n    &mut tx,\n    &NewRecording { id, org_id },\n    StartBackend::Egress,\n)\n.await",
        "super::transitions::insert_starting(conn, new, StartBackend :: Egress).await",
        "pub(crate) async fn insert_starting(conn: &mut PgConnection, new: &NewRecording, backend: StartBackend<'_>) {}",
        "#[cfg(test)] mod tests { fn t() { insert_starting(a, b, StartBackend::Rust { .. }); } }",
        "assert!(inserted, \"expected insert_starting to succeed\");",
        "// insert_starting(a, b, StartBackend::Rust { .. })",
    ] {
        assert!(
            scan_start_backend(allowed, OTHER_FILE).is_empty(),
            "{allowed}"
        );
    }
    // Only the wrappers for integration tests may start a `rust` recording, and only in their file.
    let wrappers = "pub mod for_test { pub async fn insert_starting_rust() { \
                    insert_starting(conn, new, StartBackend::Rust { key_salt, master_key_id }) } }";
    assert!(scan_start_backend(wrappers, FOR_TEST_FILE).is_empty());
    assert_eq!(scan_start_backend(wrappers, OTHER_FILE).len(), 2);

    // The start handler chooses in one call. A second one, or the wrapper, fails there too.
    let chosen = "insert_starting(&mut tx, &new, backend).await;";
    assert!(scan_start_backend(chosen, START_FILE).is_empty());
    let named = "insert_starting(&mut tx, &new, StartBackend::Egress).await;";
    assert!(scan_start_backend(&format!("{named} {chosen} {named}"), START_FILE).is_empty());
    for twice in [
        format!("{chosen} {chosen}"),
        format!("{chosen} {named} insert_starting(&mut tx, &new, StartBackend::Rust {{ .. }});"),
        format!("{chosen} insert_starting_rust(&mut tx, &new, &salt, id).await;"),
    ] {
        assert_eq!(scan_start_backend(&twice, START_FILE).len(), 1, "{twice}");
    }
}

/// Which recorder the start handler chooses is shown by behaviour: without a keyring it starts
/// `egress` (`an_egress_recording_never_meets_composing_or_the_tables_of_a_rust_recording`), with
/// one it starts `rust` (`a_rust_start_answers_starting_and_calls_no_plane`).
#[test]
fn only_the_start_handler_may_choose_another_recorder_than_egress() -> Result<(), Box<dyn Error>> {
    let crates_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .ok_or("crates dir missing")?;
    let mut rs_files = Vec::new();
    for entry in fs::read_dir(crates_dir)? {
        let src_dir = entry?.path().join("src");
        if src_dir.is_dir() {
            collect_rs_files(&src_dir, &mut rs_files)?;
        }
    }
    rs_files.sort();
    assert!(!rs_files.is_empty());

    let mut all_violations = Vec::new();
    let mut calls = 0usize;
    for path in rs_files {
        let rel = path
            .strip_prefix(crates_dir)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        let src = fs::read_to_string(&path)?;
        calls += src.matches("insert_starting(").count();
        for v in scan_start_backend(&src, &rel) {
            all_violations.push(format!("{}:{}: {}", path.display(), v.line, v.reason));
        }
    }

    // The start handler calls it, so a scan that sees no call at all reads the wrong files.
    assert!(calls > 0, "no call of insert_starting was scanned");
    assert!(
        all_violations.is_empty(),
        "a start outside the start handler that could name another recorder than `egress`:\n{}",
        all_violations.join("\n")
    );
    Ok(())
}

/// The calls with which a recorder worker takes a capture and ends a capture or a compose.
const WORKER_CALLS: [&str; 3] = ["claim_capture", "finish_capture", "finish_compose"];

/// Where those calls are defined: the control module, as one file or as a directory.
fn is_control_file(file: &str) -> bool {
    file == "achilles-meetings/src/recordings/control.rs"
        || file.starts_with("achilles-meetings/src/recordings/control/")
}

/// Finds a use of a worker call outside the control module. `file` is the path relative to
/// `crates/`. Inline test modules are skipped.
fn scan_worker_calls(src: &str, file: &str) -> Vec<Violation> {
    if is_control_file(file) {
        return Vec::new();
    }
    let (norm, lines) = normalize_with_lines(src);
    let tokens = tokenize(&norm, &lines);
    let mut violations = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        if let Some(open) = cfg_test_mod_open_brace(&tokens, i) {
            i = block_end(&tokens, open) + 1;
            continue;
        }
        if let Some((w, ln)) = word_at(&tokens, i)
            && WORKER_CALLS.contains(&w)
        {
            violations.push(Violation {
                line: ln,
                reason: format!("names {w}: only a recorder worker calls it, and none exists yet"),
            });
        }
        i += 1;
    }
    violations
}

#[test]
fn scan_rejects_a_worker_call_outside_the_control_module() {
    const OTHER_FILE: &str = "achilles-meetings/src/recordings/reconcile.rs";
    const CONTROL: &str = "achilles-meetings/src/recordings/control";
    for forbidden in [
        "let grant = control.claim_capture(owner).await?;",
        "control.finish_capture(id, fence, end).await",
        "#[cfg(test)] mod tests { fn t() { c.claim_capture(o); } } c.finish_compose(i, f, r)",
    ] {
        let found = scan_worker_calls(forbidden, OTHER_FILE);
        assert_eq!(found.len(), 1, "{forbidden}");
    }
    for allowed in [
        "#[cfg(test)] mod tests { fn t() { control.claim_capture(owner); } }",
        "// finish_capture ends the capture\nlet lease = control.renew_capture(id, fence, true);",
        "control.claim_compose(owner).await",
    ] {
        assert!(
            scan_worker_calls(allowed, OTHER_FILE).is_empty(),
            "{allowed}"
        );
    }
    // The control module may be one file or a directory. No other file is taken for it.
    let call = "pub async fn finish_capture(&self) {}";
    assert!(scan_worker_calls(call, &format!("{CONTROL}.rs")).is_empty());
    assert!(scan_worker_calls(call, &format!("{CONTROL}/capture.rs")).is_empty());
    assert_eq!(scan_worker_calls(call, &format!("{CONTROL}s.rs")).len(), 1);
}

#[test]
fn only_the_control_module_names_the_calls_of_a_recorder_worker() -> Result<(), Box<dyn Error>> {
    let crates_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .ok_or("crates dir missing")?;
    let mut rs_files = Vec::new();
    for entry in fs::read_dir(crates_dir)? {
        let src_dir = entry?.path().join("src");
        if src_dir.is_dir() {
            collect_rs_files(&src_dir, &mut rs_files)?;
        }
    }
    let mut all_violations = Vec::new();
    let mut defined = 0usize;
    for path in rs_files {
        let rel = path.strip_prefix(crates_dir).unwrap_or(&path);
        let rel = rel.to_string_lossy().replace('\\', "/");
        let src = fs::read_to_string(&path)?;
        if is_control_file(&rel) {
            let fns = WORKER_CALLS.iter().map(|name| format!("fn {name}("));
            defined += fns.filter(|signature| src.contains(signature)).count();
        }
        for v in scan_worker_calls(&src, &rel) {
            all_violations.push(format!("{}:{}: {}", path.display(), v.line, v.reason));
        }
    }
    // The control module defines all three, so a scan that finds none reads the wrong files.
    assert_eq!(
        defined,
        WORKER_CALLS.len(),
        "the worker calls are not where they live"
    );
    assert!(
        all_violations.is_empty(),
        "a call of a recorder worker outside the control module:\n{}",
        all_violations.join("\n")
    );
    Ok(())
}
