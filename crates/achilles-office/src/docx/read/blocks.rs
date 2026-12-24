//! The blocks of the body: what each paragraph is, and where it stands.

use achilles_doc_codec::PmNode;
use serde_json::Value;

use crate::docx::read::Reader;
use crate::docx::read::lists::{Assembler, Block, Placed};
use crate::docx::read::numbering::{Item, LEVELS, Marker};
use crate::docx::read::runs::{Content, Segment};
use crate::docx::read::styles::{ParagraphLook, Role, Style, heading_of_outline};
use crate::docx::read::xml::{Space, Xml};
use crate::error::OfficeError;

/// The `w:numId` of the list that checkboxes without a number make.
const CHECKBOXES: i64 = -1;

impl Reader {
    /// Reads the block content of the body or of a cell into `into`.
    pub(super) fn blocks(&mut self, parent: &Xml, into: &mut Assembler) -> Result<(), OfficeError> {
        for element in &parent.kids {
            if element.space != Space::Word {
                continue;
            }
            match &*element.name {
                "p" => self.paragraph(element, into)?,
                "sdtPr" | "sdtEndPr" | "tblPr" | "tblGrid" | "trPr" | "tcPr" | "tblPrEx" => {}
                "sdt" if is_contents(element) => self.dropped.add("tableOfContents"),
                "tr" | "tc" if is_deleted(element) => self.dropped.add("trackedChanges"),
                "del" | "moveFrom" => self.dropped.add("trackedChanges"),
                "ins" | "moveTo" => {
                    self.dropped.add("trackedChanges");
                    self.blocks(element, into)?;
                }
                "sectPr" => self.columns(element),
                "altChunk" => self.dropped.add("embeddedObjects"),
                "tbl" => {
                    self.dropped.add("tables");
                    self.blocks(element, into)?;
                }
                // Any other element of Word only wraps what it holds.
                _ => self.blocks(element, into)?,
            }
        }
        Ok(())
    }

    fn columns(&mut self, section: &Xml) {
        let columns = section.child("cols").and_then(|cols| cols.int("num"));
        if columns.is_some_and(|columns| columns > 1) {
            self.dropped.add("pageLayout");
        }
    }

    fn paragraph(&mut self, paragraph: &Xml, into: &mut Assembler) -> Result<(), OfficeError> {
        let properties = paragraph.child("pPr");
        let id = properties.and_then(|properties| properties.val("pStyle"));
        let style = self.styles.paragraph_style(id);
        let direct = ParagraphLook::of(properties);
        let look = direct
            .over(style.paragraph)
            .over(self.styles.paragraph_default);
        let mut role = style.role;
        if role == Role::Text
            && let Some(level @ 0..=8) = look.outline
        {
            role = Role::Heading(heading_of_outline(level));
        }
        let mut list = self.list_item(&look, id);
        if list.is_some() {
            match role {
                Role::Heading(_) => {
                    // A heading has no number here.
                    self.dropped.add("numbering");
                    list = None;
                }
                Role::Code | Role::Quote => role = Role::Text,
                _ => {}
            }
        }

        let mut content = Content::new(&Style { role, ..*style });
        self.carry_into(&mut content);
        let contents = self.fields.contents();
        self.inline(&mut content, paragraph, None)?;
        content.cut();
        // A paragraph that only a table of contents was in goes with it.
        if content.segments.is_empty() && (contents || self.fields.contents()) {
            return Ok(());
        }
        if let Some(properties) = properties {
            if self.merges_down(properties, &mut content) {
                return Ok(());
            }
            self.paragraph_layout(properties);
        }

        let mut indent = direct.indent.or(style.paragraph.indent);
        if let Some(ticked) = content.task {
            trim_first(&mut content);
            let mut item = list.unwrap_or(Item {
                instance: CHECKBOXES,
                level: 0,
                marker: Marker::Task(ticked),
                number: 1,
                indent: indent.unwrap_or(720),
                unkept: false,
            });
            item.marker = Marker::Task(ticked);
            list = Some(item);
        }
        if let Some(item) = list {
            if item.unkept && self.unkept_lists.insert(item.instance) {
                self.dropped.add("numbering");
            }
            indent = Some(indent.unwrap_or(item.indent));
        }
        let indent = indent.unwrap_or(0);
        let rule = content.segments.is_empty() && list.is_none() && has_rule(properties);
        if content.segments.is_empty() {
            let block = match role {
                Role::Separator => Block::Separator,
                Role::Text | Role::Quote if rule => Block::Alone(self.node("horizontalRule")?),
                Role::Code => Block::Code(String::new()),
                _ => self.text_block(role, Vec::new())?,
            };
            return self.place(into, block, indent, list);
        }
        for segment in std::mem::take(&mut content.segments) {
            let block = match segment {
                Segment::Text(nodes) if role == Role::Code => {
                    // The lines of a code block become one text node.
                    self.nodes.release(nodes.len());
                    Block::Code(
                        nodes
                            .iter()
                            .filter_map(|node| node.text.as_deref())
                            .collect(),
                    )
                }
                Segment::Text(nodes) => self.text_block(role, nodes)?,
            };
            // Only the first block of a paragraph has its number; the rest join the item.
            self.place(into, block, indent, list.take())?;
        }
        Ok(())
    }

