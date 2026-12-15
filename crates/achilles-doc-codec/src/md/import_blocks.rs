//! Block-finalization helpers for Markdown import.

use std::collections::BTreeMap;

use pulldown_cmark::{Alignment, HeadingLevel};
use serde_json::Value;

use super::import::{ActiveMark, InlineItem, ListEntry};
use crate::url::{parse_blob_ref, validate_url};
use crate::{PmMark, PmNode};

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

pub(crate) fn text_pnode(text: &str, marks: Vec<PmMark>) -> PmNode {
    PmNode {
        kind: "text".to_string(),
        attrs: BTreeMap::new(),
        content: Vec::new(),
        text: Some(text.to_string()),
        marks,
    }
}

pub(crate) fn simple_pm(kind: &str) -> PmMark {
    PmMark {
        kind: kind.to_string(),
        attrs: BTreeMap::new(),
    }
}

/// UTF-8 byte cap of image `alt` and `title` and of link `title` (`maxLen` in `doc-schema.v1.json`).
pub(crate) const MAX_ATTR_BYTES: usize = 1024;

/// Cuts `text` to at most `max_bytes` bytes, never inside a UTF-8 character.
pub(crate) fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    let mut end = text.len().min(max_bytes);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.get(..end).unwrap_or_default().to_string()
}

pub(crate) fn link_pm(href: &str, title: Option<&str>) -> PmMark {
    let mut attrs = BTreeMap::new();
    attrs.insert("href".to_string(), Value::String(href.to_string()));
    if let Some(title) = title
        && !title.is_empty()
    {
        attrs.insert("title".to_string(), Value::String(title.to_string()));
    }
    PmMark {
        kind: "link".to_string(),
        attrs,
    }
}

pub(crate) fn marks_to_pm(marks: &[ActiveMark], code: bool) -> Vec<PmMark> {
    if code || marks.iter().any(|m| m.kind() == "code") {
        return vec![simple_pm("code")];
    }
    let mut out: Vec<PmMark> = Vec::with_capacity(marks.len());
    for mark in marks {
        let pm = match mark {
            ActiveMark::Simple(kind) => simple_pm(kind),
            ActiveMark::Link { href, title } => link_pm(href, title.as_deref()),
        };
        // Nested marks of one kind (`*a *b* c*`) collapse to the outermost one.
        if !out.iter().any(|kept| kept.kind == pm.kind) {
            out.push(pm);
        }
    }
    out
}

pub(crate) fn downgrade_image(
    src: &str,
    alt: &str,
    title: Option<&str>,
    marks: &[ActiveMark],
) -> PmNode {
    // A disallowed `src` is never echoed as text: only `alt` survives.
    let url_ok = validate_url(src).is_ok();
    let label = if url_ok && alt.is_empty() {
        src.to_string()
    } else {
        alt.to_string()
    };
    let mut pm_marks = marks_to_pm(marks, false);
    let has_link = pm_marks.iter().any(|m| m.kind == "link");
    let has_code = pm_marks.iter().any(|m| m.kind == "code");
    if url_ok && !has_link && !has_code {
        pm_marks.push(link_pm(src, title));
    }
    text_pnode(&label, pm_marks)
}

pub(crate) fn promotion_image_node(src: &str, alt: &str, title: Option<&str>) -> PmNode {
    let mut attrs = BTreeMap::new();
    attrs.insert("src".to_string(), Value::String(src.to_string()));
    if alt.is_empty() {
        attrs.insert("alt".to_string(), Value::Null);
    } else {
        attrs.insert("alt".to_string(), Value::String(alt.to_string()));
    }
    match title {
        Some(title) if !title.is_empty() => {
            attrs.insert("title".to_string(), Value::String(title.to_string()));
        }
        _ => {
            attrs.insert("title".to_string(), Value::Null);
        }
    }
    PmNode {
        kind: "image".to_string(),
        attrs,
        content: Vec::new(),
        text: None,
        marks: Vec::new(),
    }
}

pub(crate) fn resolve_inline(items: Vec<InlineItem>) -> Vec<PmNode> {
    let mut out: Vec<PmNode> = Vec::new();
    for item in items {
        match item {
            InlineItem::Node(node) => out.push(node),
            InlineItem::Img {
                src,
                alt,
                title,
                marks,
            } => out.push(downgrade_image(&src, &alt, title.as_deref(), &marks)),
        }
    }
    out
}

