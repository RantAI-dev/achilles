//! `word/numbering.xml`: one abstract list per kind of marker, one `w:num` per list.

use std::collections::BTreeSet;

use crate::docx::write::val;
use crate::error::OfficeError;
use crate::ooxml::xml_in::namespace;
use crate::ooxml::xml_out::{XmlWriter, document};

/// The indent of one list level or one quote, in twentieths of a point.
pub(super) const LEVEL_INDENT: u32 = 720;
const LEVELS: u32 = 9;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Marker {
    Bullet,
    Unchecked,
    Checked,
    Decimal,
    LowerLetter,
    UpperLetter,
    LowerRoman,
    UpperRoman,
}

impl Marker {
    /// The marker of an `orderedList` by its `type`.
    pub fn ordered(kind: Option<&str>) -> Self {
        match kind {
            Some("a") => Self::LowerLetter,
            Some("A") => Self::UpperLetter,
            Some("i") => Self::LowerRoman,
            Some("I") => Self::UpperRoman,
            _ => Self::Decimal,
        }
    }

    pub fn is_ordered(self) -> bool {
        !matches!(self, Self::Bullet | Self::Unchecked | Self::Checked)
    }

    fn format(self) -> &'static str {
        match self {
            Self::Bullet | Self::Unchecked | Self::Checked => "bullet",
            Self::Decimal => "decimal",
            Self::LowerLetter => "lowerLetter",
            Self::UpperLetter => "upperLetter",
            Self::LowerRoman => "lowerRoman",
            Self::UpperRoman => "upperRoman",
        }
    }

    fn text(self, level: u32) -> String {
        match self {
            Self::Bullet => "\u{2022}".to_owned(),
            Self::Unchecked => "\u{2610}".to_owned(),
            Self::Checked => "\u{2612}".to_owned(),
            _ => format!("%{}.", level + 1),
        }
    }

    fn abstract_id(self) -> String {
        (self as u32).to_string()
    }
}

struct List {
    marker: Marker,
    /// The level an ordered list uses and the number it starts at.
    start: Option<(usize, u32)>,
}

/// The lists of a document, in order: the first has `w:numId` 1, as 0 means no list.
#[derive(Default)]
pub(super) struct Numbering {
    lists: Vec<List>,
}

impl Numbering {
    pub fn add(&mut self, marker: Marker, start: Option<(usize, u32)>) -> u32 {
        self.lists.push(List { marker, start });
        u32::try_from(self.lists.len()).unwrap_or(u32::MAX)
    }

    pub fn is_empty(&self) -> bool {
        self.lists.is_empty()
    }

    pub fn part(&self) -> Result<Vec<u8>, OfficeError> {
        let markers: BTreeSet<Marker> = self.lists.iter().map(|list| list.marker).collect();
        let root = [("xmlns:w", namespace::WORDPROCESSING)];
        document("w:numbering", &root, |w| {
            // The schema wants every `w:abstractNum` before the first `w:num`.
            for marker in markers {
                abstract_list(w, marker);
            }
            for (index, list) in self.lists.iter().enumerate() {
                let id = (index + 1).to_string();
                w.element("w:num", &[("w:numId", &id)], |w| {
                    val(w, "w:abstractNumId", &list.marker.abstract_id());
                    // Without it Word carries the count on from the list before.
                    if let Some((level, start)) = list.start {
                        let level = level.to_string();
                        w.element("w:lvlOverride", &[("w:ilvl", &level)], |w| {
                            val(w, "w:startOverride", &start.to_string());
                        });
                    }
                });
            }
            Ok(())
        })
    }
}

fn abstract_list(w: &mut XmlWriter, marker: Marker) {
    let id = marker.abstract_id();
    w.element("w:abstractNum", &[("w:abstractNumId", &id)], |w| {
        val(w, "w:multiLevelType", "hybridMultilevel");
        for level in 0..LEVELS {
            w.element("w:lvl", &[("w:ilvl", &level.to_string())], |w| {
                val(w, "w:start", "1");
                val(w, "w:numFmt", marker.format());
                val(w, "w:lvlText", &marker.text(level));
                val(w, "w:lvlJc", "left");
                w.element("w:pPr", &[], |w| {
                    let left = (LEVEL_INDENT * (level + 1)).to_string();
                    w.empty("w:ind", &[("w:left", &left), ("w:hanging", "360")]);
                });
                if matches!(marker, Marker::Unchecked | Marker::Checked) {
                    w.element("w:rPr", &[], |w| {
                        let font = "Segoe UI Symbol";
                        w.empty("w:rFonts", &[("w:ascii", font), ("w:hAnsi", font)]);
                    });
                }
            });
        }
    });
}
