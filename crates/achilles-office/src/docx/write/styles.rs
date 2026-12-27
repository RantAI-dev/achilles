//! `word/styles.xml`. A reader tells headings, quotes and code apart by these style ids.

use crate::docx::write::val;
use crate::error::OfficeError;
use crate::ooxml::xml_in::namespace;
use crate::ooxml::xml_out::{XmlWriter, document};

const CODE_FONT: [(&str, &str); 2] = [("w:ascii", "Consolas"), ("w:hAnsi", "Consolas")];
const CODE_SHADING: [(&str, &str); 3] = [
    ("w:val", "clear"),
    ("w:color", "auto"),
    ("w:fill", "F2F2F2"),
];

/// Name suffix, size in half points and whether it is italic, for `Heading1` to `Heading6`.
const HEADINGS: [(&str, &str, &str, &str, bool); 6] = [
    ("Heading1", "heading 1", "0", "32", false),
    ("Heading2", "heading 2", "1", "28", false),
    ("Heading3", "heading 3", "2", "26", false),
    ("Heading4", "heading 4", "3", "24", false),
    ("Heading5", "heading 5", "4", "22", false),
    ("Heading6", "heading 6", "5", "22", true),
];

pub(super) fn part() -> Result<Vec<u8>, OfficeError> {
    let root = [("xmlns:w", namespace::WORDPROCESSING)];
    document("w:styles", &root, |w| {
        defaults(w);
        w.element(
            "w:style",
            &[
                ("w:type", "paragraph"),
                ("w:styleId", "Normal"),
                ("w:default", "1"),
            ],
            |w| {
                val(w, "w:name", "Normal");
                w.empty("w:qFormat", &[]);
            },
        );
        for (id, name, outline, size, italic) in HEADINGS {
            paragraph_style(w, id, name, |w| {
                val(w, "w:next", "Normal");
                w.empty("w:qFormat", &[]);
                w.element("w:pPr", &[], |w| val(w, "w:outlineLvl", outline));
                w.element("w:rPr", &[], |w| {
                    w.empty("w:b", &[]);
                    if italic {
                        w.empty("w:i", &[]);
                    }
                    val(w, "w:sz", size);
                    val(w, "w:szCs", size);
                });
            });
        }
        paragraph_style(w, "Quote", "Quote", |w| {
            w.empty("w:qFormat", &[]);
            w.element("w:pPr", &[], |w| w.empty("w:ind", &[("w:left", "720")]));
            w.element("w:rPr", &[], |w| w.empty("w:i", &[]));
        });
        paragraph_style(w, "Code", "Code", |w| {
            w.empty("w:qFormat", &[]);
            w.element("w:pPr", &[], |w| w.empty("w:shd", &CODE_SHADING));
            w.element("w:rPr", &[], |w| {
                w.empty("w:rFonts", &CODE_FONT);
                val(w, "w:sz", "20");
                val(w, "w:szCs", "20");
            });
        });
        paragraph_style(w, "TableHeading", "Table Heading", |w| {
            w.element("w:rPr", &[], |w| w.empty("w:b", &[]));
        });
        paragraph_style(w, "BlockSeparator", "Block Separator", |w| {
            w.element("w:pPr", &[], |w| {
                w.empty("w:spacing", &[("w:after", "0")]);
            });
            w.element("w:rPr", &[], |w| {
                val(w, "w:sz", "8");
                val(w, "w:szCs", "8");
            });
        });
        character_style(w, "InlineCode", "Inline Code", |w| {
            w.empty("w:rFonts", &CODE_FONT);
            w.empty("w:shd", &CODE_SHADING);
        });
        character_style(w, "Hyperlink", "Hyperlink", |w| {
            val(w, "w:color", "0563C1");
            val(w, "w:u", "single");
        });
        Ok(())
    })
}

fn defaults(w: &mut XmlWriter) {
    w.element("w:docDefaults", &[], |w| {
        w.element("w:rPrDefault", &[], |w| {
            w.element("w:rPr", &[], |w| {
                w.empty(
                    "w:rFonts",
                    &[("w:ascii", "Calibri"), ("w:hAnsi", "Calibri")],
                );
                val(w, "w:sz", "22");
            });
        });
        w.element("w:pPrDefault", &[], |w| {
            w.element("w:pPr", &[], |w| {
                w.empty(
                    "w:spacing",
                    &[
                        ("w:after", "120"),
                        ("w:line", "276"),
                        ("w:lineRule", "auto"),
                    ],
                );
            });
        });
    });
}

/// A paragraph style based on `Normal`; `rest` writes what follows `w:basedOn`.
fn paragraph_style(w: &mut XmlWriter, id: &str, name: &str, rest: impl FnOnce(&mut XmlWriter)) {
    let attributes = [("w:type", "paragraph"), ("w:styleId", id)];
    w.element("w:style", &attributes, |w| {
        val(w, "w:name", name);
        val(w, "w:basedOn", "Normal");
        rest(w);
    });
}

fn character_style(w: &mut XmlWriter, id: &str, name: &str, look: impl FnOnce(&mut XmlWriter)) {
    let attributes = [("w:type", "character"), ("w:styleId", id)];
    w.element("w:style", &attributes, |w| {
        val(w, "w:name", name);
        w.element("w:rPr", &[], look);
    });
}
