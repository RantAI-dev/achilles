//! Slides, layouts, masters and notes as parts.

use achilles_office::OfficeError;
use achilles_office::ooxml::xml_out::XmlWriter;
use achilles_slide_codec::color::{COLOR_MAP_KEYS, Color, ColorBase};
use achilles_slide_codec::deck::{Layout, Master, Page, Paragraph, Slide, Source, Transition};
use achilles_slide_codec::paint::Fill;
use achilles_slide_codec::text::TextProps;
use achilles_slide_codec::theme::ColorMap;

use super::object::objects;
use super::paint::{solid, transform};
use super::refs::PageRefs;
use super::text::{level_styles, paragraphs};
use super::xml::{Attributes, part};

const COMPATIBILITY: &str = achilles_office::ooxml::xml_in::namespace::MARKUP_COMPATIBILITY;
const P14: &str = "http://schemas.microsoft.com/office/powerpoint/2010/main";

/// The twelve names of a colour map, each from the nearest of `maps` that has it (R6).
fn color_map(maps: &[&ColorMap]) -> Attributes {
    COLOR_MAP_KEYS
        .into_iter()
        .fold(Attributes::new(), |attributes, key| {
            let found = maps.iter().find_map(|map| {
                let entry = map.iter().find(|(name, _)| *name == key);
                entry.map(|(_, to)| *to)
            });
            let standard = match key {
                "bg1" => "lt1",
                "tx1" => "dk1",
                "bg2" => "lt2",
                "tx2" => "dk2",
                other => other,
            };
            attributes.with(key, found.unwrap_or(standard))
        })
}

/// `p:clrMapOvr`. The last of `maps` is the master's: an entry in any before it is an override,
/// since a slide without a map of its own still has the one of its layout.
fn map_override(writer: &mut XmlWriter, maps: &[&ColorMap]) {
    writer.element("p:clrMapOvr", &[], |writer| {
        let below_master = maps.split_last().map_or(&[][..], |(_, below)| below);
        if below_master.iter().any(|map| !map.is_empty()) {
            color_map(maps).empty(writer, "a:overrideClrMapping");
        } else {
            writer.empty("a:masterClrMapping", &[]);
        }
    });
}

/// The standard background, for a master that names none.
fn background_reference(writer: &mut XmlWriter) {
    writer.element("p:bg", &[], |writer| {
        writer.element("p:bgRef", &[("idx", "1001")], |writer| {
            writer.empty("a:schemeClr", &[("val", "bg1")]);
        });
    });
}

/// `p:spTree` with its root group and whatever `body` writes.
fn tree(
    writer: &mut XmlWriter,
    body: impl FnOnce(&mut XmlWriter) -> Result<(), OfficeError>,
) -> Result<(), OfficeError> {
    writer.element("p:spTree", &[], |writer| {
        writer.element("p:nvGrpSpPr", &[], |writer| {
            writer.empty("p:cNvPr", &[("id", "1"), ("name", "")]);
            writer.empty("p:cNvGrpSpPr", &[]);
            writer.empty("p:nvPr", &[]);
        });
        writer.empty("p:grpSpPr", &[]);
        body(writer)
    })
}

impl PageRefs<'_, '_> {
    /// `p:cSld`: the background the page set itself, and its objects.
    fn content(
        &mut self,
        writer: &mut XmlWriter,
        page: &Page,
        master: bool,
    ) -> Result<(), OfficeError> {
        let name = Attributes::new().maybe("name", page.name.as_ref());
        name.element(writer, "p:cSld", |writer| {
            let own = page.bg.from == Source::Own;
            let unfiled = matches!(&page.bg.value, Fill::Image { image, .. }
                if !self.shared.has_picture(image));
            // `fill` is not asked for a background without a file, so it is counted here.
            self.shared.missing += u64::from(own && unfiled);
            if own && !unfiled {
                let size = self.shared.deck.size.map(i64::from);
                writer.element("p:bg", &[], |writer| {
                    writer.element("p:bgPr", &[], |writer| {
                        self.fill(writer, &page.bg.value, size)?;
                        writer.empty("a:effectLst", &[]);
                        Ok::<_, OfficeError>(())
                    })
                })?;
            } else if master {
                background_reference(writer);
            }
            tree(writer, |writer| objects(self, writer, &page.elements))
        })
    }

