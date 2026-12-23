//! Canonical CommonMark + GFM export from validated ProseMirror documents.

use serde_json::Value;

use super::escape::{
    InlineCtx, escape_text_fresh, escape_title, longest_backtick_run, render_inline,
};
use crate::table_map::pm_int;
use crate::validate::{normalize_code_newlines, validate_doc};
use crate::{CodecError, ImageExportMode, MarkdownExportOptions, PmNode};

pub fn pm_to_markdown(doc: &PmNode) -> Result<String, CodecError> {
    pm_to_markdown_with_options(doc, MarkdownExportOptions::default())
}

pub fn pm_to_markdown_with_options(
    doc: &PmNode,
    opts: MarkdownExportOptions,
) -> Result<String, CodecError> {
    validate_doc(doc).map_err(CodecError::Schema)?;
    Ok(render_block_sequence(&doc.content, &opts))
}

fn render_block_sequence(blocks: &[PmNode], opts: &MarkdownExportOptions) -> String {
    let mut parts: Vec<String> = Vec::new();
    for block in blocks {
        let rendered = render_block(block, opts);
        if !rendered.is_empty() {
            parts.push(rendered);
        }
    }
    parts.join("\n\n")
}

fn attr_str<'a>(node: &'a PmNode, name: &str) -> Option<&'a str> {
    node.attrs.get(name).and_then(Value::as_str)
}