    fn place(
        &mut self,
        into: &mut Assembler,
        block: Block,
        indent: i64,
        list: Option<Item>,
    ) -> Result<(), OfficeError> {
        let placed = Placed {
            block,
            indent,
            list,
        };
        into.push(placed, &mut self.nodes)
    }

    fn text_block(&mut self, role: Role, content: Vec<PmNode>) -> Result<Block, OfficeError> {
        let mut node = match role {
            Role::Heading(level) => {
                let mut heading = self.node("heading")?;
                heading.attrs.insert("level".to_owned(), Value::from(level));
                heading
            }
            _ => self.node("paragraph")?,
        };
        node.content = content;
        Ok(match role {
            Role::Quote => Block::Quote(node),
            _ => Block::Text(node),
        })
    }

    /// The number of a paragraph that is in a list.
    fn list_item(&mut self, look: &ParagraphLook, style: Option<&str>) -> Option<Item> {
        let num = look.num_id.filter(|num| *num != 0)?;
        let level = match look.level {
            Some(level) => usize::try_from(level).unwrap_or(0),
            None => style
                .and_then(|style| self.numbering.level_of_style(num, style))
                .unwrap_or(0),
        };
        if level >= LEVELS {
            self.dropped.add("listLevels");
        }
        self.numbering.next(num, level)
    }

    /// The text a paragraph whose mark was deleted left for this one.
    fn carry_into(&mut self, content: &mut Content) {
        let carried = std::mem::take(&mut self.carried);
        content.carry(carried);
    }

    /// A deleted paragraph mark joins the paragraph to the next one. True when it did.
    fn merges_down(&mut self, properties: &Xml, content: &mut Content) -> bool {
        let deleted = properties
            .child("rPr")
            .is_some_and(|mark| mark.child("del").is_some() || mark.child("moveFrom").is_some());
        if deleted {
            self.dropped.add("trackedChanges");
            self.carried = content.take_text();
        }
        deleted
    }

    fn paragraph_layout(&mut self, properties: &Xml) {
        if properties.child("sectPr").is_some() || properties.flag("pageBreakBefore") == Some(true)
        {
            self.dropped.add("pageLayout");
        }
        if let Some(section) = properties.child("sectPr") {
            self.columns(section);
        }
        if matches!(
            properties.val("jc"),
            Some("center" | "right" | "end" | "both" | "distribute")
        ) {
            self.dropped.add("alignment");
        }
    }

    /// The text still waiting for a next paragraph, when there is none.
    pub(super) fn flush_carried(&mut self, into: &mut Assembler) -> Result<(), OfficeError> {
        if self.carried.is_empty() {
            return Ok(());
        }
        let carried = std::mem::take(&mut self.carried);
        let block = self.text_block(Role::Text, carried)?;
        self.place(into, block, 0, None)
    }
}

fn trim_first(content: &mut Content) {
    let first = content
        .segments
        .first_mut()
        .and_then(|segment| match segment {
            Segment::Text(nodes) => nodes.first_mut(),
        });
    if let Some(text) = first.and_then(|node| node.text.as_mut())
        && text.len() > 1
        && text.starts_with(' ')
    {
        text.remove(0);
    }
}

/// An empty paragraph with a line above or below it.
fn has_rule(properties: Option<&Xml>) -> bool {
    let border = properties.and_then(|properties| properties.child("pBdr"));
    border.is_some_and(|border| {
        ["top", "bottom"].iter().any(|side| {
            border
                .child(side)
                .is_some_and(|line| !matches!(line.attr("val"), Some("none" | "nil")))
        })
    })
}

/// A table row or cell that a tracked change took out.
fn is_deleted(element: &Xml) -> bool {
    let has = |properties: &str, mark: &str| {
        let properties = element.child(properties);
        properties.is_some_and(|properties| properties.child(mark).is_some())
    };
    has("trPr", "del") || has("tcPr", "cellDel")
}

/// A content control that Word puts around a table of contents.
fn is_contents(control: &Xml) -> bool {
    control
        .child("sdtPr")
        .and_then(|properties| properties.find("docPartGallery"))
        .and_then(|gallery| gallery.attr("val"))
        .is_some_and(|gallery| gallery.starts_with("Table of Contents"))
}
