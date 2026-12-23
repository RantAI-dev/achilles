//! A read deck as the parts of a PresentationML package.

mod address;
mod object;
mod page;
mod paint;
mod parts;
mod refs;
mod table;
mod text;
mod xml;

use std::collections::BTreeMap;

use achilles_office::ooxml::relationship::kind;
use achilles_office::{Dropped, OfficeError};
use achilles_slide_codec::deck::{Deck, Layout, Master, Page, Paragraph, Source, Sourced};
use achilles_slide_codec::paint::Fill;

use self::parts::Listed;
use self::refs::{PageRefs, Shared, slide_part};
use crate::{PictureFile, PictureKind, PptxFile, dropped};

const PRESENTATION: &str = "/ppt/presentation.xml";
const NOTES_MASTER: &str = "/ppt/notesMasters/notesMaster1.xml";
const CORE_PROPERTIES: &str =
    "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties";
const THEME: &str = "application/vnd.openxmlformats-officedocument.theme+xml";

/// The content type of a PresentationML part, such as `slide`.
fn content(name: &str) -> String {
    format!("application/vnd.openxmlformats-officedocument.presentationml.{name}+xml")
}

/// The bytes of a .pptx that shows `deck`. `pictures` is keyed by the image id of `deck.images`;
/// what names an entry without a file is left out and listed in `dropped`.
///
/// # Errors
///
/// [`OfficeError::PayloadTooLarge`] past `max_bytes`.
pub fn write_pptx(
    deck: &Deck,
    title: &str,
    mut pictures: BTreeMap<String, PictureFile>,
    max_bytes: u64,
) -> Result<PptxFile, OfficeError> {
    let mut shared = Shared::new(deck, &pictures);
    pages(&mut shared)?;
    let Shared {
        mut package,
        media,
        missing,
        ungrouped,
        ..
    } = shared;
    for (image, part) in media {
        let Some(picture) = pictures.remove(&image) else {
            continue;
        };
        let content_type = match picture.kind {
            PictureKind::Png => "image/png",
            PictureKind::Jpeg => "image/jpeg",
            PictureKind::Gif => "image/gif",
        };
        package.add_part(&part, content_type, picture.bytes)?;
    }
    package.relate(None, &kind("officeDocument"), PRESENTATION)?;
    package.relate(None, CORE_PROPERTIES, "/docProps/core.xml")?;
    package.relate(None, &kind("extended-properties"), "/docProps/app.xml")?;
    let core = "application/vnd.openxmlformats-package.core-properties+xml";
    package.add_part("/docProps/core.xml", core, parts::core_properties(title)?)?;
    let app = "application/vnd.openxmlformats-officedocument.extended-properties+xml";
    package.add_part("/docProps/app.xml", app, parts::app_properties()?)?;
    let left = [(dropped::IMAGES, missing), (dropped::GROUPING, ungrouped)];
    Ok(PptxFile {
        bytes: package.write(max_bytes)?,
        dropped: left
            .into_iter()
            .filter(|(_, count)| *count > 0)
            .map(|(feature, count)| Dropped::new(feature, count))
            .collect(),
    })
}

/// The master of a deck that has none.
fn no_master() -> Master {
    Master {
        page: Page {
            id: String::new(),
            name: None,
            deleted: false,
            bg: Sourced::new(Fill::None, Source::Default),
            color_map: Vec::new(),
            elements: Vec::new(),
        },
        colors: None,
        fonts: None,
        title_style: Vec::new(),
        body_style: Vec::new(),
        other_style: Vec::new(),
    }
}

/// A layout part to write: the deck's, or an empty one.
struct Planned<'a> {
    master: usize,
    layout: Option<&'a Layout>,
    part: String,
}

