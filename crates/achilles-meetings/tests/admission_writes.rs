//! Verifies that `meeting_participants` inserts / `admission_state` writes live only in
//! `achilles-meetings/src/admission.rs` and writes to `session_number`, `session_opened_at`, and
//! `meeting_participant_sessions` live only in `achilles-meetings/src/sessions.rs`.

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
    StrLit,
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn byte_at(bytes: &[u8], idx: usize) -> Option<u8> {
    bytes.get(idx).copied()
}

/// Strips Rust comments outside string literals, collapses whitespace and `\` line continuations,
/// lowercases ASCII, and tracks the 1-based original line number for every character.
fn normalize_with_lines(src: &str) -> (String, Vec<usize>) {
    let bytes = src.as_bytes();
    let mut norm = String::with_capacity(bytes.len());
    let mut lines = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let mut line = 1usize;

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum State {
        Code,
        Str,
        RawStr(usize),
        LineComment,
        BlockComment,
    }
    let mut state = State::Code;

    let push_char = |norm: &mut String, lines: &mut Vec<usize>, ch: char, ln: usize| {
        norm.push(ch);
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
                    let mut matched = 0;
                    while matched < hashes && byte_at(bytes, i + 1 + matched) == Some(b'#') {
                        matched += 1;
                    }
                    if matched == hashes {
                        push_char(&mut norm, &mut lines, '"', line);
                        i += 1 + hashes;
                        state = State::Code;
                        continue;
                    }
                    // In a #"..."# string an inner quote is a quoted identifier, not the end:
                    // drop it so the words around it still scan.
                    push_space(&mut norm, &mut lines, line);
                    i += 1;
                    continue;
                }
                if b == b'\\' && matches!(byte_at(bytes, i + 1), Some(b'\n' | b'\r')) {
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
                    push_char(&mut norm, &mut lines, b.to_ascii_lowercase() as char, line);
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
                    push_char(&mut norm, &mut lines, '"', line);
                    i += 1;
                    state = State::Code;
                } else if b.is_ascii_whitespace() {
                    if b == b'\n' {
                        line += 1;
                    }
                    push_space(&mut norm, &mut lines, line);
                    i += 1;
                } else {
                    push_char(&mut norm, &mut lines, b.to_ascii_lowercase() as char, line);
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
                    let mut j = i + 1;
                    while byte_at(bytes, j) == Some(b'#') {
                        j += 1;
                    }
                    if byte_at(bytes, j) == Some(b'"') {
                        let hashes = j - (i + 1);
                        push_char(&mut norm, &mut lines, '"', line);
                        i = j + 1;
                        state = State::RawStr(hashes);
                    } else {
                        push_char(&mut norm, &mut lines, 'r', line);
                        i += 1;
                    }
                } else if b == b'"' {
                    push_char(&mut norm, &mut lines, '"', line);
                    i += 1;
                    state = State::Str;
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
                    push_char(&mut norm, &mut lines, b.to_ascii_lowercase() as char, line);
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
        } else if is_ident_char(b) {
            let start = i;
            while byte_at(bytes, i).is_some_and(is_ident_char) {
                i += 1;
            }
            if let (Some(slice), Some(&ln)) = (norm.get(start..i), lines.get(start)) {
                tokens.push(Token::Word(slice.to_owned(), ln));
            }
        } else if b == b'\'' {
            let mut j = i + 1;
            let mut closed = false;
            while let Some(ch) = byte_at(bytes, j) {
                if ch == b'\'' {
                    if byte_at(bytes, j + 1) == Some(b'\'') {
                        j += 2;
                    } else {
                        closed = true;
                        j += 1;
                        break;
                    }
                } else if ch == b'"' {
                    break;
                } else {
                    j += 1;
                }
            }
            if closed {
                tokens.push(Token::StrLit);
                i = j;
            } else {
                tokens.push(Token::Delim('\''));
                i += 1;
            }
        } else {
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

/// The table named at `idx` and the index after it. Skips `ONLY` and a schema; a `format!`
/// placeholder reads as the table `{`.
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

fn scan_set_list(
    tokens: &[Token],
    start: usize,
    allow_admission_writes: bool,
    allow_session_writes: bool,
    violations: &mut Vec<Violation>,
) {
    let mut j = start;
    let mut depth = 0usize;
    while let Some(tok) = tokens.get(j) {
        match tok {
            Token::Delim(';' | '"') if depth == 0 => break,
            Token::Delim('(') => depth += 1,
            Token::Delim(')') => {
                if depth == 0 {
                    break;
                }
                depth -= 1;
            }
            Token::Word(w, ln) => {
                if depth == 0 && matches!(w.as_str(), "where" | "from" | "returning") {
                    break;
                }
                if !allow_admission_writes && w == "admission_state" {
                    violations.push(Violation {
                        line: *ln,
                        reason: "SET list writes admission_state".to_owned(),
                    });
                }
                if !allow_session_writes
                    && matches!(w.as_str(), "session_number" | "session_opened_at")
                {
                    violations.push(Violation {
                        line: *ln,
                        reason: format!("SET list writes {w}"),
                    });
                }
            }
            Token::Delim(_) | Token::StrLit => {}
        }
        j += 1;
    }
}

fn scan_text(
    src: &str,
    allow_admission_writes: bool,
    allow_session_writes: bool,
) -> Vec<Violation> {
    let (norm, lines) = normalize_with_lines(src);
    let tokens = tokenize(&norm, &lines);
    let mut violations = Vec::new();
    let mut i = 0;

    while i < tokens.len() {
        if let Some(("insert", ln)) = word_at(&tokens, i)
            && let Some(("into", _)) = word_at(&tokens, i + 1)
            && let Some((table, after)) = table_at(&tokens, i + 2)
        {
            if !allow_admission_writes && table == "meeting_participants" {
                violations.push(Violation {
                    line: ln,
                    reason: "INSERT INTO meeting_participants outside admission.rs".to_owned(),
                });
            }
            if !allow_session_writes && table == "meeting_participant_sessions" {
                violations.push(Violation {
                    line: ln,
                    reason: "INSERT INTO meeting_participant_sessions outside sessions.rs"
                        .to_owned(),
                });
            }
            if !allow_session_writes
                && matches!(table, "meetings" | "{")
                && is_delim(&tokens, after, '(')
            {
                let mut j = after + 1;
                let mut depth = 1usize;
                while let Some(tok) = tokens.get(j) {
                    if depth == 0 {
                        break;
                    }
                    match tok {
                        Token::Delim('(') => depth += 1,
                        Token::Delim(')') => depth -= 1,
                        Token::Word(col, col_ln)
                            if matches!(col.as_str(), "session_number" | "session_opened_at") =>
                        {
                            violations.push(Violation {
                                line: *col_ln,
                                reason: format!("INSERT writes {col} outside sessions.rs"),
                            });
                        }
                        _ => {}
                    }
                    j += 1;
                }
            }
        }

        if let Some(("delete", ln)) = word_at(&tokens, i)
            && let Some(("from", _)) = word_at(&tokens, i + 1)
            && let Some(("meeting_participant_sessions", _)) = table_at(&tokens, i + 2)
            && !allow_session_writes
        {
            violations.push(Violation {
                line: ln,
                reason: "DELETE FROM meeting_participant_sessions outside sessions.rs".to_owned(),
            });
        }

        // One MERGE can insert, update and delete, so it is refused whole instead of scanned.
        if let Some(("merge", ln)) = word_at(&tokens, i)
            && let Some(("into", _)) = word_at(&tokens, i + 1)
        {
            violations.push(Violation {
                line: ln,
                reason: "MERGE INTO is not scanned: use INSERT, UPDATE or DELETE".to_owned(),
            });
        }

        // `update set` with no table between covers ON CONFLICT DO UPDATE SET.
        if let Some(("update", _)) = word_at(&tokens, i)
            && let Some(("set", _)) = word_at(&tokens, i + 1)
        {
            scan_set_list(
                &tokens,
                i + 2,
                allow_admission_writes,
                allow_session_writes,
                &mut violations,
            );
        } else if let Some(("update", ln)) = word_at(&tokens, i)
            && let Some((table, after)) = table_at(&tokens, i + 1)
        {
            if !allow_session_writes && table == "meeting_participant_sessions" {
                violations.push(Violation {
                    line: ln,
                    reason: "UPDATE meeting_participant_sessions outside sessions.rs".to_owned(),
                });
            }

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
                scan_set_list(
                    &tokens,
                    j + 1,
                    allow_admission_writes,
                    allow_session_writes,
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
fn scan_rejects_forbidden_forms_and_allows_reads() {
    assert!(
        !scan_text(
            "\"INSERT INTO \\\n  meeting_participants (id) VALUES ($1)\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        !scan_text(
            "\"UPDATE meeting_participants SET livekit_sid = NULL, \\\n  ADMISSION_STATE = 'rejected' WHERE id = $1\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        !scan_text(
            "\"UPDATE meeting_participants mp SET admission_state = 'admitted'\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        !scan_text(
            "\"ON CONFLICT (meeting_id, participant_org_id, user_id) \\\n  DO UPDATE SET updated_at = now(), admission_state = 'admitted'\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        !scan_text(
            "r#\"UPDATE meeting_participants SET \"admission_state\" = 'admitted'\"#",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        !scan_text(
            "r#\"INSERT INTO \"meeting_participants\" (id) VALUES ($1)\"#",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        !scan_text(
            "\"MERGE INTO meeting_participants WHEN MATCHED THEN \\\n  UPDATE SET admission_state = 'admitted'\"",
            false,
            false
        )
        .is_empty()
    );

    assert!(
        scan_text(
            "\"UPDATE meeting_participants \\\n  SET livekit_sid = NULL, connected_at = NULL \\\n  WHERE meeting_id = $1 AND admission_state = 'admitted'\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        scan_text(
            "\"SELECT id, admission_state FROM meeting_participants WHERE admission_state <> 'rejected'\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(scan_text("\"ON CONFLICT (id) DO NOTHING\"", false, false).is_empty());
    assert!(
        scan_text(
            "\"INSERT INTO meeting_messages (id, session_number) VALUES ($1, $2)\"",
            false,
            false
        )
        .is_empty()
    );

    assert!(
        !scan_text(
            "\"INSERT INTO \\\n  meeting_participant_sessions (meeting_id) VALUES ($1)\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        !scan_text(
            "\"UPDATE meeting_participant_sessions SET joined_at = now()\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        !scan_text(
            "\"DELETE FROM meeting_participant_sessions WHERE meeting_id = $1\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        !scan_text(
            "\"UPDATE meetings SET status = 'live', \\\n  session_number = session_number + 1 WHERE id = $1\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        !scan_text(
            "\"UPDATE meetings SET session_opened_at = started_at WHERE id = $1\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        !scan_text(
            "\"INSERT INTO meetings (id, session_number) VALUES ($1, 1)\"",
            false,
            false
        )
        .is_empty()
    );

    assert!(
        scan_text(
            "\"SELECT mps.session_number FROM meeting_participant_sessions mps WHERE mps.session_number = $1\"",
            false,
            false
        )
        .is_empty()
    );
    assert!(
        scan_text(
            "\"UPDATE meetings SET title = $2 WHERE id = $1 AND session_opened_at IS DISTINCT FROM started_at\"",
            false,
            false
        )
        .is_empty()
    );

    for sql in [
        "UPDATE meeting_participants AS mp SET admission_state = 'admitted'",
        "UPDATE public.meeting_participants SET admission_state = 'admitted'",
        "UPDATE ONLY meeting_participants SET admission_state = 'admitted'",
        "UPDATE {table} SET admission_state = 'admitted'",
        "UPDATE {schema}.meeting_participants SET admission_state = 'admitted'",
        "UPDATE public.{table} SET admission_state = 'admitted'",
        "INSERT INTO {schema}.meeting_participants (id) VALUES ($1)",
        "MERGE INTO meeting_participant_sessions USING s ON true WHEN MATCHED THEN DELETE",
        "UPDATE meetings AS m SET session_number = 1",
        "INSERT INTO public.meeting_participants (id) VALUES ($1)",
        "DELETE FROM public.meeting_participant_sessions WHERE meeting_id = $1",
    ] {
        assert_eq!(
            scan_text(&format!("\"{sql}\""), false, false).len(),
            1,
            "{sql}"
        );
    }

    let v = scan_text(
        "let a = 1;\n\"UPDATE meeting_participants \\\nSET admission_state = 'admitted'\"",
        false,
        false,
    );
    assert_eq!(v.len(), 1);
    assert_eq!(v.first().map(|item| item.line), Some(3));
}

#[test]
fn crates_only_write_admission_and_sessions_in_their_owners() -> Result<(), Box<dyn Error>> {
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
    assert!(
        !rs_files.is_empty(),
        "expected .rs files under crates/*/src"
    );

    let admission_owner = crates_dir.join("achilles-meetings/src/admission.rs");
    let sessions_owner = crates_dir.join("achilles-meetings/src/sessions.rs");

    let mut all_violations = Vec::new();
    for path in rs_files {
        let src = fs::read_to_string(&path)?;
        let allow_admission = path == admission_owner;
        let allow_sessions = path == sessions_owner;
        for v in scan_text(&src, allow_admission, allow_sessions) {
            all_violations.push(format!("{}:{}: {}", path.display(), v.line, v.reason));
        }
    }

    assert!(
        all_violations.is_empty(),
        "forbidden SQL writes found:\n{}",
        all_violations.join("\n")
    );
    Ok(())
}
