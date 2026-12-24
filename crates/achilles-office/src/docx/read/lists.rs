//! Turns the flat run of paragraphs of a body into the nested blocks of the document: list items
//! into lists, and neighbouring quote or code paragraphs into one block.

use std::collections::BTreeMap;

use achilles_doc_codec::PmNode;
use serde_json::Value;

use crate::docx::read::Nodes;
use crate::docx::read::numbering::{Item, Marker};
use crate::error::OfficeError;

/// The indent a quote has of its own, in twentieths of a point.
const QUOTE_INDENT: i64 = 720;

/// One paragraph, or one block that stands by itself, before it has its place.
pub(super) enum Block {
    /// A paragraph or a heading.
    Text(PmNode),
    Quote(PmNode),
    Code(String),
    /// A block that nothing joins.
    Alone(PmNode),
    /// The empty paragraph that keeps two quotes or code blocks apart.
    Separator,
}

/// A block, how far it stands in, and its number when it is a list item.
pub(super) struct Placed {
    pub block: Block,
    pub indent: i64,
    pub list: Option<Item>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Tail {
    #[default]
    Other,
    Quote,
    Code,
}

/// The blocks of the body, of a cell or of one list item.
#[derive(Default)]
struct Container {
    blocks: Vec<PmNode>,
    tail: Tail,
}

struct List {
    kind: &'static str,
    attrs: BTreeMap<String, Value>,
    level: usize,
    /// Where the text of its items starts.
    indent: i64,
    /// The `w:numId` of its items, and of its ticked ones: a task list has one for each.
    instances: [Option<i64>; 2],
    items: Vec<PmNode>,
    item: Container,
    ticked: bool,
}

/// The kind of list a marker makes.
fn kind_of(marker: Marker) -> &'static str {
    match marker {
        Marker::Bullet => "bulletList",
        Marker::Task(_) => "taskList",
        Marker::Ordered(_) => "orderedList",
    }
}

pub(super) struct Assembler {
    /// How deep in the document the blocks of `root` are.
    depth: usize,
    max_depth: usize,
    max_text: usize,
    root: Container,
    lists: Vec<List>,
    /// List items that are deeper than the document can hold.
    pub flattened: u64,
}

impl Assembler {
    pub(super) fn new(depth: usize, max_depth: usize, max_text: usize) -> Self {
        Self {
            depth,
            max_depth,
            max_text,
            root: Container::default(),
            lists: Vec::new(),
            flattened: 0,
        }
    }

    /// How deep the next block would be if it joined the innermost list.
    fn inner_depth(&self) -> usize {
        self.depth + 2 * self.lists.len()
    }

    /// The depth a block at `indent` would have, for a block that has to know it can fit.
    pub(super) fn depth_at(&self, indent: i64) -> usize {
        match self.joins(indent) {
            Some(lists) => self.depth + 2 * lists,
            None => self.depth,
        }
    }

    /// How many of the open lists a block at `indent` that has no number is inside of.
    fn joins(&self, indent: i64) -> Option<usize> {
        let at = self
            .lists
            .iter()
            .rposition(|list| indent > 0 && list.indent <= indent)?;
        Some(at + 1)
    }

    pub(super) fn push(&mut self, placed: Placed, nodes: &mut Nodes) -> Result<(), OfficeError> {
        if matches!(placed.block, Block::Separator) {
            self.root.tail = Tail::Other;
            for list in &mut self.lists {
                list.item.tail = Tail::Other;
            }
            return Ok(());
        }
        if let Some(item) = placed.list {
            return self.item(item, placed.indent, placed.block, nodes);
        }
        // A quote stands in by itself; only what is beyond that puts it in a list item.
        let indent = match placed.block {
            Block::Quote(_) => placed.indent.saturating_sub(QUOTE_INDENT),
            _ => placed.indent,
        };
        let lists = self.joins(indent).unwrap_or(0);
        self.close_to(lists, nodes)?;
        let depth = self.inner_depth();
        let container = match self.lists.last_mut() {
            Some(list) => &mut list.item,
            None => &mut self.root,
        };
        match placed.block {
            Block::Text(node) | Block::Alone(node) => {
                container.blocks.push(node);
                container.tail = Tail::Other;
            }
            // A quote holds its paragraph one level further down, and a line break one more.
            Block::Quote(node) if depth + 2 > self.max_depth => {
                container.blocks.push(node);
                container.tail = Tail::Other;
            }
            Block::Quote(node) => {
                match container.blocks.last_mut() {
                    Some(quote) if container.tail == Tail::Quote => quote.content.push(node),
                    _ => {
                        let mut quote = nodes.make("blockquote")?;
                        quote.content.push(node);
                        container.blocks.push(quote);
                    }
                }
                container.tail = Tail::Quote;
            }
            Block::Code(line) => {
                let extend = container.tail == Tail::Code;
                code(&mut container.blocks, extend, line, self.max_text, nodes)?;
                container.tail = Tail::Code;
            }
            Block::Separator => {}
        }
        Ok(())
    }