pub(crate) fn finalize_paragraph_node(items: Vec<InlineItem>) -> PmNode {
    if items.len() == 1
        && let Some(InlineItem::Img {
            src, alt, title, ..
        }) = items.first()
        && parse_blob_ref(src).is_some()
    {
        return promotion_image_node(src, alt, title.as_deref());
    }
    PmNode {
        kind: "paragraph".to_string(),
        attrs: BTreeMap::new(),
        content: resolve_inline(items),
        text: None,
        marks: Vec::new(),
    }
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

/// Strips tabs inside single-line inline link destinations (`](...)`)
/// so obfuscated destinations (`JaVa<TAB>Script:`, `/<TAB>/evil.com`)
/// still parse as links and are then rejected by `validate_url`, per
/// the WHATWG-aligned rules. Newlines are never touched (multi-line
/// destinations keep their meaning), and fenced code blocks, indented
/// code blocks, and inline code spans are left untouched. Only
/// destinations containing `:` or starting with `/` are rewritten.
pub(crate) fn strip_link_dest_controls(md: &str) -> String {
    let chars: Vec<char> = md.chars().collect();
    let mut out = String::with_capacity(md.len());
    let mut i = 0usize;
    let mut fence: Option<(char, usize)> = None;
    let mut inline_code: Option<usize> = None;
    let mut line_start = true;
    let mut indented = false;
    let mut indent = 0usize;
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
                for _ in 0..run_len {
                    out.push(run_char);
                }
                i += run_len;
                line_start = false;
                indent = 0;
                continue;
            }
            out.push(c);
            line_start = c == '\n';
            indent = 0;
            i += 1;
            continue;
        }
        if indented {
            out.push(c);
            if c == '\n' {
                indented = false;
                line_start = true;
                indent = 0;
            }
            i += 1;
            continue;
        }
        if line_start && inline_code.is_none() {
            if c == '\t' && indent == 0 {
                indented = true;
                out.push(c);
                i += 1;
                continue;
            }
            if c == ' ' {
                indent += 1;
                if indent >= 4 {
                    indented = true;
                }
                out.push(c);
                i += 1;
                continue;
            }
            if let Some(run) = fence_run(&chars, i) {
                fence = Some(run);
                for _ in 0..run.1 {
                    out.push(run.0);
                }
                i += run.1;
                line_start = false;
                continue;
            }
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
            let span_start = i + 2;
            if !matches!(chars.get(span_start), Some('<')) {
                // Destination region: this line only, up to the first space,
                // quote, newline, bracket, or paren. Brackets and parens end
                // the scan too, so each scan stops at the next `](` and the
                // whole pass stays linear on inputs like `](](](`.
                let mut j = span_start;
                let max_j = span_start.saturating_add(2048).min(chars.len());
                while j < max_j {
                    let Some(ch) = chars.get(j) else {
                        break;
                    };
                    if matches!(ch, ' ' | '"' | '\'' | '(' | ')' | '[' | ']' | '\n' | '\r') {
                        break;
                    }
                    if *ch == '\\' {
                        j += 2;
                        continue;
                    }
                    j += 1;
                }
                if let Some(dest) = chars.get(span_start..j) {
                    let has_tab = dest.contains(&'\t');
                    let suspicious = dest.contains(&':') || dest.first() == Some(&'/');
                    if has_tab && suspicious {
                        out.push(']');
                        out.push('(');
                        for ch in dest {
                            if *ch != '\t' {
                                out.push(*ch);
                            }
                        }
                        line_start = false;
                        i = j;
                        continue;
                    }
                }
            }
        }
        out.push(c);
        if c == '\n' {
            line_start = true;
            indent = 0;
        } else if c != ' ' && c != '\t' {
            line_start = false;
        }
        i += 1;
    }
    out
}

#[cfg(test)]
#[allow(
    clippy::panic,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests"
)]
mod tests {
    use super::strip_link_dest_controls;
    use crate::{CodecError, PmNode, ViolationKind};

    fn kinds(doc: &PmNode) -> Vec<&str> {
        doc.content.iter().map(|n| n.kind.as_str()).collect()
    }

    #[test]
    fn strips_only_suspicious_single_line_tabs() {
        assert_eq!(
            strip_link_dest_controls("[a](JaVa\tScript:alert(1))"),
            "[a](JaVaScript:alert(1))"
        );
        assert_eq!(
            strip_link_dest_controls("[a](/\t/evil.com)"),
            "[a](//evil.com)"
        );
        assert_eq!(strip_link_dest_controls("[a](foo\tbar)"), "[a](foo\tbar)");
        assert_eq!(
            strip_link_dest_controls("[a](https://example.com/a\tb)"),
            "[a](https://example.com/ab)"
        );
    }

    #[test]
    fn never_strips_newlines_or_code_contexts() {
        assert_eq!(strip_link_dest_controls("[a](x\ny)"), "[a](x\ny)");
        assert_eq!(
            strip_link_dest_controls("[text](https://example.com\n\"title\")"),
            "[text](https://example.com\n\"title\")"
        );
        assert_eq!(strip_link_dest_controls("    [a](x\ty)"), "    [a](x\ty)");
        assert_eq!(strip_link_dest_controls("\t[a](x\ty)"), "\t[a](x\ty)");
        assert_eq!(
            strip_link_dest_controls("```\n[a](JaVa\tScript:x)\n```"),
            "```\n[a](JaVa\tScript:x)\n```"
        );
        assert_eq!(strip_link_dest_controls("`[a](x\ty)`"), "`[a](x\ty)`");
    }