/// Masters, layouts, slides and notes, then the presentation that lists them. A deleted layout or
/// master stands in a deck only where a page has no other, so it is written: the page takes its
/// boxes and styles from it.
fn pages(shared: &mut Shared<'_>) -> Result<(), OfficeError> {
    let deck: &Deck = shared.deck;
    let spare = [no_master()];
    let masters: &[Master] = if deck.masters.is_empty() {
        &spare
    } else {
        &deck.masters
    };
    let of = |master: Option<usize>| master.filter(|at| *at < masters.len()).unwrap_or(0);
    let mut layouts: Vec<Planned<'_>> = Vec::new();
    for layout in &deck.layouts {
        layouts.push(Planned {
            master: of(layout.master),
            layout: Some(layout),
            part: layout_part(layouts.len()),
        });
    }
    for master in 0..masters.len() {
        // A slide without a layout must not show the boxes of another one.
        let mut slides = deck.slides.iter();
        let bare = slides.any(|slide| slide.layout.is_none() && of(slide.master) == master);
        if bare || !layouts.iter().any(|planned| planned.master == master) {
            layouts.push(Planned {
                master,
                layout: None,
                part: layout_part(layouts.len()),
            });
        }
    }

    let mut listed = Listed {
        masters: Vec::new(),
        slides: Vec::new(),
        notes_master: None,
    };
    // Ids of masters and layouts are one series.
    let mut next_id = 2_147_483_648_u64;
    for (at, master) in masters.iter().enumerate() {
        let name = format!("/ppt/slideMasters/slideMaster{}.xml", at + 1);
        let theme = format!("/ppt/theme/theme{}.xml", at + 1);
        let relationship =
            shared
                .package
                .relate(Some(PRESENTATION), &kind("slideMaster"), &name)?;
        listed.masters.push((next_id, relationship));
        next_id += 1;
        let mut page = PageRefs::new(shared, name.clone(), "‹#›".to_owned());
        let mut ids = Vec::new();
        for planned in layouts.iter().filter(|planned| planned.master == at) {
            ids.push((next_id, page.relate("slideLayout", &planned.part)?));
            next_id += 1;
        }
        page.relate("theme", &theme)?;
        let xml = page.master(master, &ids)?;
        shared
            .package
            .add_part(&name, &content("slideMaster"), xml)?;
        let xml = parts::theme(master.colors.as_ref(), master.fonts.as_ref())?;
        shared.package.add_part(&theme, THEME, xml)?;
    }
    for planned in &layouts {
        let Some(master) = masters.get(planned.master) else {
            continue;
        };
        let name = format!("/ppt/slideMasters/slideMaster{}.xml", planned.master + 1);
        let mut page = PageRefs::new(shared, planned.part.clone(), "‹#›".to_owned());
        page.relate("slideMaster", &name)?;
        let xml = page.layout(planned.layout, master)?;
        let kind = content("slideLayout");
        shared.package.add_part(&planned.part, &kind, xml)?;
    }

    let mut noted = false;
    for (at, slide) in deck.slides.iter().enumerate() {
        let name = slide_part(at);
        let master = of(slide.master);
        let planned = match slide.layout {
            Some(layout) => layouts.get(layout),
            None => {
                let empty = |p: &&Planned<'_>| p.master == master && p.layout.is_none();
                layouts.iter().find(empty)
            }
        };
        let (Some(planned), Some(master)) = (planned, masters.get(master)) else {
            return Err(OfficeError::Internal("a slide without a parent".to_owned()));
        };
        let relationship = shared
            .package
            .relate(Some(PRESENTATION), &kind("slide"), &name)?;
        listed.slides.push(relationship);
        let number = (at + 1).to_string();
        let notes =
            has_notes(&slide.notes).then(|| format!("/ppt/notesSlides/notesSlide{number}.xml"));
        let mut page = PageRefs::new(shared, name.clone(), number.clone());
        page.relate("slideLayout", &planned.part)?;
        if let Some(notes) = &notes {
            page.relate("notesSlide", notes)?;
        }
        let xml = page.slide(slide, planned.layout, master)?;
        shared.package.add_part(&name, &content("slide"), xml)?;
        if let Some(notes) = notes {
            noted = true;
            let mut below = PageRefs::new(shared, notes.clone(), number);
            below.jumps = false;
            below.relate("notesMaster", NOTES_MASTER)?;
            below.relate("slide", &name)?;
            let xml = below.notes(&slide.notes)?;
            shared
                .package
                .add_part(&notes, &content("notesSlide"), xml)?;
        }
    }

    if noted {
        listed.notes_master = Some(shared.package.relate(
            Some(PRESENTATION),
            &kind("notesMaster"),
            NOTES_MASTER,
        )?);
        let theme = format!("/ppt/theme/theme{}.xml", masters.len() + 1);
        shared
            .package
            .relate(Some(NOTES_MASTER), &kind("theme"), &theme)?;
        let xml = page::notes_master(deck.size)?;
        shared
            .package
            .add_part(NOTES_MASTER, &content("notesMaster"), xml)?;
        let first = masters.first();
        let colors = first.and_then(|master| master.colors.as_ref());
        let fonts = first.and_then(|master| master.fonts.as_ref());
        let xml = parts::theme(colors, fonts)?;
        shared.package.add_part(&theme, THEME, xml)?;
    }
    presentation(shared, &listed, masters)
}

fn presentation(
    shared: &mut Shared<'_>,
    listed: &Listed,
    masters: &[Master],
) -> Result<(), OfficeError> {
    let package = &mut shared.package;
    let beside = [
        ("presProps", "/ppt/presProps.xml"),
        ("viewProps", "/ppt/viewProps.xml"),
        ("theme", "/ppt/theme/theme1.xml"),
        ("tableStyles", "/ppt/tableStyles.xml"),
    ];
    for (name, target) in beside {
        package.relate(Some(PRESENTATION), &kind(name), target)?;
    }
    let xml = parts::empty_part("p:presentationPr")?;
    package.add_part("/ppt/presProps.xml", &content("presProps"), xml)?;
    let xml = parts::empty_part("p:viewPr")?;
    package.add_part("/ppt/viewProps.xml", &content("viewProps"), xml)?;
    let xml = parts::table_styles()?;
    package.add_part("/ppt/tableStyles.xml", &content("tableStyles"), xml)?;
    // Text outside a placeholder takes `otherStyle`; PowerPoint reads it from here.
    let text = masters.first().map(|master| master.other_style.as_slice());
    let xml = parts::presentation(listed, shared.deck.size, text.unwrap_or_default())?;
    package.add_part(PRESENTATION, &content("presentation.main"), xml)
}

fn layout_part(at: usize) -> String {
    format!("/ppt/slideLayouts/slideLayout{}.xml", at + 1)
}

/// Whether the notes hold anything.
fn has_notes(notes: &[Paragraph]) -> bool {
    notes.len() > 1 || notes.iter().any(|paragraph| !paragraph.runs.is_empty())
}
