//! Markdown (CommonMark + GFM) to ProseMirror import with eager limit
//! aborts so adversarial nesting never overflows the stack or allocates
//! unbounded trees.

use std::collections::BTreeMap;

use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd};

use super::import_blocks::{
    MAX_ATTR_BYTES, alignment_name, build_list_blocks, finalize_paragraph_node, heading_level,
    marks_to_pm, promotion_image_node, resolve_inline, strip_link_dest_controls, text_pnode,
    truncate_utf8,
};
use serde_json::Value;

use crate::sanitize::empty_paragraph;
use crate::url::{is_language_tag, parse_blob_ref, validate_url};
use crate::validate::{normalize_doc, validate_doc};
use crate::{CodecError, MAX_IMPORT_BYTES, PmNode, Violation, ViolationKind, Violations};

#[derive(Debug, Clone)]
pub(crate) enum ActiveMark {
    Simple(String),
    Link { href: String, title: Option<String> },
}

impl ActiveMark {
    pub(crate) fn kind(&self) -> &str {
        match self {
            ActiveMark::Simple(kind) => kind,
            ActiveMark::Link { .. } => "link",
        }
    }
}

#[derive(Debug)]
pub(crate) enum InlineItem {
    Node(PmNode),
    Img {
        src: String,
        alt: String,
        title: Option<String>,
        marks: Vec<ActiveMark>,
    },
}

struct ImgCapture {
    dest: String,
    title: Option<String>,
    alt: String,
    marks: Vec<ActiveMark>,
}

#[derive(Debug)]
enum Frame {
    Doc {
        children: Vec<PmNode>,
    },
    BlockQuote {
        children: Vec<PmNode>,
    },
    List {
        entries: Vec<ListEntry>,
        start: Option<u64>,
        ordered: bool,
    },
    Item {
        task: Option<bool>,
        children: Vec<PmNode>,
    },
    Paragraph {
        explicit: bool,
        inline: Vec<InlineItem>,
        marks: Vec<ActiveMark>,
        bytes: usize,
    },
    Heading {
        level: u32,
        inline: Vec<InlineItem>,
        marks: Vec<ActiveMark>,
        bytes: usize,
    },
    CodeBlock {
        language: Option<String>,
        buf: String,
    },
    Table {
        alignments: Vec<Option<String>>,
        rows: Vec<PmNode>,
        cur_row: Option<(bool, Vec<PmNode>)>,
    },
    TableCell {
        header: bool,
        align: Option<String>,
        inline: Vec<InlineItem>,
        marks: Vec<ActiveMark>,
        bytes: usize,
    },
}

#[derive(Debug)]
pub(crate) struct ListEntry {
    pub(crate) task: Option<bool>,
    pub(crate) node: PmNode,
}

struct Builder {
    frames: Vec<Frame>,
    depths: Vec<usize>,
    images: Vec<ImgCapture>,
    nodes: usize,
    top_blocks: usize,
    max_depth: usize,
    max_nodes: usize,
    max_top: usize,
    max_textblock: usize,
}

fn schema_err(kind: ViolationKind) -> CodecError {
    CodecError::Schema(Violations(vec![Violation {
        path: Vec::new(),
        kind,
    }]))
}

impl Builder {
    fn bump_node(&mut self) -> Result<(), CodecError> {
        self.nodes += 1;
        if self.nodes > self.max_nodes {
            return Err(schema_err(ViolationKind::TooManyNodes));
        }
        Ok(())
    }

    fn push_frame(&mut self, frame: Frame) -> Result<(), CodecError> {
        let depth = self.depths.last().copied().unwrap_or(0) + 1;
        if depth > self.max_depth {
            return Err(schema_err(ViolationKind::TooDeep));
        }
        self.bump_node()?;
        self.depths.push(depth);
        self.frames.push(frame);
        Ok(())
    }

    fn pop_frame(&mut self) -> Option<Frame> {
        self.depths.pop();
        self.frames.pop()
    }

