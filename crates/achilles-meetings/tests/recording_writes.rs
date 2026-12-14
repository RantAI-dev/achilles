#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Verifies that `meeting_recordings.status` is only written in
//! `achilles-meetings/src/recordings/transitions.rs`.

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

fn byte_at(bytes: &[u8], idx: usize) -> Option<u8> {
    bytes.get(idx).copied()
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

fn scan_set_list_for_status(tokens: &[Token], start: usize, violations: &mut Vec<Violation>) {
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
                if ((depth == 0 && expect_lhs) || (depth == 1 && in_tuple_lhs)) && w == "status" {
                    violations.push(Violation {
                        line: *ln,
                        reason: "SET list writes meeting_recordings.status".to_owned(),
                    });
                }
            }
            Token::Delim(_) | Token::StrLit => {}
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
                scan_set_list_for_status(&tokens, j + 1, &mut violations);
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
fn scan_rejects_recording_status_writes_and_allows_other_updates_and_tables() {
    for forbidden in [
        "INSERT INTO meeting_recordings (id, status) VALUES ($1, 'starting')",
        "INSERT INTO public.meeting_recordings (id, status) VALUES ($1, 'starting')",
        "UPDATE meeting_recordings SET status = 'recording' WHERE id = $1",
        "UPDATE public.meeting_recordings AS r SET updated_at = now(), status = 'failed' WHERE id = $1",
        "UPDATE ONLY meeting_recordings SET \"status\" = 'stopping' WHERE id = $1",
        "UPDATE meeting_recordings SET (updated_at, status) = (now(), 'failed') WHERE id = $1",
        "MERGE INTO meeting_recordings USING s ON true WHEN MATCHED THEN UPDATE SET status = 'failed'",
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
        "UPDATE blobs SET status = 'ready' WHERE id = $1",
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
fn crates_only_write_recording_status_in_transitions() -> Result<(), Box<dyn Error>> {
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

    let owner = crates_dir.join("achilles-meetings/src/recordings/transitions.rs");
    let mut all_violations = Vec::new();
    for path in rs_files {
        let src = fs::read_to_string(&path)?;
        for v in scan_text(&src, path == owner) {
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