    fn item(
        &mut self,
        item: Item,
        indent: i64,
        block: Block,
        nodes: &mut Nodes,
    ) -> Result<(), OfficeError> {
        let deeper = self
            .lists
            .iter()
            .take_while(|list| list.level <= item.level)
            .count();
        self.close_to(deeper, nodes)?;
        let kind = kind_of(item.marker);
        let slot = usize::from(item.marker == Marker::Task(true));
        let joins = |list: &List| {
            let same = list
                .instances
                .get(slot)
                .is_some_and(|of| of.is_none_or(|of| of == item.instance));
            list.kind == kind
                && same
                && match item.marker {
                    Marker::Ordered(kind) => list.attrs.get("type").and_then(Value::as_str) == kind,
                    _ => true,
                }
        };
        let level_open = self.lists.last().is_some_and(|l| l.level == item.level);
        // A list, its item, the paragraph and a line break in it.
        let too_deep = !level_open && self.inner_depth() + 3 > self.max_depth;
        if too_deep {
            self.flattened += 1;
        }
        let same_list = (level_open || too_deep) && self.lists.last().is_some_and(joins);
        if same_list {
            if let Some(list) = self.lists.last_mut() {
                finish_item(list, nodes)?;
            }
        } else {
            if level_open || too_deep {
                self.close_to(self.lists.len().saturating_sub(1), nodes)?;
            }
            let mut attrs = BTreeMap::new();
            if let Marker::Ordered(kind) = item.marker {
                attrs.insert(
                    "start".to_owned(),
                    Value::from(item.number.clamp(1, 1_000_000)),
                );
                attrs.insert("type".to_owned(), kind.map_or(Value::Null, Value::from));
            }
            self.lists.push(List {
                kind,
                attrs,
                level: item.level,
                indent,
                instances: [None; 2],
                items: Vec::new(),
                item: Container::default(),
                ticked: false,
            });
        }
        if let Some(list) = self.lists.last_mut() {
            if let Some(instance) = list.instances.get_mut(slot) {
                *instance = Some(item.instance);
            }
            list.indent = indent;
            list.ticked = item.marker == Marker::Task(true);
            let paragraph = match block {
                Block::Text(node) | Block::Quote(node) | Block::Alone(node) => node,
                Block::Code(_) | Block::Separator => nodes.make("paragraph")?,
            };
            // An item begins with a paragraph.
            if paragraph.kind != "paragraph" {
                list.item.blocks.push(nodes.make("paragraph")?);
            }
            list.item.blocks.push(paragraph);
        }
        Ok(())
    }

    /// Ends the innermost lists until `lists` are left.
    fn close_to(&mut self, lists: usize, nodes: &mut Nodes) -> Result<(), OfficeError> {
        while self.lists.len() > lists {
            let Some(mut list) = self.lists.pop() else {
                break;
            };
            finish_item(&mut list, nodes)?;
            let mut node = nodes.make(list.kind)?;
            node.attrs = list.attrs;
            node.content = list.items;
            let container = match self.lists.last_mut() {
                Some(outer) => &mut outer.item,
                None => &mut self.root,
            };
            container.blocks.push(node);
            container.tail = Tail::Other;
        }
        Ok(())
    }

    pub(super) fn finish(mut self, nodes: &mut Nodes) -> Result<(Vec<PmNode>, u64), OfficeError> {
        self.close_to(0, nodes)?;
        Ok((self.root.blocks, self.flattened))
    }
}

fn finish_item(list: &mut List, nodes: &mut Nodes) -> Result<(), OfficeError> {
    if list.item.blocks.is_empty() {
        return Ok(());
    }
    let task = list.kind == "taskList";
    let mut item = nodes.make(if task { "taskItem" } else { "listItem" })?;
    if task {
        item.attrs
            .insert("checked".to_owned(), Value::from(list.ticked));
    }
    item.content = std::mem::take(&mut list.item).blocks;
    list.items.push(item);
    Ok(())
}

/// Adds a line of code to the block that is open, or to a new one.
fn code(
    blocks: &mut Vec<PmNode>,
    extend: bool,
    line: String,
    max_text: usize,
    nodes: &mut Nodes,
) -> Result<(), OfficeError> {
    if let Some(block) = blocks.last_mut().filter(|_| extend) {
        match block.content.first_mut().and_then(|t| t.text.as_mut()) {
            Some(text) if text.len().saturating_add(line.len()) < max_text => {
                text.push('\n');
                text.push_str(&line);
                return Ok(());
            }
            // An empty first line has no text yet.
            None if line.len() < max_text => {
                let mut text = nodes.make("text")?;
                text.text = Some(format!("\n{line}"));
                block.content.push(text);
                return Ok(());
            }
            _ => {}
        }
    }
    let mut block = nodes.make("codeBlock")?;
    if !line.is_empty() {
        let mut text = nodes.make("text")?;
        text.text = Some(line);
        block.content.push(text);
    }
    blocks.push(block);
    Ok(())
}
