//! The notes of a slide: the text of the body placeholder of its notes page.

use std::collections::BTreeSet;

use achilles_office::OfficeError;
use achilles_office::ooxml::part_name::PartName;

use super::deck::Body;
use super::dropped::{NOTES, OTHER};
use super::package::{Rels, part_xml};
use super::text as body_text;
use super::xml::Xml;
use super::{Part, Reader};

/// The notes of a slide, one empty paragraph without any. `taken` holds the notes pages that a
/// slide has: a page belongs to one, so one that many name is read once.
pub(crate) fn read(
    reader: &mut Reader<'_>,
    slide: &Part<'_>,
    taken: &mut BTreeSet<PartName>,
) -> Result<Body, OfficeError> {
    let Some(name) = slide.rels.first("notesSlide") else {
        return body_text::body(reader, slide, None);
    };
    if !taken.insert(name.clone()) {
        reader.dropped.add(NOTES);
        return body_text::body(reader, slide, None);
    }
    let xml = part_xml(reader.package, &name)?;
    if &*xml.name != "notes" {
        return body_text::body(reader, slide, None);
    }
    let part = Part {
        rels: Rels::of(reader.package, &name)?,
        theme: slide.theme,
        lost: Vec::new(),
    };
    let tree = xml.path(&["cSld", "spTree"]).into_iter();
    let mut body = None;
    let mut beside = 0;
    for node in tree.flat_map(|tree| &tree.kids) {
        let holder = node.path(&["nvSpPr", "nvPr", "ph"]);
        match (&*node.name, holder.and_then(|ph| ph.attr("type"))) {
            ("sp", Some("body")) if body.is_none() => body = node.child("txBody"),
            // The picture of the slide, and what the notes master fills in by itself.
            ("sp", Some("sldImg" | "sldNum" | "dt" | "hdr" | "ftr")) => {}
            ("sp", _) => beside += u64::from(shows(node)),
            ("pic" | "graphicFrame" | "grpSp" | "cxnSp", _) => beside += 1,
            _ => {}
        }
    }
    reader.dropped.add_all(OTHER, beside);
    body_text::lose_list_styles(reader, body);
    body_text::body(reader, &part, body)
}

/// Whether a shape holds words or a picture, which would be missed.
fn shows(shape: &Xml) -> bool {
    let pictured = shape.path(&["spPr", "blipFill"]).is_some();
    pictured || body_text::worded(shape.child("txBody"))
}