    pub(super) fn slide(
        &mut self,
        slide: &Slide,
        layout: Option<&Layout>,
        master: &Master,
    ) -> Result<Vec<u8>, OfficeError> {
        let attributes = Attributes::new()
            .maybe("show", slide.hidden.then_some(0))
            .maybe("showMasterSp", slide.hide_parent.then_some(0));
        part("p:sld", attributes, |writer| {
            self.content(writer, &slide.page, false)?;
            let mut maps = vec![&slide.page.color_map];
            maps.extend(layout.map(|layout| &layout.page.color_map));
            maps.push(&master.page.color_map);
            map_override(writer, &maps);
            transition(writer, slide.transition);
            Ok(())
        })
    }

    /// A layout, or the empty one that a slide without a layout gets.
    pub(super) fn layout(
        &mut self,
        layout: Option<&Layout>,
        master: &Master,
    ) -> Result<Vec<u8>, OfficeError> {
        let hidden = layout.is_some_and(|layout| layout.hide_parent);
        let attributes = Attributes::new()
            .with("preserve", 1)
            .maybe("showMasterSp", hidden.then_some(0));
        part("p:sldLayout", attributes, |writer| {
            let Some(layout) = layout else {
                writer.element("p:cSld", &[("name", "Empty")], |writer| {
                    tree(writer, |_| Ok(()))
                })?;
                map_override(writer, &[]);
                return Ok(());
            };
            self.content(writer, &layout.page, false)?;
            map_override(writer, &[&layout.page.color_map, &master.page.color_map]);
            Ok(())
        })
    }

    /// A master with the ids and relationships of its layouts.
    pub(super) fn master(
        &mut self,
        master: &Master,
        layouts: &[(u64, String)],
    ) -> Result<Vec<u8>, OfficeError> {
        part("p:sldMaster", Attributes::new(), |writer| {
            self.content(writer, &master.page, true)?;
            color_map(&[&master.page.color_map]).empty(writer, "p:clrMap");
            writer.element("p:sldLayoutIdLst", &[], |writer| {
                for (id, relationship) in layouts {
                    let attributes = Attributes::new().with("id", id);
                    let attributes = attributes.with("r:id", relationship);
                    attributes.empty(writer, "p:sldLayoutId");
                }
            });
            writer.element("p:txStyles", &[], |writer| {
                let styles = [
                    ("p:titleStyle", &master.title_style),
                    ("p:bodyStyle", &master.body_style),
                    ("p:otherStyle", &master.other_style),
                ];
                for (name, levels) in styles {
                    writer.element(name, &[], |writer| level_styles(writer, levels));
                }
            });
            Ok(())
        })
    }

    /// The notes of one slide.
    pub(super) fn notes(&mut self, notes: &[Paragraph]) -> Result<Vec<u8>, OfficeError> {
        part("p:notes", Attributes::new(), |writer| {
            writer.element("p:cSld", &[], |writer| {
                tree(writer, |writer| {
                    note_shape(writer, 2, "sldImg", None, |_| Ok(()))?;
                    note_shape(writer, 3, "body", Some(1), |writer| {
                        writer.element("p:txBody", &[], |writer| {
                            writer.empty("a:bodyPr", &[]);
                            writer.empty("a:lstStyle", &[]);
                            paragraphs(self, writer, &[], notes)
                        })
                    })
                })
            })?;
            map_override(writer, &[]);
            Ok(())
        })
    }
}

/// A placeholder of a notes page, which takes its box from the notes master.
fn note_shape(
    writer: &mut XmlWriter,
    id: u32,
    kind: &str,
    index: Option<u32>,
    body: impl FnOnce(&mut XmlWriter) -> Result<(), OfficeError>,
) -> Result<(), OfficeError> {
    writer.element("p:sp", &[], |writer| {
        writer.element("p:nvSpPr", &[], |writer| {
            let name = format!("Placeholder {}", id - 1);
            let attributes = Attributes::new().with("id", id).with("name", name);
            attributes.empty(writer, "p:cNvPr");
            writer.element("p:cNvSpPr", &[], |writer| {
                writer.empty("a:spLocks", &[("noGrp", "1")]);
            });
            writer.element("p:nvPr", &[], |writer| {
                let attributes = Attributes::new().with("type", kind);
                attributes.maybe("idx", index).empty(writer, "p:ph");
            });
        });
        writer.empty("p:spPr", &[]);
        body(writer)
    })
}