    #[test]
    fn marker_lines_abort_only_when_pathological() {
        let deep = format!("{}x", "- ".repeat(40));
        match crate::markdown_to_pm(&deep) {
            Err(CodecError::Schema(violations)) => {
                assert!(
                    violations
                        .0
                        .iter()
                        .any(|v| v.kind == ViolationKind::TooDeep),
                    "expected TooDeep, got {violations:?}"
                );
            }
            other => panic!("expected TooDeep schema error, got {other:?}"),
        }
        let dashes = "-".repeat(40);
        let doc = crate::markdown_to_pm(&dashes).expect("40 dashes parse");
        assert_eq!(kinds(&doc), vec!["horizontalRule"]);
        let spaced = "- ".repeat(33);
        let doc = crate::markdown_to_pm(&spaced).expect("33 spaced dashes parse");
        assert_eq!(kinds(&doc), vec!["horizontalRule"]);
        let fenced = format!("```\n{dashes}\n```");
        let doc = crate::markdown_to_pm(&fenced).expect("fenced dashes parse");
        assert_eq!(kinds(&doc), vec!["codeBlock"]);
        let text = doc
            .content
            .first()
            .and_then(|block| block.content.first())
            .and_then(|text| text.text.clone())
            .unwrap_or_default();
        assert_eq!(text, dashes);
    }

    #[test]
    fn downgraded_image_never_falls_back_to_src() {
        let doc = crate::markdown_to_pm("![my alt](javascript:alert(1))")
            .expect("invalid image src parses as text");
        assert_eq!(crate::plain_text(&doc, usize::MAX), "my alt");
        let serialized = serde_json::to_string(&doc).expect("serialize");
        assert!(!serialized.contains("javascript"), "{serialized}");
        assert!(!serialized.contains("link"), "{serialized}");
        let doc = crate::markdown_to_pm("![](ftp://x.com/a.png)")
            .expect("invalid image src parses as empty text");
        assert_eq!(crate::plain_text(&doc, usize::MAX), "");
        let serialized = serde_json::to_string(&doc).expect("serialize");
        assert!(!serialized.contains("ftp"), "{serialized}");
    }

    #[test]
    fn closing_backtick_fence_does_not_disable_tab_stripping_afterwards() {
        let md = "```\ncode\n```\n\n[a](JaVa\tScript:x)";
        let doc = crate::markdown_to_pm(md).expect("parses cleanly");
        assert_eq!(crate::plain_text(&doc, usize::MAX), "code\na");
    }

    fn mark_kinds(node: &PmNode) -> Vec<&str> {
        node.marks.iter().map(|m| m.kind.as_str()).collect()
    }

    #[test]
    fn nested_emphasis_imports_one_mark_per_kind() {
        for (md, kind) in [("*a *b* c*", "italic"), ("**a **b** c**", "bold")] {
            let doc = crate::markdown_to_pm(md).expect("parses");
            let paragraph = doc.content.first().expect("paragraph");
            assert!(!paragraph.content.is_empty(), "{md}");
            for text in &paragraph.content {
                assert_eq!(mark_kinds(text), vec![kind], "{md}: text {:?}", text.text);
            }
        }
    }

    #[test]
    fn destination_scan_is_linear_on_pathological_input() {
        for md in ["](".repeat(256_000), "[a](".repeat(128_000)] {
            let started = std::time::Instant::now();
            let _ = strip_link_dest_controls(&md);
            let elapsed = started.elapsed();
            assert!(
                elapsed < std::time::Duration::from_millis(2_000),
                "input of {} bytes took {elapsed:?}",
                md.len()
            );
        }
    }

    #[test]
    fn tab_inside_javascript_destination_is_still_stripped_and_rejected() {
        assert_eq!(
            strip_link_dest_controls("[sneaky](JaVa\tScript:alert(1))"),
            "[sneaky](JaVaScript:alert(1))"
        );
        let doc = crate::markdown_to_pm("[sneaky](JaVa\tScript:alert(1))").expect("parses");
        assert_eq!(crate::plain_text(&doc, usize::MAX), "sneaky");
        let serialized = serde_json::to_string(&doc).expect("serialize");
        assert!(
            !serialized.to_lowercase().contains("javascript"),
            "{serialized}"
        );
    }

    #[test]
    fn attr_cap_matches_schema_max_len() {
        let schema = crate::schema().expect("schema");
        let image_alt = schema
            .nodes
            .get("image")
            .and_then(|spec| spec.attrs.get("alt"))
            .and_then(|attr| attr.max_len);
        let image_title = schema
            .nodes
            .get("image")
            .and_then(|spec| spec.attrs.get("title"))
            .and_then(|attr| attr.max_len);
        let link_title = schema
            .marks
            .get("link")
            .and_then(|spec| spec.attrs.get("title"))
            .and_then(|attr| attr.max_len);
        assert_eq!(image_alt, Some(super::MAX_ATTR_BYTES));
        assert_eq!(image_title, Some(super::MAX_ATTR_BYTES));
        assert_eq!(link_title, Some(super::MAX_ATTR_BYTES));
    }
}
