//! Canonical CommonMark + GFM export from validated ProseMirror documents.

use serde_json::Value;

use super::escape::{
    InlineCtx, escape_text_fresh, escape_title, longest_backtick_run, render_inline,
};
use crate::table_map::pm_int;
use crate::validate::validate_doc;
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
                format!("{hashes} {inline}")
            }
        }
        "codeBlock" => {
            let text: String = node
                .content
                .iter()
                .filter(|c| c.kind == "text")
                .filter_map(|c| c.text.as_deref())
                .collect();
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

fn render_image_block(node: &PmNode, opts: &MarkdownExportOptions) -> String {
    let alt = attr_str(node, "alt").unwrap_or("");
    match opts.image_mode {
        ImageExportMode::AltText => escape_text_fresh(alt, true),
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
        let indent = " ".repeat(width);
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

fn flatten_cell(node: &PmNode, _opts: &MarkdownExportOptions) -> String {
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
        "image" => escape_text_fresh(attr_str(node, "alt").unwrap_or(""), false),
        _ => {
            let parts: Vec<String> = node
                .content
                .iter()
                .map(|child| flatten_cell(child, _opts))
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
            for slot in occupied_until
                .iter_mut()
                .skip(col as usize)
                .take(colspan as usize)
            {
                if *slot < until {
                    *slot = until;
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
    for row in expanded.iter().skip(start_row) {
        lines.push(render_row(row));
    }
    lines.join("\n")
}