/// The notes page is 6,858,000 by 9,144,000 EMU: the slide above, its notes below.
pub(super) fn notes_master(size: [u32; 2]) -> Result<Vec<u8>, OfficeError> {
    const WIDTH: i64 = 5_486_400;
    let [width, height] = size.map(i64::from);
    let image = [685_800, 685_800, WIDTH, WIDTH * height / width.max(1)];
    let image = [image[0], image[1], image[2], image[3].min(3_600_000)];
    let text = [685_800, 4_400_550, WIDTH, 3_600_450];
    let level = TextProps {
        size: Some(1_200),
        font: Some("+minor".to_owned()),
        color: Some(Color {
            base: ColorBase::Theme("tx1"),
            tint: None,
            shade: None,
            alpha: None,
            lum_mod: None,
            lum_off: None,
        }),
        ..TextProps::default()
    };
    part("p:notesMaster", Attributes::new(), |writer| {
        writer.element("p:cSld", &[], |writer| {
            background_reference(writer);
            tree(writer, |writer| {
                let shapes = [(2, "sldImg", 2, image), (3, "body", 3, text)];
                for (id, kind, index, frame) in shapes {
                    master_note_shape(writer, id, kind, index, frame);
                }
                Ok(())
            })
        })?;
        color_map(&[]).empty(writer, "p:clrMap");
        writer.element("p:notesStyle", &[], |writer| {
            level_styles(writer, std::slice::from_ref(&level));
        });
        Ok(())
    })
}

fn master_note_shape(writer: &mut XmlWriter, id: u32, kind: &str, index: u32, frame: [i64; 4]) {
    writer.element("p:sp", &[], |writer| {
        writer.element("p:nvSpPr", &[], |writer| {
            let name = format!("Placeholder {}", id - 1);
            let attributes = Attributes::new().with("id", id).with("name", name);
            attributes.empty(writer, "p:cNvPr");
            writer.empty("p:cNvSpPr", &[]);
            writer.element("p:nvPr", &[], |writer| {
                let attributes = Attributes::new().with("type", kind).with("idx", index);
                attributes.empty(writer, "p:ph");
            });
        });
        writer.element("p:spPr", &[], |writer| {
            transform(writer, "a:xfrm", frame, 0, None);
            writer.element("a:prstGeom", &[("prst", "rect")], |writer| {
                writer.empty("a:avLst", &[]);
            });
            if kind == "sldImg" {
                writer.element("a:ln", &[("w", "12700")], |writer| {
                    let grey = Color {
                        base: ColorBase::Theme("tx1"),
                        tint: Some(50_000),
                        shade: None,
                        alpha: None,
                        lum_mod: None,
                        lum_off: None,
                    };
                    solid(writer, &grey);
                });
            }
        });
    });
}

/// How a slide comes in: its length for the readers that know it, a speed for the older ones.
fn transition(writer: &mut XmlWriter, transition: Transition) {
    let effect = match transition.kind {
        "fade" => "p:fade",
        "push" => "p:push",
        "wipe" => "p:wipe",
        _ => return,
    };
    let speed = match transition.ms {
        0..=625 => "fast",
        626..=875 => "med",
        _ => "slow",
    };
    let written = |writer: &mut XmlWriter, length: Option<u32>| {
        let attributes = Attributes::new().with("spd", speed);
        attributes
            .maybe("p14:dur", length)
            .element(writer, "p:transition", |writer| writer.empty(effect, &[]));
    };
    let compatibility = [("xmlns:mc", COMPATIBILITY)];
    writer.element("mc:AlternateContent", &compatibility, |writer| {
        let choice = [("xmlns:p14", P14), ("Requires", "p14")];
        writer.element("mc:Choice", &choice, |writer| {
            written(writer, Some(transition.ms));
        });
        writer.element("mc:Fallback", &[], |writer| written(writer, None));
    });
}
