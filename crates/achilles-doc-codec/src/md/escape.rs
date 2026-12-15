//! Conservative CommonMark escaping and the mark-stream inline renderer.

use serde_json::Value;

use crate::{PmMark, PmNode};

/// Whether inline content sits at the start of a line (for `#`, `=`, list
/// markers) and how `hardBreak` is emitted.
#[derive(Debug, Clone, Copy)]
pub struct InlineCtx {
    pub hard_break_space: bool,
    pub line_start: bool,
}

pub fn longest_backtick_run(s: &str) -> usize {
    let mut best = 0usize;
    let mut current = 0usize;
    for c in s.chars() {
        if c == '`' {
            current += 1;
            if current > best {
                best = current;
            }
        } else {
            current = 0;
        }
    }
    best
}

fn code_needs_pad(text: &str) -> bool {
    text.ends_with('`')
        || (text.starts_with(' ') && text.ends_with(' '))
        || (!text.is_empty() && text.chars().all(|c| c == ' '))
}

fn entity_like(chars: &[char], amp_idx: usize) -> bool {
    let mut i = amp_idx + 1;
    let mut valid = false;
    if matches!(chars.get(i), Some('#')) {
        i += 1;
        if matches!(chars.get(i), Some('x' | 'X')) {
            i += 1;
            let start = i;
            while matches!(chars.get(i), Some(c) if c.is_ascii_hexdigit()) {
                i += 1;
            }
            valid = i > start;
        } else {
            let start = i;
            while matches!(chars.get(i), Some(c) if c.is_ascii_digit()) {
                i += 1;
            }
            valid = i > start;
        }
    } else if matches!(chars.get(i), Some(c) if c.is_ascii_alphabetic()) {
        while matches!(chars.get(i), Some(c) if c.is_ascii_alphanumeric()) {
            i += 1;
        }
        valid = true;
    }
    valid && matches!(chars.get(i), Some(';'))
}

fn needs_escape(c: char, line_start: bool) -> bool {
    if matches!(
        c,
        '\\' | '`' | '*' | '_' | '[' | ']' | '<' | '>' | '!' | '|' | '~'
    ) {
        return true;
    }
    line_start && matches!(c, '#' | '-' | '+' | '=')
}

/// Escapes plain text for Markdown output, updating `line_start`.
pub fn escape_text(s: &str, line_start: &mut bool) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len() + 8);
    let mut i = 0usize;
    while i < chars.len() {
        let Some(&c) = chars.get(i) else { break };
        let at_start = *line_start;
        if at_start && c.is_ascii_digit() {
            // `\d+[.)]` at line start would become an ordered list item.
            let mut j = i;
            while matches!(chars.get(j), Some(d) if d.is_ascii_digit()) {
                j += 1;
            }
            let punct = chars.get(j).copied();
            let after_ok = matches!(chars.get(j + 1), None | Some(' ' | '\t'));
            if matches!(punct, Some('.' | ')')) && after_ok {
                for d in chars.iter().skip(i).take(j - i) {
                    out.push(*d);
                }
                out.push('\\');
                if let Some(p) = punct {
                    out.push(p);
                }
                *line_start = false;
                i = j + 1;
                continue;
            }
        }
        if (c == '&' && entity_like(&chars, i)) || needs_escape(c, at_start) {
            out.push('\\');
        }
        out.push(c);
        *line_start = c == '\n';
        i += 1;
    }
    out
}

/// Escapes text as a fresh inline run at the given line-start state.
pub fn escape_text_fresh(s: &str, line_start: bool) -> String {
    let mut state = line_start;
    escape_text(s, &mut state)
}

/// Escapes a link title for `"..."` form.
pub fn escape_title(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' | '\r' => out.push(' '),
            _ => out.push(c),
        }
    }
    out
}

