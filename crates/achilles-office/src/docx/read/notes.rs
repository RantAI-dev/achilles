//! Footnotes and endnotes, kept as a numbered list at the end, and what headers and footers hold.

use std::collections::HashMap;

use crate::docx::read::lists::{Assembler, Block, Placed};
use crate::docx::read::xml::{Budget, Space, Xml};
use crate::docx::read::{Reader, Rels};
use crate::error::OfficeError;
use crate::ooxml::part_name::PartName;

/// The two kinds of note, as the element and the relationship are called.
const KINDS: [(&str, &str); 2] = [("footnote", "footnotes"), ("endnote", "endnotes")];

/// The notes of one kind.
struct Part {
    root: Xml,
    rels: Rels,
}

#[derive(Default)]
pub(super) struct Notes {
    parts: [Option<Part>; 2],
    /// The kind and `w:id` of each note referred to, in the order of its number.
    used: Vec<(usize, String)>,
    numbers: HashMap<(usize, String), usize>,
}

/// Whether a header or footer shows anything.
fn shows(element: &Xml) -> bool {
    let here = match (element.space, &*element.name) {
        (Space::Word, "t") => !element.text.trim().is_empty(),
        (Space::Word, "drawing" | "pict" | "object") => true,
        _ => false,
    };
    here || element.kids.iter().any(shows)
}

impl Reader<'_> {
    /// Reads the note parts the document links to, and counts the headers and footers that hold
    /// text or a picture.
    pub(super) fn surroundings(
        &mut self,
        budget: &mut Budget,
        main: &PartName,
    ) -> Result<(), OfficeError> {
        let package = self.package;
        for (at, (_, relationship)) in KINDS.iter().enumerate() {
            let Some(name) = self.rels.of_kind(package, relationship) else {
                continue;
            };
            let root = budget.parse(package.part(&name)?)?;
            let rels = Rels::of(package, &name)?;
            if let Some(part) = self.notes.parts.get_mut(at) {
                *part = Some(Part { root, rels });
            }
        }
        let mut around: Vec<PartName> = package
            .relationships(Some(main))?
            .iter()
            .filter(|of| of.is_kind("header") || of.is_kind("footer"))
            .filter_map(|of| self.rels.part(package, of.id()))
            .collect();
        around.sort_unstable();
        around.dedup();
        for name in around {
            if shows(&budget.parse(package.part(&name)?)?) {
                self.dropped.add("headersFooters");
            }
        }
        Ok(())
    }

    /// The `[n]` that stands for a note where it is referred to.
    pub(super) fn note_number(&mut self, kind: &str, element: &Xml) -> Option<String> {
        let at = KINDS.iter().position(|(name, _)| kind.starts_with(name))?;
        let id = element.attr("id")?.to_owned();
        self.dropped.add("footnotes");
        let next = self.notes.used.len() + 1;
        let number = *self.notes.numbers.entry((at, id.clone())).or_insert(next);
        if number == next {
            self.notes.used.push((at, id));
        }
        Some(format!("[{number}]"))
    }

    /// Adds a line and the numbered list of the notes to the end of the body.
    pub(super) fn append_notes(&mut self, top: &mut Assembler) -> Result<(), OfficeError> {
        let parts = std::mem::take(&mut self.notes.parts);
        // Each note of a part by its id; separators are not notes.
        let written: Vec<HashMap<&str, &Xml>> = KINDS
            .iter()
            .zip(&parts)
            .map(|((element, _), part)| {
                let notes = part.iter().flat_map(|part| part.root.all(element));
                notes
                    .filter(|note| matches!(note.attr("type"), None | Some("normal")))
                    .filter_map(|note| Some((note.attr("id")?, note)))
                    .collect()
            })
            .collect();
        let mut items = Vec::new();
        // A note may refer to another note, which then joins the end of the list.
        let mut at = 0;
        while let Some((kind, id)) = self.notes.used.get(at).cloned() {
            at += 1;
            let mut into =
                Assembler::new(3, self.limits.max_depth, self.limits.max_textblock_bytes);
            if let Some(note) = written.get(kind).and_then(|notes| notes.get(id.as_str()))
                && let Some(Some(part)) = parts.get(kind)
            {
                let outer = std::mem::replace(&mut self.rels, part.rels.clone());
                self.blocks(note, &mut into)?;
                self.flush_carried(&mut into)?;
                self.rels = outer;
            }
            let (mut blocks, flattened) = into.finish(&mut self.nodes)?;
            self.dropped.add_all("listLevels", flattened);
            if blocks.first().is_none_or(|block| block.kind != "paragraph") {
                blocks.insert(0, self.node("paragraph")?);
            }
            let mut item = self.node("listItem")?;
            item.content = blocks;
            items.push(item);
        }
        if items.is_empty() {
            return Ok(());
        }
        let mut list = self.node("orderedList")?;
        list.content = items;
        for block in [self.node("horizontalRule")?, list] {
            let placed = Placed {
                block: Block::Alone(block),
                indent: 0,
                list: None,
            };
            top.push(placed, &mut self.nodes)?;
        }
        Ok(())
    }
}
