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
    // A leading backtick would merge into the opening fence. Leading and
    // trailing spaces need padding so the parser's strip-one rule keeps
    // them. All-space content is never padded: the parser strips nothing
    // from it, so padding would grow it on every round trip.
    text.starts_with('`')
        || text.ends_with('`')
        || (text.starts_with(' ') && text.ends_with(' ') && text.chars().any(|c| c != ' '))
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
                for d in chars.get(i..j).into_iter().flatten() {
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
    let needs_angle = href.contains([' ', '(', ')', '\t', '\n', '\r', '\\']);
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

fn key_kind(key: &MarkKey) -> &'static str {
    match key {
        MarkKey::Link { .. } => "link",
        MarkKey::Bold => "bold",
        MarkKey::Italic => "italic",
        MarkKey::Strike => "strike",
        MarkKey::Code => "code",
    }
}

fn rank_of(key: &MarkKey, mark_order: &[String]) -> usize {
    let kind = key_kind(key);
    mark_order
        .iter()
        .position(|name| name.as_str() == kind)
        .unwrap_or(usize::MAX)
}

/// Desired mark stack for a text node, in canonical `markOrder` (code wins).
fn desired_keys(marks: &[PmMark], mark_order: &[String]) -> Vec<MarkKey> {
    let keys: Vec<MarkKey> = marks.iter().filter_map(mark_key).collect();
    if keys.contains(&MarkKey::Code) {
        return vec![MarkKey::Code];
    }
    let mut ordered = keys;
    ordered.sort_by_key(|key| rank_of(key, mark_order));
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

fn mention_raw(node: &PmNode) -> String {
    let label = node.attrs.get("label").and_then(Value::as_str);
    match label {
        Some(label) if !label.is_empty() => {
            let cleaned: String = label
                .chars()
                .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
                .collect();
            format!("@{cleaned}")
        }
        _ => format!(
            "@{}",
            node.attrs.get("id").and_then(Value::as_str).unwrap_or("")
        ),
    }
}

fn mention_render(node: &PmNode) -> String {
    let label = node.attrs.get("label").and_then(Value::as_str);
    match label {
        Some(label) if !label.is_empty() => {
            let cleaned: String = label
                .chars()
                .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
                .collect();
            format!("@{}", escape_text(&cleaned, &mut false))
        }
        _ => format!(
            "@{}",
            node.attrs.get("id").and_then(Value::as_str).unwrap_or("")
        ),
    }
}

fn collect_plain_text(node: &PmNode, out: &mut String) {
    // Iterative heap walk: flattened unknown inline subtrees may nest
    // arbitrarily deep in unvalidated input.
    let mut stack: Vec<&PmNode> = vec![node];
    while let Some(current) = stack.pop() {
        match current.kind.as_str() {
            "text" => {
                if let Some(text) = &current.text {
                    out.push_str(text);
                }
            }
            "hardBreak" => out.push(' '),
            "mention" => out.push_str(&mention_raw(current)),
            _ => {
                for child in current.content.iter().rev() {
                    stack.push(child);
                }
            }
        }
    }
}

/// Renders inline nodes to Markdown with a streaming mark diff: marks stay
/// open across adjacent text nodes sharing them, and leading/trailing
/// whitespace of a run is emitted outside the marks that end at that run.
pub fn render_inline(nodes: &[PmNode], ctx: InlineCtx) -> String {
    let mark_order: Vec<String> =
        crate::schema().map_or_else(|_| Vec::new(), |schema| schema.mark_order.clone());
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
                let desired = desired_keys(&node.marks, &mark_order);
                let is_code = desired.contains(&MarkKey::Code);
                let next_desired = next_text_desired(nodes, idx, &mark_order);
                let next_significant = next_significant_desired(nodes, idx, &mark_order);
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
                    for key in desired.get(common..).into_iter().flatten() {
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
                        &next_significant,
                        &mut open,
                        &mut out,
                        &mut line_start,
                    );
                }
            }
            "hardBreak" => {
                // `idx` already points past this node. A break followed
                // only by more breaks or empty text is trailing.
                let trailing = nodes.get(idx..).into_iter().flatten().all(|n| {
                    n.kind == "hardBreak"
                        || (n.kind == "text" && n.text.as_deref().unwrap_or("").is_empty())
                });
                if trailing {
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

fn next_text_desired(nodes: &[PmNode], from: usize, mark_order: &[String]) -> Vec<MarkKey> {
    for node in nodes.get(from..).into_iter().flatten() {
        if node.kind == "text" {
            if node.text.as_deref().is_some_and(|t| !t.is_empty()) {
                return desired_keys(&node.marks, mark_order);
            }
            continue;
        }
        return Vec::new();
    }
    Vec::new()
}

/// Desired marks of the next text run with non-whitespace content,
/// looking past empty and whitespace-only text runs.
fn next_significant_desired(nodes: &[PmNode], from: usize, mark_order: &[String]) -> Vec<MarkKey> {
    for node in nodes.get(from..).into_iter().flatten() {
        if node.kind != "text" {
            return Vec::new();
        }
        let text = node.text.as_deref().unwrap_or("");
        if text.chars().all(|c| matches!(c, ' ' | '\t' | '\n' | '\r')) {
            continue;
        }
        return desired_keys(&node.marks, mark_order);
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
    next_significant: &[MarkKey],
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
    let lead_str: String = chars.get(..lead).into_iter().flatten().collect();
    let trail_str: String = chars.get(trail..).into_iter().flatten().collect();
    if lead == trail {
        // All-whitespace run. Emphasis delimiters must never touch inner
        // trailing whitespace (`**a **b` does not round-trip), so close
        // emphasis marks that do not continue to the next significant run
        // before emitting the whitespace; kept marks stay open.
        let open_keys: Vec<MarkKey> = open.iter().map(|o| o.key.clone()).collect();
        let common = common_prefix(&open_keys, desired);
        let mut target = common;
        for (pos, key) in desired.iter().take(common).enumerate() {
            let is_emphasis = matches!(key, MarkKey::Bold | MarkKey::Italic | MarkKey::Strike);
            if is_emphasis && !next_significant.contains(key) {
                target = pos;
                break;
            }
        }
        close_to(open, target, out);
        if !*line_start && !lead_str.is_empty() {
            out.push_str(&lead_str);
        }
        return;
    }
    let open_keys: Vec<MarkKey> = open.iter().map(|o| o.key.clone()).collect();
    let common = common_prefix(&open_keys, desired);
    close_to(open, common, out);
    if !*line_start && !lead_str.is_empty() {
        out.push_str(&lead_str);
    }
    for key in desired.get(common..).into_iter().flatten() {
        let opened = emit_opener(key, "", out);
        open.push(opened);
        *line_start = false;
    }
    let core: String = chars.get(lead..trail).into_iter().flatten().collect();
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
#[allow(
    clippy::panic,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests"
)]
mod tests {
    use super::{InlineCtx, MarkKey, escape_text_fresh, rank_of, render_inline};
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

    fn hard_break() -> PmNode {
        PmNode {
            kind: "hardBreak".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: None,
            marks: Vec::new(),
        }
    }

    #[test]
    fn code_span_touching_backtick_is_space_padded() {
        let ctx = InlineCtx {
            hard_break_space: false,
            line_start: false,
        };
        let leading = vec![text_node("`a", vec![mark("code")])];
        assert_eq!(render_inline(&leading, ctx), "`` `a ``");
        let trailing = vec![text_node("a`", vec![mark("code")])];
        assert_eq!(render_inline(&trailing, ctx), "`` a` ``");
    }

    #[test]
    fn whitespace_only_run_closes_emphasis_before_whitespace() {
        let ctx = InlineCtx {
            hard_break_space: false,
            line_start: false,
        };
        let bold_case = vec![
            text_node("a", vec![mark("bold")]),
            text_node(" ", vec![mark("bold")]),
            text_node("b", Vec::new()),
        ];
        assert_eq!(render_inline(&bold_case, ctx), "**a** b");
        let italic_case = vec![
            text_node("hi", vec![mark("italic")]),
            text_node(" ", vec![mark("italic")]),
            text_node("there", Vec::new()),
        ];
        assert_eq!(render_inline(&italic_case, ctx), "*hi* there");
        let strike_case = vec![
            text_node("a", vec![mark("strike")]),
            text_node(" ", vec![mark("strike")]),
            text_node("b", Vec::new()),
        ];
        assert_eq!(render_inline(&strike_case, ctx), "~~a~~ b");
    }

    #[test]
    fn trailing_hard_break_before_empty_text_is_dropped() {
        let ctx = InlineCtx {
            hard_break_space: false,
            line_start: false,
        };
        let nodes = vec![
            text_node("a", Vec::new()),
            hard_break(),
            text_node("", Vec::new()),
        ];
        assert_eq!(render_inline(&nodes, ctx), "a");
    }

    #[test]
    fn rank_follows_the_given_mark_order() {
        let order = vec!["code".to_string(), "italic".to_string(), "bold".to_string()];
        assert!(rank_of(&MarkKey::Code, &order) < rank_of(&MarkKey::Italic, &order));
        assert!(rank_of(&MarkKey::Italic, &order) < rank_of(&MarkKey::Bold, &order));
        assert_eq!(rank_of(&MarkKey::Strike, &order), usize::MAX);
    }

    #[test]
    fn deep_flattened_inline_is_iterative() {
        let ctx = InlineCtx {
            hard_break_space: false,
            line_start: false,
        };
        let mut inner = text_node("leaf", Vec::new());
        for _ in 0..2_000 {
            inner = PmNode {
                kind: "unknownInline".to_string(),
                attrs: BTreeMap::new(),
                content: vec![inner],
                text: None,
                marks: Vec::new(),
            };
        }
        assert_eq!(render_inline(&[inner], ctx), "leaf");
    }

    #[test]
    fn mention_label_backslash_href_leading_spaces_image_alt_and_linear_link_scan() {
        let mention = PmNode {
            kind: "mention".to_string(),
            attrs: BTreeMap::from([
                (
                    "id".to_string(),
                    serde_json::json!("0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90"),
                ),
                (
                    "label".to_string(),
                    serde_json::json!("[x](https://evil.example)"),
                ),
                ("mentionSuggestionChar".to_string(), serde_json::json!("@")),
            ]),
            content: Vec::new(),
            text: None,
            marks: Vec::new(),
        };
        let md = render_inline(
            &[mention],
            InlineCtx {
                hard_break_space: false,
                line_start: true,
            },
        );
        assert_eq!(md, "@\\[x\\](https://evil.example)");

        let doc_back = crate::markdown_to_pm(&md).unwrap();
        assert!(
            doc_back
                .content
                .first()
                .unwrap()
                .content
                .iter()
                .all(|n| n.marks.is_empty())
        );

        let link_doc = PmNode {
            kind: "doc".to_string(),
            attrs: BTreeMap::new(),
            content: vec![PmNode {
                kind: "paragraph".to_string(),
                attrs: BTreeMap::new(),
                content: vec![text_node(
                    "    indented",
                    vec![PmMark {
                        kind: "link".to_string(),
                        attrs: BTreeMap::from([
                            (
                                "href".to_string(),
                                serde_json::json!("https://x.example/a\\*b"),
                            ),
                            ("target".to_string(), serde_json::json!("_blank")),
                            (
                                "rel".to_string(),
                                serde_json::json!("noopener noreferrer nofollow"),
                            ),
                            ("class".to_string(), serde_json::Value::Null),
                            ("title".to_string(), serde_json::Value::Null),
                        ]),
                    }],
                )],
                text: None,
                marks: Vec::new(),
            }],
            text: None,
            marks: Vec::new(),
        };
        let exported = crate::pm_to_markdown(&link_doc).unwrap();
        assert!(!exported.starts_with("    "));
        let reparsed = crate::markdown_to_pm(&exported).unwrap();
        let first_block = reparsed.content.first().unwrap();
        assert_eq!(first_block.kind, "paragraph");
        assert_eq!(
            first_block
                .content
                .first()
                .unwrap()
                .marks
                .first()
                .unwrap()
                .attrs
                .get("href"),
            Some(&serde_json::json!("https://x.example/a\\*b"))
        );

        let em =
            crate::markdown_to_pm("*outer ![a *b* c](https://example.com/x.png) more*").unwrap();
        let last = em.content.first().unwrap().content.last().unwrap();
        assert_eq!(last.text.as_deref(), Some(" more"));
        assert!(last.marks.iter().any(|m| m.kind == "italic"));

        let many = "](".repeat(30_000);
        let _ = crate::md::import_blocks::strip_link_dest_controls(&many);
    }

    #[test]
    fn link_destination_wraps_carriage_return_like_newline() {
        let dest = super::link_destination("https://x.example/a\rb", None);
        assert!(!dest.contains('\r'), "raw CR in destination: {dest:?}");
        assert_eq!(dest, "(<https://x.example/ab>)");
    }

    #[test]
    fn link_with_carriage_return_in_href_exports_without_raw_cr() {
        let link = crate::PmMark {
            kind: "link".to_string(),
            attrs: std::collections::BTreeMap::from([
                (
                    "href".to_string(),
                    serde_json::json!("https://x.example/a\rb"),
                ),
                ("target".to_string(), serde_json::json!("_blank")),
                (
                    "rel".to_string(),
                    serde_json::json!("noopener noreferrer nofollow"),
                ),
                ("class".to_string(), serde_json::Value::Null),
                ("title".to_string(), serde_json::Value::Null),
            ]),
        };
        let paragraph = PmNode {
            kind: "paragraph".to_string(),
            attrs: BTreeMap::new(),
            content: vec![text_node("go", vec![link])],
            text: None,
            marks: Vec::new(),
        };
        let mut doc = PmNode {
            kind: "doc".to_string(),
            attrs: BTreeMap::new(),
            content: vec![paragraph],
            text: None,
            marks: Vec::new(),
        };
        crate::validate::normalize_doc(&mut doc);
        let md = crate::pm_to_markdown(&doc).expect("export");
        assert!(!md.contains('\r'), "raw CR in export: {md:?}");
        assert!(md.contains("(<https://x.example/ab>)"), "md: {md:?}");
    }

    #[test]
    fn all_space_code_span_round_trips_without_growing() {
        for md in ["`   `", "` `"] {
            let first =
                crate::pm_to_markdown(&crate::markdown_to_pm(md).expect("import")).expect("export");
            assert_eq!(first, md, "first export of {md:?}");
            let reparsed = crate::markdown_to_pm(&first).expect("reimport");
            let second = crate::pm_to_markdown(&reparsed).expect("re-export");
            assert_eq!(second, first, "second export of {md:?}");
        }
    }
}