/// Renders the `(dest "title")` suffix of a Markdown link.
pub fn link_destination(href: &str, title: Option<&str>) -> String {
    let needs_angle = href.contains([' ', '(', ')', '\t', '\n']);
    let mut dest = String::new();
    if needs_angle {
        dest.push('<');
        for c in href.chars() {
            match c {
                '\\' => dest.push_str("\\\\"),
                '<' => dest.push_str("\\<"),
                '>' => dest.push_str("\\>"),
                '\n' | '\r' => {}
                _ => dest.push(c),
            }
        }
        dest.push('>');
    } else {
        dest.push_str(href);
    }
    match title {
        Some(title) if !title.is_empty() => {
            dest.push_str(" \"");
            dest.push_str(&escape_title(title));
            dest.push('"');
        }
        _ => {}
    }
    format!("({dest})")
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MarkKey {
    Link { href: String, title: Option<String> },
    Bold,
    Italic,
    Strike,
    Code,
}

#[derive(Debug, Clone)]
struct OpenMark {
    key: MarkKey,
    code_opener: String,
    code_closer: String,
}

fn mark_key(mark: &PmMark) -> Option<MarkKey> {
    match mark.kind.as_str() {
        "link" => {
            let href = mark
                .attrs
                .get("href")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let title = mark
                .attrs
                .get("title")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .filter(|t| !t.is_empty());
            Some(MarkKey::Link { href, title })
        }
        "bold" => Some(MarkKey::Bold),
        "italic" => Some(MarkKey::Italic),
        "strike" => Some(MarkKey::Strike),
        "code" => Some(MarkKey::Code),
        _ => None, // underline and unknown marks render as plain text
    }
}

fn rank_of(key: &MarkKey) -> usize {
    match key {
        MarkKey::Link { .. } => 0,
        MarkKey::Bold => 1,
        MarkKey::Italic => 2,
        MarkKey::Strike => 3,
        MarkKey::Code => 4,
    }
}

/// Desired mark stack for a text node, in canonical `markOrder` (code wins).
fn desired_keys(marks: &[PmMark]) -> Vec<MarkKey> {
    let keys: Vec<MarkKey> = marks.iter().filter_map(mark_key).collect();
    if keys.contains(&MarkKey::Code) {
        return vec![MarkKey::Code];
    }
    let mut ordered = keys;
    ordered.sort_by_key(rank_of);
    ordered.dedup();
    ordered
}

fn common_prefix(a: &[MarkKey], b: &[MarkKey]) -> usize {
    let mut n = 0usize;
    while n < a.len() && n < b.len() {
        match (a.get(n), b.get(n)) {
            (Some(x), Some(y)) if x == y => n += 1,
            _ => break,
        }
    }
    n
}

fn opener_for(key: &MarkKey, code_text: &str) -> OpenMark {
    let (code_opener, code_closer) = if *key == MarkKey::Code {
        let fence = "`".repeat(longest_backtick_run(code_text) + 1);
        if code_needs_pad(code_text) {
            (format!("{fence} "), format!(" {fence}"))
        } else {
            (fence.clone(), fence)
        }
    } else {
        (String::new(), String::new())
    };
    OpenMark {
        key: key.clone(),
        code_opener,
        code_closer,
    }
}

fn emit_opener(key: &MarkKey, code_text: &str, out: &mut String) -> OpenMark {
    let open = opener_for(key, code_text);
    match key {
        MarkKey::Link { .. } => out.push('['),
        MarkKey::Bold => out.push_str("**"),
        MarkKey::Italic => out.push('*'),
        MarkKey::Strike => out.push_str("~~"),
        MarkKey::Code => out.push_str(&open.code_opener),
    }
    open
}

fn emit_closer(open: &OpenMark, out: &mut String) {
    match &open.key {
        MarkKey::Link { href, title } => {
            out.push(']');
            out.push_str(&link_destination(href, title.as_deref()));
        }
        MarkKey::Bold => out.push_str("**"),
        MarkKey::Italic => out.push('*'),
        MarkKey::Strike => out.push_str("~~"),
        MarkKey::Code => out.push_str(&open.code_closer),
    }
}

fn mention_render(node: &PmNode) -> String {
    let label = node.attrs.get("label").and_then(Value::as_str);
    match label {
        Some(label) if !label.is_empty() => format!("@{label}"),
        _ => format!(
            "@{}",
            node.attrs.get("id").and_then(Value::as_str).unwrap_or("")
        ),
    }
}

fn collect_plain_text(node: &PmNode, out: &mut String) {
    match node.kind.as_str() {
        "text" => {
            if let Some(text) = &node.text {
                out.push_str(text);
            }
        }
        "hardBreak" => out.push(' '),
        "mention" => out.push_str(&mention_render(node)),
        _ => {
            for child in &node.content {
                collect_plain_text(child, out);
            }
        }
    }
}

/// Renders inline nodes to Markdown with a streaming mark diff: marks stay
/// open across adjacent text nodes sharing them, and leading/trailing
/// whitespace of a run is emitted outside the marks that end at that run.
pub fn render_inline(nodes: &[PmNode], ctx: InlineCtx) -> String {
    let mut out = String::new();
    let mut open: Vec<OpenMark> = Vec::new();
    let mut line_start = ctx.line_start;
    let mut idx = 0usize;
    while idx < nodes.len() {
        let Some(node) = nodes.get(idx) else { break };
        idx += 1;
        match node.kind.as_str() {
            "text" => {
                let raw = node.text.clone().unwrap_or_default();
                if raw.is_empty() {
                    continue;
                }
                let text: String = raw
                    .chars()
                    .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
                    .collect();
                let desired = desired_keys(&node.marks);
                let is_code = desired.contains(&MarkKey::Code);
                let next_desired = next_text_desired(nodes, idx);
                if is_code {
                    let open_keys: Vec<MarkKey> = open.iter().map(|o| o.key.clone()).collect();
                    let mut common = common_prefix(&open_keys, &desired);
                    if common == 1 {
                        // Reopen when this run needs a longer fence.
                        let current_fence = open
                            .first()
                            .map_or_else(String::new, |o| o.code_opener.clone());
                        let needed = opener_for(&MarkKey::Code, &text).code_opener;
                        if current_fence != needed {
                            common = 0;
                        }
                    }
                    close_to(&mut open, common, &mut out);
                    for key in desired.iter().skip(common) {
                        let opened = emit_opener(key, &text, &mut out);
                        open.push(opened);
                    }
                    out.push_str(&text);
                    let keep = common_prefix(&desired, &next_desired);
                    close_to(&mut open, keep, &mut out);
                    line_start = false;
                } else {
                    render_text_run(
                        &text,
                        &desired,
                        &next_desired,
                        &mut open,
                        &mut out,
                        &mut line_start,
                    );
                }
            }
            "hardBreak" => {
                // `idx` already points past this node.
                if nodes.iter().skip(idx).all(|n| n.kind == "hardBreak") {
                    continue;
                }
                close_to(&mut open, 0, &mut out);
                if ctx.hard_break_space {
                    out.push(' ');
                    line_start = false;
                } else {
                    out.push_str("\\\n");
                    line_start = true;
                }
            }
            "mention" => {
                close_to(&mut open, 0, &mut out);
                out.push_str(&mention_render(node));
                line_start = false;
            }
            _ => {
                close_to(&mut open, 0, &mut out);
                let mut plain = String::new();
                collect_plain_text(node, &mut plain);
                let cleaned: String = plain
                    .chars()
                    .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
                    .collect();
                out.push_str(&escape_text(&cleaned, &mut line_start));
            }
        }
    }
    close_to(&mut open, 0, &mut out);
    out
}

fn next_text_desired(nodes: &[PmNode], from: usize) -> Vec<MarkKey> {
    for node in nodes.iter().skip(from) {
        if node.kind == "text" {
            if node.text.as_deref().is_some_and(|t| !t.is_empty()) {
                return desired_keys(&node.marks);
            }
            continue;
        }
        return Vec::new();
    }
    Vec::new()
}

fn close_to(open: &mut Vec<OpenMark>, target: usize, out: &mut String) {
    while open.len() > target {
        match open.pop() {
            Some(top) => emit_closer(&top, out),
            None => break,
        }
    }
}

fn render_text_run(
    text: &str,
    desired: &[MarkKey],
    next_desired: &[MarkKey],
    open: &mut Vec<OpenMark>,
    out: &mut String,
    line_start: &mut bool,
) {
    let chars: Vec<char> = text.chars().collect();
    let mut lead = 0usize;
    while lead < chars.len() {
        match chars.get(lead) {
            Some(' ' | '\t') => lead += 1,
            _ => break,
        }
    }
    let mut trail = chars.len();
    while trail > lead {
        match chars.get(trail - 1) {
            Some(' ' | '\t') => trail -= 1,
            _ => break,
        }
    }
    let lead_str: String = chars.iter().take(lead).collect();
    let trail_str: String = chars.iter().skip(trail).collect();
    if lead == trail {
        // All-whitespace run: emitted inside the marks that stay open.
        let open_keys: Vec<MarkKey> = open.iter().map(|o| o.key.clone()).collect();
        let common = common_prefix(&open_keys, desired);
        close_to(open, common, out);
        if !lead_str.is_empty() {
            *line_start = false;
        }
        out.push_str(&lead_str);
        return;
    }
    let open_keys: Vec<MarkKey> = open.iter().map(|o| o.key.clone()).collect();
    let common = common_prefix(&open_keys, desired);
    close_to(open, common, out);
    if !lead_str.is_empty() {
        *line_start = false;
    }
    out.push_str(&lead_str);
    for key in desired.iter().skip(common) {
        let opened = emit_opener(key, "", out);
        open.push(opened);
        *line_start = false;
    }
    let core: String = chars.iter().skip(lead).take(trail - lead).collect();
    out.push_str(&escape_text(&core, line_start));
    let keep = common_prefix(desired, next_desired);
    close_to(open, keep, out);
    if keep < desired.len() {
        *line_start = false;
    }
    out.push_str(&trail_str);
    if !trail_str.is_empty() {
        *line_start = false;
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::{InlineCtx, escape_text_fresh, render_inline};
    use crate::{PmMark, PmNode};
    use std::collections::BTreeMap;

    fn text_node(text: &str, marks: Vec<PmMark>) -> PmNode {
        PmNode {
            kind: "text".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: Some(text.to_string()),
            marks,
        }
    }

    fn mark(kind: &str) -> PmMark {
        PmMark {
            kind: kind.to_string(),
            attrs: BTreeMap::new(),
        }
    }

    #[test]
    fn stream_render_keeps_shared_marks_open() {
        let ctx = InlineCtx {
            hard_break_space: false,
            line_start: true,
        };
        let nodes = vec![
            text_node("bold ", vec![mark("bold")]),
            text_node("italic", vec![mark("bold"), mark("italic")]),
            text_node(" ", vec![mark("bold")]),
            text_node("end", vec![mark("bold")]),
        ];
        assert_eq!(render_inline(&nodes, ctx), "**bold *italic* end**");
    }

    #[test]
    fn line_start_escaping_covers_setext_and_ordered() {
        assert_eq!(escape_text_fresh("# head", true), "\\# head");
        assert_eq!(escape_text_fresh("=== x", true), "\\=== x");
        assert_eq!(escape_text_fresh("1. not list", true), "1\\. not list");
        assert_eq!(escape_text_fresh("a#b", true), "a#b");
        assert_eq!(escape_text_fresh("&amp;", false), "\\&amp;");
        assert_eq!(escape_text_fresh("a & b", false), "a & b");
    }
}
