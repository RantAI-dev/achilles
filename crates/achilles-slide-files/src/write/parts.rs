//! The parts that show no page: the presentation, its properties and the themes.

use achilles_office::OfficeError;
use achilles_office::ooxml::xml_in::namespace;
use achilles_office::ooxml::xml_out::{XmlWriter, document};
use achilles_slide_codec::color::Fonts;
use achilles_slide_codec::text::TextProps;

use super::text::level_styles;
use super::xml::{Attributes, part};

/// The colours and fonts of the seed, for a master without usable ones.
const SEED_COLORS: [&str; 12] = [
    "#000000", "#FFFFFF", "#1F2937", "#F3F4F6", "#2563EB", "#C2410C", "#15803D", "#7E22CE",
    "#0E7490", "#BE185D", "#1D4ED8", "#6D28D9",
];
const SEED_FONT: &str = "Arial";

/// The elements of a colour scheme, in the order of the codec's `SCHEME`.
const SCHEME_TAGS: [&str; 12] = [
    "a:dk1",
    "a:lt1",
    "a:dk2",
    "a:lt2",
    "a:accent1",
    "a:accent2",
    "a:accent3",
    "a:accent4",
    "a:accent5",
    "a:accent6",
    "a:hlink",
    "a:folHlink",
];

/// The relationships the presentation part names in its lists.
pub(super) struct Listed {
    pub masters: Vec<(u64, String)>,
    pub slides: Vec<String>,
    pub notes_master: Option<String>,
}

pub(super) fn presentation(
    listed: &Listed,
    size: [u32; 2],
    text: &[TextProps],
) -> Result<Vec<u8>, OfficeError> {
    part("p:presentation", Attributes::new(), |writer| {
        writer.element("p:sldMasterIdLst", &[], |writer| {
            for (id, relationship) in &listed.masters {
                let attributes = Attributes::new().with("id", id);
                let attributes = attributes.with("r:id", relationship);
                attributes.empty(writer, "p:sldMasterId");
            }
        });
        if let Some(relationship) = &listed.notes_master {
            writer.element("p:notesMasterIdLst", &[], |writer| {
                writer.empty("p:notesMasterId", &[("r:id", relationship)]);
            });
        }
        if !listed.slides.is_empty() {
            writer.element("p:sldIdLst", &[], |writer| {
                for (id, relationship) in (256_u32..).zip(&listed.slides) {
                    let attributes = Attributes::new().with("id", id);
                    let attributes = attributes.with("r:id", relationship);
                    attributes.empty(writer, "p:sldId");
                }
            });
        }
        let [width, height] = size;
        let slide = Attributes::new().with("cx", width).with("cy", height);
        slide.empty(writer, "p:sldSz");
        writer.empty("p:notesSz", &[("cx", "6858000"), ("cy", "9144000")]);
        if !text.is_empty() {
            writer.element("p:defaultTextStyle", &[], |writer| {
                level_styles(writer, text);
            });
        }
        Ok(())
    })
}

/// `presProps.xml` and `viewProps.xml`, which say nothing.
pub(super) fn empty_part(root: &'static str) -> Result<Vec<u8>, OfficeError> {
    part(root, Attributes::new(), |_| Ok(()))
}

pub(super) fn table_styles() -> Result<Vec<u8>, OfficeError> {
    let root = [
        ("xmlns:a", namespace::DRAWING),
        ("def", "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"),
    ];
    document("a:tblStyleLst", &root, |_| Ok(()))
}

/// The title and nothing else: no name of a person, no time.
pub(super) fn core_properties(title: &str) -> Result<Vec<u8>, OfficeError> {
    let core = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties";
    let root = [
        ("xmlns:cp", core),
        ("xmlns:dc", "http://purl.org/dc/elements/1.1/"),
    ];
    document("cp:coreProperties", &root, |writer| {
        writer.text_element("dc:title", &[], title);
        Ok(())
    })
}

pub(super) fn app_properties() -> Result<Vec<u8>, OfficeError> {
    let extended = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties";
    document("Properties", &[("xmlns", extended)], |writer| {
        writer.text_element("Application", &[], "Achilles");
        Ok(())
    })
}

pub(super) fn theme(
    colors: Option<&[String; 12]>,
    fonts: Option<&Fonts>,
) -> Result<Vec<u8>, OfficeError> {
    let root = [("xmlns:a", namespace::DRAWING), ("name", "Theme")];
    document("a:theme", &root, |writer| {
        writer.element("a:themeElements", &[], |writer| {
            writer.element("a:clrScheme", &[("name", "Colors")], |writer| {
                for (at, tag) in SCHEME_TAGS.into_iter().enumerate() {
                    let value = colors.and_then(|colors| colors.get(at));
                    let value = value.map(String::as_str);
                    let value = value.or_else(|| SEED_COLORS.get(at).copied());
                    let value = value.unwrap_or_default().trim_start_matches('#');
                    writer.element(tag, &[], |writer| {
                        writer.empty("a:srgbClr", &[("val", value)]);
                    });
                }
            });
            writer.element("a:fontScheme", &[("name", "Fonts")], |writer| {
                let major = fonts.map_or(SEED_FONT, |fonts| &fonts.major);
                let minor = fonts.map_or(SEED_FONT, |fonts| &fonts.minor);
                for (tag, face) in [("a:majorFont", major), ("a:minorFont", minor)] {
                    writer.element(tag, &[], |writer| {
                        writer.empty("a:latin", &[("typeface", face)]);
                        writer.empty("a:ea", &[("typeface", "")]);
                        writer.empty("a:cs", &[("typeface", "")]);
                    });
                }
            });
            formats(writer);
        });
        Ok(())
    })
}

/// The three fills, lines and effects a theme must have. Nothing of a deck refers to them.
fn formats(writer: &mut XmlWriter) {
    let placeholder = |writer: &mut XmlWriter| {
        writer.element("a:solidFill", &[], |writer| {
            writer.empty("a:schemeClr", &[("val", "phClr")]);
        });
    };
    writer.element("a:fmtScheme", &[("name", "Formats")], |writer| {
        writer.element("a:fillStyleLst", &[], |writer| {
            (0..3).for_each(|_| placeholder(writer));
        });
        writer.element("a:lnStyleLst", &[], |writer| {
            for width in ["6350", "12700", "19050"] {
                writer.element("a:ln", &[("w", width)], placeholder);
            }
        });
        writer.element("a:effectStyleLst", &[], |writer| {
            for _ in 0..3 {
                writer.element("a:effectStyle", &[], |writer| {
                    writer.empty("a:effectLst", &[]);
                });
            }
        });
        writer.element("a:bgFillStyleLst", &[], |writer| {
            (0..3).for_each(|_| placeholder(writer));
        });
    });
}