fn render_block(node: &PmNode, opts: &MarkdownExportOptions) -> String {
    match node.kind.as_str() {
        "paragraph" => render_inline(
            &node.content,
            InlineCtx {
                hard_break_space: false,
                line_start: true,
            },
        ),
        "heading" => {
            let level = pm_int(node, "level").unwrap_or(1).clamp(1, 6) as usize;
            let inline = render_inline(
                &node.content,
                InlineCtx {
                    hard_break_space: true,
                    line_start: false,
                },
            );
            let hashes = "#".repeat(level);
            if inline.is_empty() {
                hashes
            } else {
                format!("{hashes} {}", escape_heading_tail(&inline))
            }
        }
        "codeBlock" => {
            let text: String = node
                .content
                .iter()
                .filter(|c| c.kind == "text")
                .filter_map(|c| c.text.as_deref())
                .collect();
            let text = normalize_code_newlines(&text);
            let fence_len = (longest_backtick_run(&text) + 1).max(3);
            let fence = "`".repeat(fence_len);
            let language = attr_str(node, "language").unwrap_or("");
            format!("{fence}{language}\n{text}\n{fence}")
        }
        "blockquote" => {
            let inner = render_block_sequence(&node.content, opts);
            if inner.is_empty() {
                return ">".to_string();
            }
            inner
                .lines()
                .map(|line| {
                    if line.is_empty() {
                        ">".to_string()
                    } else {
                        format!("> {line}")
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        "horizontalRule" => "---".to_string(),
        "image" => render_image_block(node, opts),
        "bulletList" | "orderedList" | "taskList" => render_list(node, opts),
        "table" => render_table(node, opts),
        "doc" => render_block_sequence(&node.content, opts),
        "text" => {
            let text = node.text.clone().unwrap_or_default();
            let cleaned: String = text
                .chars()
                .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
                .collect();
            escape_text_fresh(&cleaned, true)
        }
        "mention" => render_inline(
            std::slice::from_ref(node),
            InlineCtx {
                hard_break_space: true,
                line_start: true,
            },
        ),
        _ => render_block_sequence(&node.content, opts),
    }
}

/// Escapes a trailing `#` run so the parser does not read it as an ATX closing sequence.
fn escape_heading_tail(inline: &str) -> String {
    let body = inline.trim_end_matches(' ');
    let stem = body.trim_end_matches('#');
    let hashes = body.len() - stem.len();
    if hashes == 0 {
        return inline.to_string();
    }
    let mut out = String::with_capacity(inline.len() + 2 * hashes);
    out.push_str(stem);
    for _ in 0..hashes {
        out.push_str("\\#");
    }
    out.extend(std::iter::repeat_n(' ', inline.len() - body.len()));
    out
}

fn escape_alt(alt: &str) -> String {
    let mut out = String::with_capacity(alt.len());
    for c in alt.chars() {
        match c {
            '\\' | '[' | ']' => {
                out.push('\\');
                out.push(c);
            }
            '\n' | '\r' => out.push(' '),
            _ => out.push(c),
        }
    }
    out
}

/// Every carriage return and newline as one space.
fn one_line(text: &str) -> String {
    text.replace(['\r', '\n'], " ")
}

fn render_image_block(node: &PmNode, opts: &MarkdownExportOptions) -> String {
    let alt = attr_str(node, "alt").unwrap_or("");
    match opts.image_mode {
        // One line: a line break would leave the rest of the alt text as a block of its own.
        ImageExportMode::AltText => escape_text_fresh(&one_line(alt), true),
        ImageExportMode::BlobPath => {
            let src = attr_str(node, "src").unwrap_or("");
            let label = escape_alt(alt);
            let title = attr_str(node, "title").unwrap_or("");
            if title.is_empty() {
                format!("![{label}]({src})")
            } else {
                format!("![{label}]({src} \"{}\")", escape_title(title))
            }
        }
    }
}

fn is_list_kind(kind: &str) -> bool {
    matches!(kind, "bulletList" | "orderedList" | "taskList")
}

fn render_list(node: &PmNode, opts: &MarkdownExportOptions) -> String {
    let loose = node.content.iter().any(|item| {
        item.content
            .iter()
            .filter(|b| !is_list_kind(&b.kind))
            .count()
            > 1
    });
    let start = pm_int(node, "start").unwrap_or(1);
    let mut rendered_items: Vec<String> = Vec::new();
    for (idx, item) in node.content.iter().enumerate() {
        let marker = match node.kind.as_str() {
            "orderedList" => format!("{}. ", start + idx as i64),
            "taskList" => {
                let checked = item
                    .attrs
                    .get("checked")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if checked {
                    "- [x] ".to_string()
                } else {
                    "- [ ] ".to_string()
                }
            }
            _ => "- ".to_string(),
        };
        let width = marker.chars().count();
        let body = if loose {
            render_block_sequence(&item.content, opts)
        } else {
            let parts: Vec<String> = item
                .content
                .iter()
                .map(|block| render_block(block, opts))
                .filter(|part| !part.is_empty())
                .collect();
            parts.join("\n")
        };
        if body.is_empty() {
            rendered_items.push(marker.trim_end().to_string());
            continue;
        }
        // Continuation lines align with the `- ` bullet. A task marker `[ ] ` is
        // item text, so its extra width must not push the lines further in.
        let indent_width = if node.kind == "taskList" { 2 } else { width };
        let indent = " ".repeat(indent_width);
        let mut lines: Vec<String> = Vec::new();
        for (line_idx, line) in body.lines().enumerate() {
            if line_idx == 0 {
                lines.push(format!("{marker}{line}"));
            } else if line.is_empty() {
                lines.push(String::new());
            } else {
                lines.push(format!("{indent}{line}"));
            }
        }
        rendered_items.push(lines.join("\n"));
    }
    if loose {
        rendered_items.join("\n\n")
    } else {
        rendered_items.join("\n")
    }
}

fn flatten_cell(node: &PmNode, opts: &MarkdownExportOptions) -> String {
    match node.kind.as_str() {
        "paragraph" | "heading" => render_inline(
            &node.content,
            InlineCtx {
                hard_break_space: true,
                line_start: false,
            },
        ),
        "codeBlock" => {
            let text: String = node
                .content
                .iter()
                .filter(|c| c.kind == "text")
                .filter_map(|c| c.text.as_deref())
                .collect();
            let cleaned: String = text
                .chars()
                .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
                .collect();
            escape_text_fresh(&cleaned, false)
        }
        "text" | "mention" | "hardBreak" | "image"
            if !node.content.is_empty() || node.kind != "image" =>
        {
            render_inline(
                std::slice::from_ref(node),
                InlineCtx {
                    hard_break_space: true,
                    line_start: false,
                },
            )
        }
        "image" => match opts.image_mode {
            ImageExportMode::AltText => {
                escape_text_fresh(&one_line(attr_str(node, "alt").unwrap_or("")), false)
            }
            ImageExportMode::BlobPath => {
                let alt = attr_str(node, "alt").unwrap_or("");
                let label = escape_alt(alt).replace('|', "\\|");
                let src = attr_str(node, "src").unwrap_or("");
                match attr_str(node, "title") {
                    Some(title) if !title.is_empty() => {
                        let title = escape_title(title).replace('|', "\\|");
                        format!("![{label}]({src} \"{title}\")")
                    }
                    _ => format!("![{label}]({src})"),
                }
            }
        },
        _ => {
            let parts: Vec<String> = node
                .content
                .iter()
                .map(|child| flatten_cell(child, opts))
                .filter(|part| !part.is_empty())
                .collect();
            parts.join(" ")
        }
    }
}

fn render_table(node: &PmNode, opts: &MarkdownExportOptions) -> String {
    // Placement expansion over the TableMap grid.
    let mut occupied_until: Vec<i64> = Vec::new();
    let mut aligns: Vec<Option<String>> = Vec::new();
    let mut expanded: Vec<Vec<Option<&PmNode>>> = Vec::new();
    let mut width: usize = 0;
    for (row_idx, row) in node.content.iter().enumerate() {
        let row_i = row_idx as i64;
        let mut slots: Vec<Option<&PmNode>> = Vec::new();
        let mut col: i64 = 0;
        for cell in row
            .content
            .iter()
            .filter(|c| matches!(c.kind.as_str(), "tableCell" | "tableHeader"))
        {
            while col < occupied_until.len() as i64 {
                match occupied_until.get(col as usize) {
                    Some(&until) if until > row_i => col += 1,
                    _ => break,
                }
            }
            let colspan = pm_int(cell, "colspan").unwrap_or(1).clamp(1, 100_000);
            let rowspan = pm_int(cell, "rowspan").unwrap_or(1).clamp(1, 100_000);
            let align = attr_str(cell, "align").map(ToString::to_string);
            let end = col + colspan;
            if slots.len() < end as usize {
                slots.resize(end as usize, None);
            }
            if aligns.len() < end as usize {
                aligns.resize(end as usize, None);
            }
            if let Some(slot) = slots.get_mut(col as usize) {
                *slot = Some(cell);
            }
            for c in col..end {
                if let Some(slot) = aligns.get_mut(c as usize)
                    && slot.is_none()
                {
                    *slot = align.clone();
                }
            }
            let until = row_i + rowspan;
            if occupied_until.len() < end as usize {
                occupied_until.resize(end as usize, 0);
            }
            if let Some(slots) = occupied_until.get_mut(col as usize..end as usize) {
                for slot in slots {
                    if *slot < until {
                        *slot = until;
                    }
                }
            }
            col = end;
        }
        if slots.len() > width {
            width = slots.len();
        }
        expanded.push(slots);
    }
    if width == 0 {
        return String::new();
    }
    let has_header = node
        .content
        .first()
        .is_some_and(|row| row.content.iter().any(|c| c.kind == "tableHeader"));
    let mut lines: Vec<String> = Vec::new();
    let render_row = |slots: &[Option<&PmNode>]| -> String {
        let mut cells: Vec<String> = Vec::new();
        for col in 0..width {
            let text = match slots.get(col) {
                Some(Some(cell)) => flatten_cell(cell, opts),
                _ => String::new(),
            };
            cells.push(text);
        }
        let mut line = String::new();
        for cell in &cells {
            line.push_str("| ");
            line.push_str(cell);
            line.push(' ');
        }
        line.push('|');
        line
    };
    let mut start_row = 0usize;
    if has_header {
        if let Some(header) = expanded.first() {
            lines.push(render_row(header));
        }
        start_row = 1;
    } else {
        lines.push(render_row(&[]));
    }
    let mut separator = String::new();
    for col in 0..width {
        let marker = match aligns.get(col).and_then(|a| a.as_deref()) {
            Some("left") => ":---",
            Some("center") => ":---:",
            Some("right") => "---:",
            _ => "---",
        };
        separator.push_str("| ");
        separator.push_str(marker);
        separator.push(' ');
    }
    separator.push('|');
    lines.push(separator);
    for row in expanded.get(start_row..).into_iter().flatten() {
        lines.push(render_row(row));
    }
    lines.join("\n")
}

#[cfg(test)]
#[allow(
    clippy::panic,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests"
)]
mod tests {
    use super::pm_to_markdown_with_options;
    use crate::validate::normalize_doc;
    use crate::{ImageExportMode, MarkdownExportOptions, PmNode};
    use serde_json::Value;
    use std::collections::BTreeMap;

    fn node(kind: &str, content: Vec<PmNode>) -> PmNode {
        PmNode {
            kind: kind.to_string(),
            attrs: BTreeMap::new(),
            content,
            text: None,
            marks: Vec::new(),
        }
    }

    #[test]
    fn image_in_table_cell_honors_export_mode() {
        let uuid = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
        let mut image = node("image", Vec::new());
        image.attrs.insert(
            "src".to_string(),
            Value::String(format!("/v1/blobs/{uuid}")),
        );
        image
            .attrs
            .insert("alt".to_string(), Value::String("cat".to_string()));
        let mut cell = node("tableCell", vec![image]);
        cell.attrs.insert("colspan".to_string(), Value::from(1));
        cell.attrs.insert("rowspan".to_string(), Value::from(1));
        let mut doc = node(
            "doc",
            vec![node("table", vec![node("tableRow", vec![cell])])],
        );
        normalize_doc(&mut doc);
        let blob_md = pm_to_markdown_with_options(
            &doc,
            MarkdownExportOptions {
                image_mode: ImageExportMode::BlobPath,
            },
        )
        .expect("export");
        assert!(
            blob_md.contains(&format!("![cat](/v1/blobs/{uuid})")),
            "blob md: {blob_md}"
        );
        let alt_md = pm_to_markdown_with_options(
            &doc,
            MarkdownExportOptions {
                image_mode: ImageExportMode::AltText,
            },
        )
        .expect("export");
        assert!(alt_md.contains("cat"), "alt md: {alt_md}");
        assert!(!alt_md.contains("/v1/blobs/"), "alt md: {alt_md}");

        // Newlines in AltText image alt or mention label inside table cell stay single-line.
        let mut nl_img = node("image", Vec::new());
        nl_img.attrs.insert(
            "src".to_string(),
            Value::String(format!("/v1/blobs/{uuid}")),
        );
        nl_img
            .attrs
            .insert("alt".to_string(), Value::String("a\nb".to_string()));
        let mut nl_mention = node("mention", Vec::new());
        nl_mention
            .attrs
            .insert("id".to_string(), Value::String(uuid.to_string()));
        nl_mention
            .attrs
            .insert("label".to_string(), Value::String("x\ny".to_string()));
        nl_mention.attrs.insert(
            "mentionSuggestionChar".to_string(),
            Value::String("@".to_string()),
        );
        let mut c1 = node("tableCell", vec![nl_img]);
        c1.attrs.insert("colspan".to_string(), Value::from(1));
        c1.attrs.insert("rowspan".to_string(), Value::from(1));
        let mut c2 = node("tableCell", vec![node("paragraph", vec![nl_mention])]);
        c2.attrs.insert("colspan".to_string(), Value::from(1));
        c2.attrs.insert("rowspan".to_string(), Value::from(1));
        let mut nl_doc = node(
            "doc",
            vec![node("table", vec![node("tableRow", vec![c1, c2])])],
        );
        normalize_doc(&mut nl_doc);
        let exported = pm_to_markdown_with_options(
            &nl_doc,
            MarkdownExportOptions {
                image_mode: ImageExportMode::AltText,
            },
        )
        .expect("export");
        assert!(exported.contains("| a b | @x y |"), "exported: {exported}");
    }

    #[test]
    fn image_block_alt_text_stays_on_one_line() {
        let mut image = node("image", Vec::new());
        image.attrs.insert(
            "src".to_string(),
            Value::String("/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90".to_string()),
        );
        image.attrs.insert(
            "alt".to_string(),
            Value::String("site plan\r\n```\nsecond\rline".to_string()),
        );
        let mut doc = node("doc", vec![image]);
        normalize_doc(&mut doc);
        let exported = pm_to_markdown_with_options(
            &doc,
            MarkdownExportOptions {
                image_mode: ImageExportMode::AltText,
            },
        )
        .expect("export");
        assert_eq!(exported, "site plan  \\`\\`\\` second line");
    }

    fn text_node(text: &str) -> PmNode {
        PmNode {
            kind: "text".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: Some(text.to_string()),
            marks: Vec::new(),
        }
    }

    fn export_plain(doc: &PmNode) -> String {
        crate::pm_to_markdown(doc).expect("export")
    }

    /// Source Markdown must export to itself, and re-importing that output must export to the same text.
    fn assert_fixpoint(md: &str) {
        let doc = crate::markdown_to_pm(md).expect("import");
        let exported = export_plain(&doc);
        assert_eq!(exported, md, "first export differs from the source");
        let reparsed = crate::markdown_to_pm(&exported).expect("reimport");
        assert_eq!(export_plain(&reparsed), exported, "second export differs");
    }

    #[test]
    fn nested_checklist_is_a_fixpoint() {
        assert_fixpoint("- [ ] parent\n  - [x] child");
    }

    #[test]
    fn task_item_with_two_paragraphs_is_a_fixpoint() {
        assert_fixpoint("- [ ] First para\n\n  Second para\n\n- [x] Next task");
    }

    #[test]
    fn task_item_with_code_block_and_blockquote_is_a_fixpoint() {
        assert_fixpoint("- [ ] Intro\n\n  ```rust\n  fn ok() {}\n  ```\n\n  > Quoted");
    }

    fn first_code_text(node: &PmNode) -> Option<String> {
        if node.kind == "codeBlock" {
            return Some(
                node.content
                    .iter()
                    .filter_map(|c| c.text.as_deref())
                    .collect(),
            );
        }
        node.content.iter().find_map(first_code_text)
    }

    #[test]
    fn code_block_carriage_returns_never_reach_the_export() {
        let payload = "a\r<img src=x onerror=alert(1)>\rb";
        let item = node(
            "listItem",
            vec![
                node("paragraph", vec![text_node("intro")]),
                node("codeBlock", vec![text_node(payload)]),
            ],
        );
        let doc = node("doc", vec![node("bulletList", vec![item])]);
        let md = export_plain(&doc);
        assert!(!md.contains('\r'), "raw CR in export: {md:?}");
        let reparsed = crate::markdown_to_pm(&md).expect("reimport");
        assert_eq!(
            first_code_text(&reparsed).as_deref(),
            Some("a\n<img src=x onerror=alert(1)>\nb"),
            "md: {md:?}"
        );
    }

    fn heading_doc(text: &str) -> PmNode {
        let mut heading = node("heading", vec![text_node(text)]);
        heading.attrs.insert("level".to_string(), Value::from(1));
        node("doc", vec![heading])
    }

    #[test]
    fn heading_trailing_hash_run_is_escaped_and_round_trips() {
        let cases = [
            ("title #", "# title \\#"),
            ("title ###", "# title \\#\\#\\#"),
            ("###", "# \\#\\#\\#"),
        ];
        for (text, expected) in cases {
            let md = export_plain(&heading_doc(text));
            assert_eq!(md, expected, "export of {text:?}");
            let reparsed = crate::markdown_to_pm(&md).expect("reimport");
            assert_eq!(
                crate::plain_text(&reparsed, usize::MAX),
                text,
                "reimported text of {text:?}"
            );
            assert_eq!(export_plain(&reparsed), md, "second export of {text:?}");
        }
    }
}
