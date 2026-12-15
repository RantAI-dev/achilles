//! Block-finalization helpers for Markdown import.

use std::collections::BTreeMap;

use pulldown_cmark::{Alignment, HeadingLevel};
use serde_json::Value;

use super::import::ListEntry;
use crate::PmNode;

pub(crate) fn heading_level(level: HeadingLevel) -> u32 {
    match level {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

pub(crate) fn alignment_name(alignment: &Alignment) -> Option<String> {
    match alignment {
        Alignment::Left => Some("left".to_string()),
        Alignment::Center => Some("center".to_string()),
        Alignment::Right => Some("right".to_string()),
        Alignment::None => None,
    }
}

pub(crate) fn build_list_blocks(
    entries: Vec<ListEntry>,
    start: Option<u64>,
    ordered: bool,
) -> Vec<PmNode> {
    struct Run {
        task: bool,
        first_idx: usize,
        nodes: Vec<PmNode>,
    }
    let mut runs: Vec<Run> = Vec::new();
    for (idx, entry) in entries.into_iter().enumerate() {
        let is_task = entry.task.is_some();
        let extend = matches!(runs.last(), Some(run) if run.task == is_task);
        if extend {
            if let Some(run) = runs.last_mut() {
                run.nodes.push(entry.node);
            }
        } else {
            runs.push(Run {
                task: is_task,
                first_idx: idx,
                nodes: vec![entry.node],
            });
        }
    }
    runs.into_iter()
        .map(|run| {
            if run.task {
                PmNode {
                    kind: "taskList".to_string(),
                    attrs: BTreeMap::new(),
                    content: run.nodes,
                    text: None,
                    marks: Vec::new(),
                }
            } else if ordered {
                let first = start.unwrap_or(1) + run.first_idx as u64;
                let clamped = first.clamp(1, 1_000_000);
                PmNode {
                    kind: "orderedList".to_string(),
                    attrs: BTreeMap::from([
                        ("start".to_string(), Value::from(clamped)),
                        ("type".to_string(), Value::Null),
                    ]),
                    content: run.nodes,
                    text: None,
                    marks: Vec::new(),
                }
            } else {
                PmNode {
                    kind: "bulletList".to_string(),
                    attrs: BTreeMap::new(),
                    content: run.nodes,
                    text: None,
                    marks: Vec::new(),
                }
            }
        })
        .collect()
}

fn fence_run(chars: &[char], start: usize) -> Option<(char, usize)> {
    let c = *chars.get(start)?;
    if c != '`' && c != '~' {
        return None;
    }
    let mut n = 0usize;
    while matches!(chars.get(start + n), Some(&x) if x == c) {
        n += 1;
    }
    if n >= 3 { Some((c, n)) } else { None }
}

/// Strips tab/LF/CR inside inline link destinations (`](...)`) so that
/// obfuscated destinations (`JaVa<TAB>Script:`) still parse as links and
/// are then rejected by `validate_url`, per the WHATWG-aligned rules.
/// Fenced code blocks and inline code spans are left untouched.
pub(crate) fn strip_link_dest_controls(md: &str) -> String {
    let chars: Vec<char> = md.chars().collect();
    let mut out = String::with_capacity(md.len());
    let mut i = 0usize;
    let mut fence: Option<(char, usize)> = None;
    let mut inline_code: Option<usize> = None;
    let mut line_start = true;
    while i < chars.len() {
        let c = match chars.get(i) {
            Some(c) => *c,
            None => break,
        };
        if let Some((fence_char, fence_len)) = fence {
            if line_start
                && let Some((run_char, run_len)) = fence_run(&chars, i)
                && run_char == fence_char
                && run_len >= fence_len
            {
                fence = None;
            }
            out.push(c);
            line_start = c == '\n';
            i += 1;
            continue;
        }
        if line_start
            && inline_code.is_none()
            && let Some(run) = fence_run(&chars, i)
        {
            fence = Some(run);
            for _ in 0..run.1 {
                out.push(run.0);
            }
            i += run.1;
            line_start = false;
            continue;
        }
        if c == '`' {
            let mut n = 0usize;
            while matches!(chars.get(i + n), Some('`')) {
                n += 1;
            }
            match inline_code {
                Some(open) if open == n => inline_code = None,
                None => inline_code = Some(n),
                _ => {}
            }
            for _ in 0..n {
                out.push('`');
            }
            i += n;
            line_start = false;
            continue;
        }
        if inline_code.is_none()
            && c == ']'
            && matches!(chars.get(i + 1), Some('('))
            && i > 0
            && !matches!(chars.get(i - 1), Some('\\'))
        {
            // Find the matching close paren for the destination span.
            let span_start = i + 2;
            let mut j = span_start;
            let mut depth = 1i32;
            while j < chars.len() && depth > 0 {
                match chars.get(j) {
                    Some('\\') => j += 2,
                    Some('(') => {
                        depth += 1;
                        j += 1;
                    }
                    Some(')') => {
                        depth -= 1;
                        j += 1;
                    }
                    _ => j += 1,
                }
            }
            if depth == 0 && j > span_start {
                let span: Vec<char> = chars
                    .iter()
                    .skip(span_start)
                    .take(j - 1 - span_start)
                    .copied()
                    .collect();
                let has_controls = span.iter().any(|x| matches!(x, '\t' | '\n' | '\r'));
                let is_angle = span.first().is_some_and(|x| *x == '<');
                if has_controls && !is_angle {
                    out.push(']');
                    out.push('(');
                    for x in span {
                        if !matches!(x, '\t' | '\n' | '\r') {
                            out.push(x);
                        }
                    }
                    out.push(')');
                    line_start = false;
                    i = j;
                    continue;
                }
            }
        }
        out.push(c);
        if c == '\n' {
            line_start = true;
        } else if c != ' ' && c != '\t' {
            line_start = false;
        }
        i += 1;
    }
    out
}