    fn append_block(&mut self, node: PmNode) -> Result<(), CodecError> {
        match self.frames.last_mut() {
            Some(Frame::Doc { children }) => {
                self.top_blocks += 1;
                if self.top_blocks > self.max_top {
                    return Err(schema_err(ViolationKind::TooManyNodes));
                }
                children.push(node);
                Ok(())
            }
            Some(Frame::BlockQuote { children }) | Some(Frame::Item { children, .. }) => {
                children.push(node);
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn top_is_inline(&self) -> bool {
        matches!(
            self.frames.last(),
            Some(Frame::Paragraph { .. } | Frame::Heading { .. } | Frame::TableCell { .. })
        )
    }

    fn top_is_synthetic_paragraph(&self) -> bool {
        matches!(
            self.frames.last(),
            Some(Frame::Paragraph {
                explicit: false,
                ..
            })
        )
    }

    fn ensure_inline(&mut self) -> Result<(), CodecError> {
        if self.top_is_inline() {
            return Ok(());
        }
        self.push_frame(Frame::Paragraph {
            explicit: false,
            inline: Vec::new(),
            marks: Vec::new(),
            bytes: 0,
        })
    }

    fn current_marks(&self) -> Vec<ActiveMark> {
        match self.frames.last() {
            Some(Frame::Paragraph { marks, .. })
            | Some(Frame::Heading { marks, .. })
            | Some(Frame::TableCell { marks, .. }) => marks.clone(),
            _ => Vec::new(),
        }
    }

    fn push_mark(&mut self, mark: ActiveMark) -> Result<(), CodecError> {
        if !self.images.is_empty() {
            return Ok(());
        }
        self.ensure_inline()?;
        match self.frames.last_mut() {
            Some(Frame::Paragraph { marks, .. })
            | Some(Frame::Heading { marks, .. })
            | Some(Frame::TableCell { marks, .. }) => marks.push(mark),
            _ => {}
        }
        Ok(())
    }

    fn pop_mark(&mut self, kind: &str) {
        if !self.images.is_empty() {
            return;
        }
        if let Some(Frame::Paragraph { marks, .. })
        | Some(Frame::Heading { marks, .. })
        | Some(Frame::TableCell { marks, .. }) = self.frames.last_mut()
            && let Some(pos) = marks.iter().rposition(|m| m.kind() == kind)
        {
            marks.truncate(pos);
        }
    }

    fn inline_bytes_add(&mut self, n: usize) -> Result<(), CodecError> {
        let exceeded = match self.frames.last_mut() {
            Some(Frame::Paragraph { bytes, .. })
            | Some(Frame::Heading { bytes, .. })
            | Some(Frame::TableCell { bytes, .. }) => {
                *bytes += n;
                *bytes > self.max_textblock
            }
            _ => false,
        };
        if exceeded {
            return Err(schema_err(ViolationKind::TextTooLong));
        }
        Ok(())
    }

    fn inline_push(&mut self, item: InlineItem) {
        match self.frames.last_mut() {
            Some(Frame::Paragraph { inline, .. })
            | Some(Frame::Heading { inline, .. })
            | Some(Frame::TableCell { inline, .. }) => inline.push(item),
            _ => {}
        }
    }

    fn add_text(&mut self, text: &str, code: bool) -> Result<(), CodecError> {
        if let Some(img) = self.images.last_mut() {
            img.alt.push_str(text);
            return Ok(());
        }
        self.ensure_inline()?;
        self.inline_bytes_add(text.len())?;
        let marks = marks_to_pm(&self.current_marks(), code);
        self.bump_node()?;
        self.inline_push(InlineItem::Node(text_pnode(text, marks)));
        Ok(())
    }

    fn add_hard_break(&mut self) -> Result<(), CodecError> {
        if let Some(img) = self.images.last_mut() {
            img.alt.push(' ');
            return Ok(());
        }
        self.ensure_inline()?;
        self.bump_node()?;
        self.inline_push(InlineItem::Node(PmNode {
            kind: "hardBreak".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: None,
            marks: Vec::new(),
        }));
        Ok(())
    }
}

impl Builder {
    fn finalize_paragraph_top(&mut self) -> Result<(), CodecError> {
        match self.pop_frame() {
            Some(Frame::Paragraph { inline, .. }) => {
                let node = finalize_paragraph_node(inline);
                self.append_block(node)
            }
            Some(other) => {
                // Defensive: restore and continue (should not happen).
                self.depths.push(0);
                self.frames.push(other);
                Ok(())
            }
            None => Ok(()),
        }
    }

    fn close_implicit_paragraph(&mut self) -> Result<(), CodecError> {
        if self.top_is_synthetic_paragraph() {
            self.finalize_paragraph_top()?;
        }
        Ok(())
    }

    fn resolve_image_capture(&mut self) -> Result<(), CodecError> {
        let Some(capture) = self.images.pop() else {
            return Ok(());
        };
        self.bump_node()?;
        self.inline_push(InlineItem::Img {
            src: capture.dest,
            alt: truncate_utf8(&capture.alt, MAX_ATTR_BYTES),
            title: capture.title,
            marks: capture.marks,
        });
        Ok(())
    }
}

impl Builder {
    fn handle(&mut self, event: Event<'_>) -> Result<(), CodecError> {
        match event {
            Event::Start(tag) => self.handle_start(tag),
            Event::End(tag_end) => self.handle_end(tag_end),
            Event::Text(text) => {
                if let Some(Frame::CodeBlock { buf, .. }) = self.frames.last_mut() {
                    if buf.len() + text.len() > self.max_textblock {
                        return Err(schema_err(ViolationKind::TextTooLong));
                    }
                    buf.push_str(&text);
                    return Ok(());
                }
                self.add_text(&text, false)
            }
            Event::Code(code) => self.add_text(&code, true),
            Event::Html(html) => {
                if self.top_is_synthetic_paragraph() && self.images.is_empty() {
                    let trimmed = html
                        .strip_suffix("\r\n")
                        .or_else(|| html.strip_suffix('\n'))
                        .unwrap_or(&html);
                    if trimmed.is_empty() {
                        return Ok(());
                    }
                    return self.add_text(trimmed, false);
                }
                self.add_text(&html, false)
            }
            Event::InlineHtml(html) => self.add_text(&html, false),
            Event::SoftBreak => self.add_text(" ", false),
            Event::HardBreak => self.add_hard_break(),
            Event::Rule => {
                self.close_implicit_paragraph()?;
                self.bump_node()?;
                self.append_block(PmNode {
                    kind: "horizontalRule".to_string(),
                    attrs: BTreeMap::new(),
                    content: Vec::new(),
                    text: None,
                    marks: Vec::new(),
                })
            }
            Event::TaskListMarker(checked) => {
                for frame in self.frames.iter_mut().rev() {
                    if let Frame::Item { task, .. } = frame {
                        *task = Some(checked);
                        break;
                    }
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn handle_start(&mut self, tag: Tag<'_>) -> Result<(), CodecError> {
        match tag {
            Tag::Paragraph => {
                self.close_implicit_paragraph()?;
                self.push_frame(Frame::Paragraph {
                    explicit: true,
                    inline: Vec::new(),
                    marks: Vec::new(),
                    bytes: 0,
                })
            }
            Tag::Heading { level, .. } => {
                self.close_implicit_paragraph()?;
                self.push_frame(Frame::Heading {
                    level: heading_level(level),
                    inline: Vec::new(),
                    marks: Vec::new(),
                    bytes: 0,
                })
            }
            Tag::BlockQuote(_) => {
                self.close_implicit_paragraph()?;
                self.push_frame(Frame::BlockQuote {
                    children: Vec::new(),
                })
            }
            Tag::CodeBlock(kind) => {
                self.close_implicit_paragraph()?;
                let language = match kind {
                    CodeBlockKind::Fenced(info) => info
                        .split_whitespace()
                        .next()
                        .filter(|token| is_language_tag(token))
                        .map(ToString::to_string),
                    CodeBlockKind::Indented => None,
                };
                self.push_frame(Frame::CodeBlock {
                    language,
                    buf: String::new(),
                })
            }
            Tag::HtmlBlock => {
                self.close_implicit_paragraph()?;
                self.push_frame(Frame::Paragraph {
                    explicit: false,
                    inline: Vec::new(),
                    marks: Vec::new(),
                    bytes: 0,
                })
            }
            Tag::List(start) => {
                self.close_implicit_paragraph()?;
                let ordered = start.is_some();
                self.push_frame(Frame::List {
                    entries: Vec::new(),
                    start,
                    ordered,
                })
            }
            Tag::Item => self.push_frame(Frame::Item {
                task: None,
                children: Vec::new(),
            }),
            Tag::Table(alignments) => {
                self.close_implicit_paragraph()?;
                if alignments.len() > 50 {
                    return Err(schema_err(ViolationKind::TableTooLarge));
                }
                let alignments = alignments.iter().map(alignment_name).collect();
                self.push_frame(Frame::Table {
                    alignments,
                    rows: Vec::new(),
                    cur_row: None,
                })
            }
            Tag::TableHead => {
                if let Some(Frame::Table { cur_row, .. }) = self.frames.last_mut() {
                    *cur_row = Some((true, Vec::new()));
                }
                Ok(())
            }
            Tag::TableRow => {
                if let Some(Frame::Table { cur_row, .. }) = self.frames.last_mut() {
                    *cur_row = Some((false, Vec::new()));
                }
                Ok(())
            }
            Tag::TableCell => {
                let cell_info = match self.frames.last() {
                    Some(Frame::Table {
                        alignments,
                        cur_row,
                        ..
                    }) => match cur_row {
                        Some((header, cells)) => Some((
                            *header,
                            alignments.get(cells.len()).cloned().unwrap_or(None),
                        )),
                        None => Some((false, alignments.first().cloned().unwrap_or(None))),
                    },
                    _ => None,
                };
                match cell_info {
                    Some((header, align)) => self.push_frame(Frame::TableCell {
                        header,
                        align,
                        inline: Vec::new(),
                        marks: Vec::new(),
                        bytes: 0,
                    }),
                    None => Ok(()),
                }
            }
            Tag::Emphasis => self.push_mark(ActiveMark::Simple("italic".to_string())),
            Tag::Strong => self.push_mark(ActiveMark::Simple("bold".to_string())),
            Tag::Strikethrough => self.push_mark(ActiveMark::Simple("strike".to_string())),
            Tag::Link {
                dest_url, title, ..
            } => {
                if self.images.is_empty() && validate_url(&dest_url).is_ok() {
                    let title = if title.is_empty() {
                        None
                    } else {
                        Some(truncate_utf8(&title, MAX_ATTR_BYTES))
                    };
                    self.push_mark(ActiveMark::Link {
                        href: dest_url.to_string(),
                        title,
                    })
                } else {
                    Ok(())
                }
            }
            Tag::Image {
                dest_url, title, ..
            } => {
                self.ensure_inline()?;
                let marks = self.current_marks();
                self.images.push(ImgCapture {
                    dest: dest_url.to_string(),
                    title: if title.is_empty() {
                        None
                    } else {
                        Some(truncate_utf8(&title, MAX_ATTR_BYTES))
                    },
                    alt: String::new(),
                    marks,
                });
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

impl Builder {
    fn finish_table_row(&mut self) -> Result<(), CodecError> {
        if let Some(Frame::Table { rows, cur_row, .. }) = self.frames.last_mut()
            && let Some((_, cells)) = cur_row.take()
        {
            rows.push(PmNode {
                kind: "tableRow".to_string(),
                attrs: BTreeMap::new(),
                content: cells,
                text: None,
                marks: Vec::new(),
            });
        }
        self.bump_node()
    }

    fn handle_end(&mut self, tag_end: TagEnd) -> Result<(), CodecError> {
        match tag_end {
            TagEnd::Paragraph => {
                if matches!(self.frames.last(), Some(Frame::Paragraph { .. })) {
                    self.finalize_paragraph_top()
                } else {
                    Ok(())
                }
            }
            TagEnd::HtmlBlock => {
                if self.top_is_synthetic_paragraph() {
                    self.finalize_paragraph_top()
                } else {
                    Ok(())
                }
            }
            TagEnd::Heading(_) => match self.pop_frame() {
                Some(Frame::Heading { level, inline, .. }) => {
                    let node = PmNode {
                        kind: "heading".to_string(),
                        attrs: BTreeMap::from([("level".to_string(), Value::from(level))]),
                        content: resolve_inline(inline),
                        text: None,
                        marks: Vec::new(),
                    };
                    self.append_block(node)
                }
                _ => Ok(()),
            },
            TagEnd::BlockQuote(_) => {
                self.close_implicit_paragraph()?;
                match self.pop_frame() {
                    Some(Frame::BlockQuote { mut children }) => {
                        if children.is_empty() {
                            children.push(empty_paragraph());
                        }
                        self.append_block(PmNode {
                            kind: "blockquote".to_string(),
                            attrs: BTreeMap::new(),
                            content: children,
                            text: None,
                            marks: Vec::new(),
                        })
                    }
                    _ => Ok(()),
                }
            }
            TagEnd::CodeBlock => match self.pop_frame() {
                Some(Frame::CodeBlock { language, buf }) => {
                    let trimmed = buf
                        .strip_suffix("\r\n")
                        .or_else(|| buf.strip_suffix('\n'))
                        .unwrap_or(&buf)
                        .to_string();
                    let content = if trimmed.is_empty() {
                        Vec::new()
                    } else {
                        vec![text_pnode(&trimmed, Vec::new())]
                    };
                    let mut attrs = BTreeMap::new();
                    attrs.insert(
                        "language".to_string(),
                        match language {
                            Some(language) => Value::String(language),
                            None => Value::Null,
                        },
                    );
                    self.append_block(PmNode {
                        kind: "codeBlock".to_string(),
                        attrs,
                        content,
                        text: None,
                        marks: Vec::new(),
                    })
                }
                _ => Ok(()),
            },
            TagEnd::Item => {
                self.close_implicit_paragraph()?;
                match self.pop_frame() {
                    Some(Frame::Item { task, mut children }) => {
                        if children.is_empty() {
                            children.push(empty_paragraph());
                        } else if let Some(first) = children.first()
                            && first.kind != "paragraph"
                        {
                            children.insert(0, empty_paragraph());
                        }
                        let node = match task {
                            Some(checked) => PmNode {
                                kind: "taskItem".to_string(),
                                attrs: BTreeMap::from([
                                    ("checked".to_string(), Value::Bool(checked)),
                                    ("id".to_string(), Value::Null),
                                ]),
                                content: children,
                                text: None,
                                marks: Vec::new(),
                            },
                            None => PmNode {
                                kind: "listItem".to_string(),
                                attrs: BTreeMap::new(),
                                content: children,
                                text: None,
                                marks: Vec::new(),
                            },
                        };
                        match self.frames.last_mut() {
                            Some(Frame::List { entries, .. }) => {
                                entries.push(ListEntry { task, node });
                                Ok(())
                            }
                            _ => Ok(()),
                        }
                    }
                    _ => Ok(()),
                }
            }
            TagEnd::List(_) => {
                self.close_implicit_paragraph()?;
                match self.pop_frame() {
                    Some(Frame::List {
                        entries,
                        start,
                        ordered,
                    }) => {
                        for block in build_list_blocks(entries, start, ordered) {
                            self.append_block(block)?;
                        }
                        Ok(())
                    }
                    _ => Ok(()),
                }
            }
            TagEnd::TableCell => match self.pop_frame() {
                Some(Frame::TableCell {
                    header,
                    align,
                    inline,
                    ..
                }) => {
                    let content = finalize_cell_content(inline, self)?;
                    let mut attrs = BTreeMap::new();
                    attrs.insert("colspan".to_string(), Value::from(1));
                    attrs.insert("rowspan".to_string(), Value::from(1));
                    attrs.insert("colwidth".to_string(), Value::Null);
                    attrs.insert(
                        "align".to_string(),
                        match align {
                            Some(align) => Value::String(align),
                            None => Value::Null,
                        },
                    );
                    let cell = PmNode {
                        kind: if header { "tableHeader" } else { "tableCell" }.to_string(),
                        attrs,
                        content,
                        text: None,
                        marks: Vec::new(),
                    };
                    if let Some(Frame::Table {
                        cur_row: Some((_, cells)),
                        ..
                    }) = self.frames.last_mut()
                    {
                        cells.push(cell);
                    }
                    Ok(())
                }
                _ => Ok(()),
            },
            TagEnd::TableHead | TagEnd::TableRow => self.finish_table_row(),
            TagEnd::Table => match self.pop_frame() {
                Some(Frame::Table { rows, .. }) => self.append_block(PmNode {
                    kind: "table".to_string(),
                    attrs: BTreeMap::new(),
                    content: rows,
                    text: None,
                    marks: Vec::new(),
                }),
                _ => Ok(()),
            },
            TagEnd::Emphasis => {
                self.pop_mark("italic");
                Ok(())
            }
            TagEnd::Strong => {
                self.pop_mark("bold");
                Ok(())
            }
            TagEnd::Strikethrough => {
                self.pop_mark("strike");
                Ok(())
            }
            TagEnd::Link => {
                self.pop_mark("link");
                Ok(())
            }
            TagEnd::Image => self.resolve_image_capture(),
            _ => Ok(()),
        }
    }
}

fn finalize_cell_content(
    inline: Vec<InlineItem>,
    builder: &mut Builder,
) -> Result<Vec<PmNode>, CodecError> {
    if inline.len() == 1
        && let Some(InlineItem::Img {
            src, alt, title, ..
        }) = inline.first()
        && parse_blob_ref(src).is_some()
    {
        return Ok(vec![promotion_image_node(src, alt, title.as_deref())]);
    }
    builder.bump_node()?;
    Ok(vec![PmNode {
        kind: "paragraph".to_string(),
        attrs: BTreeMap::new(),
        content: resolve_inline(inline),
        text: None,
        marks: Vec::new(),
    }])
}

/// Parses Markdown (up to 512 KiB) into a validated, normalized document.
pub fn markdown_to_pm(md: &str) -> Result<PmNode, CodecError> {
    use crate::schema as load_schema;
    if md.len() > MAX_IMPORT_BYTES {
        return Err(CodecError::TooLarge {
            limit: MAX_IMPORT_BYTES,
            actual: md.len(),
        });
    }
    let schema = load_schema()?;
    let limits = &schema.limits;
    // Pathological space-separated marker lines (`- - - ...`) are
    // adversarial nesting to the parser, so abort past 128 markers
    // before parsing. Shorter runs are thematic breaks or lists the
    // block stack bounds; fenced and indented code are exempt.
    let mut fence: Option<(char, usize)> = None;
    for line in md.lines() {
        if let Some((fence_char, fence_len)) = fence {
            let trimmed = line.trim_start();
            let run = trimmed.chars().take_while(|c| *c == fence_char).count();
            if run >= fence_len
                && trimmed
                    .get(run..)
                    .is_some_and(|rest| rest.trim().is_empty())
            {
                fence = None;
            }
            continue;
        }
        if line.starts_with("    ") || line.starts_with('\t') {
            continue;
        }
        let trimmed_start = line.trim_start();
        let fence_run = trimmed_start
            .chars()
            .next()
            .filter(|c| matches!(c, '`' | '~'))
            .map(|c| (c, trimmed_start.chars().take_while(|x| *x == c).count()))
            .filter(|(_, n)| *n >= 3);
        if let Some(run) = fence_run {
            fence = Some(run);
            continue;
        }
        let trimmed = line.trim();
        for marker in ['-', '*'] {
            let count = trimmed.matches(marker).count();
            let only_markers =
                trimmed.contains(' ') && trimmed.chars().all(|c| c == marker || c == ' ');
            if only_markers && count > 128 {
                return Err(schema_err(ViolationKind::TooDeep));
            }
        }
    }
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let cleaned = strip_link_dest_controls(md);
    let parser = Parser::new_ext(&cleaned, options);
    let mut builder = Builder {
        frames: vec![Frame::Doc {
            children: Vec::new(),
        }],
        depths: vec![0],
        images: Vec::new(),
        nodes: 0,
        top_blocks: 0,
        max_depth: limits.max_depth,
        max_nodes: limits.max_nodes,
        max_top: limits.max_top_level_block_nodes,
        max_textblock: limits.max_textblock_bytes,
    };
    for event in parser {
        builder.handle(event)?;
    }
    if builder.frames.len() != 1 {
        return Err(schema_err(ViolationKind::ContentMismatch {
            parent: "doc".to_string(),
        }));
    }
    let mut children = match builder.pop_frame() {
        Some(Frame::Doc { children }) => children,
        _ => Vec::new(),
    };
    if children.is_empty() {
        children.push(empty_paragraph());
    }
    let mut doc = PmNode {
        kind: "doc".to_string(),
        attrs: BTreeMap::new(),
        content: children,
        text: None,
        marks: Vec::new(),
    };
    normalize_doc(&mut doc);
    validate_doc(&doc).map_err(CodecError::Schema)?;
    Ok(doc)
}

#[cfg(test)]
#[allow(
    clippy::panic,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests"
)]
mod tests {
    use crate::PmNode;
    use crate::validate::validate_doc;
    use serde_json::Value;

    fn all_nodes(node: &PmNode) -> Vec<&PmNode> {
        let mut out = vec![node];
        for child in &node.content {
            out.extend(all_nodes(child));
        }
        out
    }

    #[test]
    fn over_long_link_title_and_image_alt_title_import_truncated() {
        // "a" then 1,000 two-byte characters: 2,001 bytes, so byte 1,024 splits a character.
        let long = format!("a{}", "é".repeat(1_000));
        let blob = "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
        let md = format!(
            "[link](https://example.com \"{long}\")\n\n\
             ![{long}](https://example.com/x.png \"{long}\")\n\n\
             ![{long}]({blob} \"{long}\")"
        );
        let doc = crate::markdown_to_pm(&md)
            .expect("over-long attributes truncate instead of failing the import");
        validate_doc(&doc).expect("truncated document validates");
        let mut title_lengths: Vec<usize> = Vec::new();
        let mut image_alt_lengths: Vec<usize> = Vec::new();
        for node in all_nodes(&doc) {
            for mark in &node.marks {
                if let Some(Value::String(title)) = mark.attrs.get("title") {
                    title_lengths.push(title.len());
                }
            }
            if node.kind == "image" {
                if let Some(Value::String(alt)) = node.attrs.get("alt") {
                    image_alt_lengths.push(alt.len());
                }
                if let Some(Value::String(title)) = node.attrs.get("title") {
                    title_lengths.push(title.len());
                }
            }
        }
        assert!(
            title_lengths.iter().all(|len| *len <= 1_024),
            "{title_lengths:?}"
        );
        assert!(title_lengths.contains(&1_023), "{title_lengths:?}");
        assert_eq!(image_alt_lengths, vec![1_023]);
    }
}
