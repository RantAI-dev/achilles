//! A document as the Markdown file it downloads as (docs/doc-comments.md "Markdown export").
//! Images become their alt text, so no URL of ours leaves with the file.

use achilles_doc_codec::{
    CodecError, ImageExportMode, MarkdownExportOptions, PmNode, Repairs,
    pm_to_markdown_with_options, schema, y_to_pm,
};
use serde_json::Value;
use yrs::{Doc, ReadTxn, Transact};

use crate::ROOT;
use crate::convert::{ConvertError, fragment_to_ynodes};

/// The largest file an export may render.
pub const MAX_MARKDOWN_BYTES: usize = 32 * 1024 * 1024;

/// Why a document has no Markdown file. Carries no document content.
#[derive(Debug, thiserror::Error)]
pub enum MarkdownError {
    /// The file would be cut, or could pass [`MAX_MARKDOWN_BYTES`].
    #[error("document is too large to export")]
    TooLarge,
    #[error("stored document does not convert: {0}")]
    Convert(#[from] ConvertError),
    #[error("stored document does not render: {0}")]
    Codec(#[from] CodecError),
}

/// The whole document as ProseMirror nodes, for a file that another format writes. A document
/// that would be cut is [`MarkdownError::TooLarge`]. CPU work without I/O: call it from a
/// blocking thread.
pub fn document_content(doc: &Doc) -> Result<PmNode, MarkdownError> {
    let (pm, repairs) = read(doc)?;
    if is_cut(&repairs) {
        return Err(MarkdownError::TooLarge);
    }
    Ok(pm)
}

fn read(doc: &Doc) -> Result<(PmNode, Repairs), MarkdownError> {
    let nodes = {
        let txn = doc.transact();
        match txn.get_xml_fragment(ROOT) {
            Some(fragment) => fragment_to_ynodes(&fragment, &txn)?,
            None => Vec::new(),
        }
    };
    Ok(y_to_pm(&nodes)?)
}

/// Renders the whole document. CPU work without I/O: call it from a blocking thread.
pub fn document_markdown(doc: &Doc) -> Result<String, MarkdownError> {
    let (mut pm, repairs) = read(doc)?;
    blank_controls(&mut pm);
    // A cut file must not look complete, and the size is judged before anything is built.
    if is_cut(&repairs) || output_bound(&pm) > MAX_MARKDOWN_BYTES {
        return Err(MarkdownError::TooLarge);
    }
    let options = MarkdownExportOptions {
        image_mode: ImageExportMode::AltText,
    };
    Ok(pm_to_markdown_with_options(&pm, options)?)
}

/// Control characters as spaces, because a terminal that prints the file would obey them. Done
/// before rendering, so the escaping sees the text that leaves; the length never grows.
fn blank_controls(node: &mut PmNode) {
    let blank = |text: &mut String| {
        let control = |c: char| c.is_control() && !matches!(c, '\n' | '\r' | '\t');
        if text.contains(control) {
            *text = text.replace(control, " ");
        }
    };
    node.text.iter_mut().for_each(blank);
    let marks = node
        .marks
        .iter_mut()
        .flat_map(|mark| mark.attrs.values_mut());
    for value in node.attrs.values_mut().chain(marks) {
        if let Value::String(text) = value {
            blank(text);
        }
    }
    node.content.iter_mut().for_each(blank_controls);
}

/// Never less than the length of what [`document_markdown`] renders from `pm`.
pub(crate) fn output_bound(pm: &PmNode) -> usize {
    size(pm).bytes
}

fn is_cut(repairs: &Repairs) -> bool {
    repairs.truncated_text > 0
        || repairs.truncated_nodes > 0
        || repairs.truncated_table_rows > 0
        || repairs.truncated_table_cols > 0
}

/// An upper bound of what a node renders to. `lines` matters because every list and quote
/// around the node writes its indentation again in front of each one.
#[derive(Clone, Copy, Default)]
struct Size {
    bytes: usize,
    lines: usize,
}

/// Markdown escapes with one backslash, and only in front of ASCII punctuation.
fn escaped(text: &str) -> usize {
    text.len() + text.bytes().filter(u8::is_ascii_punctuation).count()
}

fn backticks(text: &str) -> usize {
    text.bytes().filter(|byte| *byte == b'`').count()
}

fn attr<'a>(attrs: &'a std::collections::BTreeMap<String, Value>, name: &str) -> &'a str {
    attrs.get(name).and_then(Value::as_str).unwrap_or("")
}

fn joined_text(node: &PmNode) -> String {
    node.content
        .iter()
        .filter_map(|child| child.text.as_deref())
        .collect()
}

