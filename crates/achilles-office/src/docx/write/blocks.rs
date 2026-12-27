//! Blocks to paragraphs: what a block inherits from around it, and the lists.

use achilles_doc_codec::PmNode;
use serde_json::Value;

use crate::docx::write::numbering::{LEVEL_INDENT, Marker};
use crate::docx::write::{State, attr_int, attr_str, val};
use crate::error::OfficeError;
use crate::ooxml::xml_out::XmlWriter;

/// The schema allows 32 levels; a document that never passed it must not overflow the stack.
const MAX_NESTING: usize = 64;

/// What a block inherits from the blocks around it, up to the next table cell.
#[derive(Clone, Copy, Default)]
pub(super) struct Context {
    /// Left indent in twentieths of a point.
    pub indent: u32,
    pub in_quote: bool,
    /// Lists around the block.
    pub list_level: usize,
    pub align: Option<&'static str>,
    pub in_header_cell: bool,
    pub nesting: usize,
}

impl Context {
    pub fn text_style(self) -> Option<&'static str> {
        if self.in_quote {
            Some("Quote")
        } else if self.in_header_cell {
            Some("TableHeading")
        } else {
            None
        }
    }
}

/// How the body or a cell ends so far. Word joins two tables that touch, and a reader joins
/// two code blocks or two quotes, so a separator goes between them.
#[derive(Clone, Copy, Default)]
pub(super) struct Tail {
    pub written: bool,
    pub table: bool,
    pub code: bool,
    pub quote: bool,
}

/// The properties of a paragraph, written in the order `CT_PPr` wants them.
#[derive(Clone, Copy, Default)]
pub(super) struct Props {
    pub style: Option<&'static str>,
    /// Level and `w:numId`.
    pub list: Option<(usize, u32)>,
    pub rule: bool,
    pub indent: u32,
    pub align: Option<&'static str>,
}

impl Props {
    pub fn styled(style: Option<&'static str>, context: Context) -> Self {
        Self {
            style,
            indent: context.indent,
            align: context.align,
            ..Self::default()
        }
    }

    fn write(self, w: &mut XmlWriter) {
        // A list paragraph already has the indent of its level; say it only when it differs.
        let indent = match self.list {
            Some((level, _)) => (self.indent != level_indent(level)).then_some(self.indent),
            None => (self.indent > 0).then_some(self.indent),
        };
        if self.style.is_none()
            && self.list.is_none()
            && !self.rule
            && indent.is_none()
            && self.align.is_none()
        {
            return;
        }
        w.element("w:pPr", &[], |w| {
            if let Some(style) = self.style {
                val(w, "w:pStyle", style);
            }
            if let Some((level, num)) = self.list {
                w.element("w:numPr", &[], |w| {
                    val(w, "w:ilvl", &level.to_string());
                    val(w, "w:numId", &num.to_string());
                });
            }
            if self.rule {
                w.element("w:pBdr", &[], |w| {
                    w.empty(
                        "w:bottom",
                        &[
                            ("w:val", "single"),
                            ("w:sz", "6"),
                            ("w:space", "1"),
                            ("w:color", "auto"),
                        ],
                    );
                });
            }
            if let Some(indent) = indent {
                let left = indent.to_string();
                let mut attributes = vec![("w:left", left.as_str())];
                if self.list.is_some() {
                    attributes.push(("w:hanging", "360"));
                }
                w.empty("w:ind", &attributes);
            }
            if let Some(align) = self.align {
                val(w, "w:jc", align);
            }
        });
    }
}

fn level_indent(level: usize) -> u32 {
    let steps = u32::try_from(level).unwrap_or(u32::MAX).saturating_add(1);
    LEVEL_INDENT.saturating_mul(steps)
}

pub(super) fn paragraph<R>(
    w: &mut XmlWriter,
    props: Props,
    tail: &mut Tail,
    content: impl FnOnce(&mut XmlWriter) -> R,
) -> R {
    *tail = Tail {
        written: true,
        ..Tail::default()
    };
    w.element("w:p", &[], |w| {
        props.write(w);
        content(w)
    })
}

pub(super) fn separator(w: &mut XmlWriter, tail: &mut Tail) {
    let props = Props {
        style: Some("BlockSeparator"),
        ..Props::default()
    };
    paragraph(w, props, tail, |_| {});
}