/// One inline node with the delimiters of its marks, each opened and closed once at most.
fn inline_bytes(node: &PmNode) -> usize {
    match node.kind.as_str() {
        "text" => {
            let text = node.text.as_deref().unwrap_or("");
            let mut bytes = escaped(text);
            for mark in &node.marks {
                bytes += match mark.kind.as_str() {
                    // A code span is not escaped; its fence is longer than any run inside it.
                    "code" => 2 * (backticks(text) + 2),
                    "link" => {
                        9 + escaped(attr(&mark.attrs, "href")) + escaped(attr(&mark.attrs, "title"))
                    }
                    _ => 4,
                };
            }
            bytes
        }
        "mention" => 1 + escaped(attr(&node.attrs, "label")) + attr(&node.attrs, "id").len(),
        "hardBreak" => 2,
        "image" => escaped(attr(&node.attrs, "alt")),
        _ => node.content.iter().map(inline_bytes).sum(),
    }
}

/// Blocks with a blank line between them, the widest join the renderer uses.
fn sequence(blocks: &[PmNode]) -> Size {
    let mut total = Size::default();
    for (index, block) in blocks.iter().enumerate() {
        let size = size(block);
        let gap = if index == 0 { 0 } else { 1 };
        total.bytes += size.bytes + 2 * gap;
        total.lines += size.lines + gap;
    }
    total
}

fn size(node: &PmNode) -> Size {
    match node.kind.as_str() {
        "paragraph" | "heading" => Size {
            // Six `#` and a space, for a heading.
            bytes: 7 + node.content.iter().map(inline_bytes).sum::<usize>(),
            lines: 1 + node
                .content
                .iter()
                .filter(|c| c.kind == "hardBreak")
                .count(),
        },
        "codeBlock" => {
            let text = joined_text(node);
            let fence = backticks(&text) + 3;
            Size {
                bytes: text.len() + 2 * fence + 2 + attr(&node.attrs, "language").len(),
                lines: 3 + text.bytes().filter(|b| matches!(b, b'\n' | b'\r')).count(),
            }
        }
        "image" => Size {
            bytes: inline_bytes(node),
            lines: 1,
        },
        "horizontalRule" => Size { bytes: 3, lines: 1 },
        "blockquote" => {
            let inner = sequence(&node.content);
            let lines = inner.lines.max(1);
            Size {
                bytes: inner.bytes + 2 * lines,
                lines,
            }
        }
        "bulletList" | "orderedList" | "taskList" => list(node),
        "table" => table(node),
        "text" | "mention" | "hardBreak" => Size {
            bytes: inline_bytes(node),
            lines: 1,
        },
        _ => sequence(&node.content),
    }
}

fn list(node: &PmNode) -> Size {
    let start = node.attrs.get("start").and_then(Value::as_i64).unwrap_or(1);
    let mut total = Size::default();
    for (index, item) in (0_i64..).zip(&node.content) {
        let (marker, indent) = match node.kind.as_str() {
            "orderedList" => {
                let marker = start.saturating_add(index).to_string().len() + 2;
                (marker, marker)
            }
            "taskList" => (6, 2),
            _ => (2, 2),
        };
        let body = sequence(&item.content);
        let lines = body.lines.max(1);
        let gap = if index == 0 { 0 } else { 1 };
        total.bytes += marker + body.bytes + indent * lines + 2 * gap;
        total.lines += lines + gap;
    }
    total
}

/// A cell is written on one line, whatever it holds.
fn cell_bytes(node: &PmNode) -> usize {
    match node.kind.as_str() {
        "paragraph" | "heading" => node.content.iter().map(inline_bytes).sum(),
        "codeBlock" => escaped(&joined_text(node)),
        "text" | "mention" | "hardBreak" | "image" => inline_bytes(node),
        _ => node.content.iter().map(|child| cell_bytes(child) + 1).sum(),
    }
}

/// Every row is written as wide as the widest one, so short rows are padded.
fn table(node: &PmNode) -> Size {
    let max_cols = schema().map_or(50, |schema| schema.limits.max_table_cols);
    let (mut spans, mut cells) = (0_usize, 0_usize);
    for cell in node.content.iter().flat_map(|row| &row.content) {
        let span = cell.attrs.get("colspan").and_then(Value::as_u64);
        spans += span
            .and_then(|span| usize::try_from(span).ok())
            .unwrap_or(1);
        cells += cell_bytes(cell);
    }
    let width = spans.min(max_cols);
    // The rows, a header of empty cells when there is none, and the delimiter row.
    let lines = node.content.len() + 2;
    Size {
        bytes: cells + lines * (3 * width + 2) + 5 * width,
        lines,
    }
}