impl State {
    pub(super) fn blocks(
        &mut self,
        w: &mut XmlWriter,
        nodes: &[PmNode],
        context: Context,
        tail: &mut Tail,
    ) -> Result<(), OfficeError> {
        if context.nesting > MAX_NESTING {
            return Err(OfficeError::Internal("document nested too deep".to_owned()));
        }
        for node in nodes {
            self.block(w, node, context, tail)?;
        }
        Ok(())
    }

    fn block(
        &mut self,
        w: &mut XmlWriter,
        node: &PmNode,
        context: Context,
        tail: &mut Tail,
    ) -> Result<(), OfficeError> {
        let deeper = Context {
            nesting: context.nesting + 1,
            ..context
        };
        match node.kind.as_str() {
            "paragraph" => {
                let props = Props::styled(context.text_style(), context);
                paragraph(w, props, tail, |w| self.inline(w, &node.content))?;
            }
            "heading" => {
                let props = Props::styled(Some(heading_style(node)), context);
                paragraph(w, props, tail, |w| self.inline(w, &node.content))?;
            }
            "horizontalRule" => {
                let mut props = Props::styled(context.text_style(), context);
                props.rule = true;
                paragraph(w, props, tail, |_| {});
            }
            "codeBlock" => code_block(w, node, context, tail),
            "blockquote" => {
                if tail.quote {
                    separator(w, tail);
                }
                let quoted = Context {
                    indent: context.indent.saturating_add(LEVEL_INDENT),
                    in_quote: true,
                    ..deeper
                };
                self.blocks(w, &node.content, quoted, tail)?;
                tail.quote = true;
            }
            "bulletList" | "orderedList" | "taskList" => self.list(w, node, deeper, tail)?,
            "table" => self.table(w, node, deeper, tail)?,
            "image" => self.image(w, node, context, tail)?,
            // Inline content with no textblock around it is not a valid document.
            "text" | "hardBreak" | "mention" => {}
            _ => self.blocks(w, &node.content, deeper, tail)?,
        }
        Ok(())
    }

    /// Each list gets its own `w:num`, so neighbouring lists stay apart. A task list needs one
    /// per marker it uses.
    fn list(
        &mut self,
        w: &mut XmlWriter,
        node: &PmNode,
        context: Context,
        tail: &mut Tail,
    ) -> Result<(), OfficeError> {
        let level = context.list_level.min(8);
        let inside = Context {
            indent: context.indent.saturating_add(LEVEL_INDENT),
            list_level: context.list_level + 1,
            nesting: context.nesting + 1,
            ..context
        };
        let (mut plain, mut ticked) = (None, None);
        for item in &node.content {
            let checked = item.attrs.get("checked").and_then(Value::as_bool) == Some(true);
            let marker = match node.kind.as_str() {
                "orderedList" => Marker::ordered(attr_str(node, "type")),
                "taskList" if checked => Marker::Checked,
                "taskList" => Marker::Unchecked,
                _ => Marker::Bullet,
            };
            let slot = if marker == Marker::Checked {
                &mut ticked
            } else {
                &mut plain
            };
            let num = *slot.get_or_insert_with(|| {
                let start = marker.is_ordered().then(|| {
                    let start = attr_int(node, "start").unwrap_or(1).clamp(0, 1_000_000);
                    (level, u32::try_from(start).unwrap_or(1))
                });
                self.numbering.add(marker, start)
            });
            let (first, rest) = match item.content.split_first() {
                Some((first, rest)) if first.kind == "paragraph" => (Some(first), rest),
                _ => (None, item.content.as_slice()),
            };
            let mut props = Props::styled(context.text_style(), context);
            props.list = Some((level, num));
            props.indent = inside.indent;
            paragraph(w, props, tail, |w| match first {
                Some(first) => self.inline(w, &first.content),
                None => Ok(()),
            })?;
            self.blocks(w, rest, inside, tail)?;
        }
        Ok(())
    }
}

fn heading_style(node: &PmNode) -> &'static str {
    match attr_int(node, "level").unwrap_or(1) {
        ..=1 => "Heading1",
        2 => "Heading2",
        3 => "Heading3",
        4 => "Heading4",
        5 => "Heading5",
        _ => "Heading6",
    }
}

fn code_block(w: &mut XmlWriter, node: &PmNode, context: Context, tail: &mut Tail) {
    if tail.code {
        separator(w, tail);
    }
    let text: String = node
        .content
        .iter()
        .filter_map(|child| child.text.as_deref())
        .collect();
    paragraph(w, Props::styled(Some("Code"), context), tail, |w| {
        if !text.is_empty() {
            w.element("w:r", &[], |w| super::inline::run_text(w, &text));
        }
    });
    tail.code = true;
}
