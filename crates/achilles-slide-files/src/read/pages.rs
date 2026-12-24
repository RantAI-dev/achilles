//! The pages of the presentation: its slide size, its masters with their layouts and themes, and
//! its slides in their order.

use std::collections::{BTreeMap, BTreeSet};

use achilles_office::OfficeError;
use achilles_office::ooxml::part_name::PartName;
use achilles_slide_codec::color::{COLOR_MAP_KEYS, SCHEME};
use achilles_slide_codec::defaults::SLIDE_SIZE;
use achilles_slide_codec::limits::{
    MAX_LAYOUTS, MAX_LIVE_SLIDES, MAX_MASTERS, MAX_NAME_UTF16, MAX_SLIDE_SIDE, MIN_SLIDE_SIDE,
};
use yrs::Any;

use super::deck::{Budget, Keys, Page, Paragraph, map, place, text};
use super::dropped::{ANIMATIONS, COMMENTS, EMBEDDED_FONTS, MACROS, NOTES, TRANSITIONS};
use super::fill;
use super::package::{Rels, part_xml};
use super::shapes::{self, held};
use super::text as body_text;
use super::theme::{Backdrop, Theme};
use super::xml::Xml;
use super::{Part, Reader};

/// What a slide or a layout without a usable parent hangs from.
struct Parent {
    page: String,
    theme: usize,
}

struct Pages {
    masters: Vec<Page>,
    layouts: Vec<(usize, Page)>,
    slides: Vec<Page>,
    themes: Vec<Theme>,
    /// The parent of each layout part.
    by_part: BTreeMap<PartName, Parent>,
    budget: Budget,
    /// The notes and comments parts counted so far: each is read once, however often it is named.
    counted: BTreeSet<PartName>,
}

/// The slide size and every page: masters, then layouts, then slides.
pub(crate) fn read(reader: &mut Reader<'_>) -> Result<([i64; 2], Vec<Page>), OfficeError> {
    let package = reader.package;
    let main = package.main_part()?;
    let presentation = part_xml(package, &main)?;
    let rels = Rels::of(package, &main)?;
    let size = size(presentation.child("sldSz"));
    let fonts = presentation.child("embeddedFontLst").into_iter();
    let fonts = fonts.flat_map(|list| list.all("embeddedFont")).count();
    reader.dropped.add_all(EMBEDDED_FONTS, fonts as u64);
    let macros = package.part_names().filter(|name| {
        let name = name.as_str().to_ascii_lowercase();
        name.ends_with("vbaproject.bin")
    });
    reader.dropped.add_all(MACROS, macros.count() as u64);

    // The slide ids come first: any text may link to a slide.
    let mut seen = BTreeSet::from([main.clone()]);
    let list = presentation.child("sldIdLst").into_iter();
    let slides: Vec<PartName> = list
        .flat_map(|list| linked(&rels, list, &mut seen).collect::<Vec<_>>())
        .collect();
    if slides.len() > MAX_LIVE_SLIDES {
        return Err(OfficeError::PayloadTooLarge);
    }
    for slide in &slides {
        let id = reader.ids.next();
        reader.slides.insert(slide.clone(), id);
    }

    let mut pages = Pages {
        masters: Vec::new(),
        layouts: Vec::new(),
        slides: Vec::new(),
        themes: Vec::new(),
        by_part: BTreeMap::new(),
        budget: Budget::default(),
        counted: BTreeSet::new(),
    };
    let masters = presentation.child("sldMasterIdLst");
    let masters = masters.into_iter().flat_map(|list| {
        let parts = linked(&rels, list, &mut seen);
        parts.collect::<Vec<_>>()
    });
    let masters: Vec<PartName> = masters.collect();
    if masters.len() > MAX_MASTERS {
        return Err(OfficeError::PayloadTooLarge);
    }
    for part in &masters {
        pages.master(reader, part, &mut seen)?;
    }
    let fallback = pages.fallback(reader)?;
    for part in &slides {
        pages.slide(reader, part, &fallback)?;
    }

    place(pages.masters.iter_mut().map(|page| &mut page.keys));
    for master in 0..pages.masters.len() {
        let layouts = pages.layouts.iter_mut().filter(|(of, _)| *of == master);
        let layouts: Vec<&mut Keys> = layouts.map(|(_, page)| &mut page.keys).collect();
        place(layouts.into_iter());
    }
    place(pages.slides.iter_mut().map(|page| &mut page.keys));
    let mut all = pages.masters;
    all.extend(pages.layouts.into_iter().map(|(_, page)| page));
    all.extend(pages.slides);
    for page in &mut all {
        place(page.elements.iter_mut().map(|element| &mut element.keys));
    }
    Ok((size, all))
}

/// The parts that the `r:id`s of a list name, in its order, each only once in the whole file.
fn linked<'a>(
    rels: &'a Rels,
    list: &'a Xml,
    seen: &'a mut BTreeSet<PartName>,
) -> impl Iterator<Item = PartName> + 'a {
    let parts = list.kids.iter();
    let parts = parts.filter_map(|entry| rels.part(entry.rel("id")?));
    parts.filter(|part| seen.insert(part.clone()))
}

fn size(node: Option<&Xml>) -> [i64; 2] {
    let side = |name, usual: i64| {
        let side = node.and_then(|node| node.int(name)).unwrap_or(usual);
        side.clamp(MIN_SLIDE_SIDE, MAX_SLIDE_SIDE)
    };
    let [width, height] = SLIDE_SIZE;
    [side("cx", width), side("cy", height)]
}

fn start(kind: &str, part: &Xml) -> Keys {
    let mut keys = vec![("type", text(kind))];
    let name = part.child("cSld").and_then(|c| c.attr("name"));
    if let Some(name) = name.and_then(|name| held(name, MAX_NAME_UTF16, false)) {
        keys.push(("name", text(&name)));
    }
    keys
}

/// The `bg` of a page. A reference to a solid background style of the theme reads as the colour
/// of that style, and one to any other style as its own colour.
fn background(
    reader: &mut Reader<'_>,
    part: &Part<'_>,
    page: &Xml,
) -> Result<Option<Any>, OfficeError> {
    let Some(background) = page.path(&["cSld", "bg"]) else {
        return Ok(None);
    };
    if let Some(properties) = background.child("bgPr") {
        return fill::fill(reader, part, properties);
    }
    let reference = background.child("bgRef");
    let index = reference.and_then(|node| node.int("idx"));
    let mut color = reference.and_then(|node| super::color::color(node, None));
    match index.and_then(|index| part.theme.background(index)) {
        Some(Backdrop::Lost(feature)) => reader.dropped.add(feature),
        Some(Backdrop::Solid(Some(style))) => color = super::color::over(style, color),
        _ => {}
    }
    Ok(color.map(|color| map(vec![("type", text("solid")), ("color", color)])))
}

/// A `colorMap` of the names a map can move to the names of a scheme.
fn color_map(node: &Xml) -> Option<Any> {
    let pairs = COLOR_MAP_KEYS.into_iter().filter_map(|key| {
        let to = node.attr(key)?;
        let to = SCHEME.into_iter().find(|name| *name == to)?;
        Some((key, text(to)))
    });
    let pairs: Keys = pairs.collect();
    (!pairs.is_empty()).then(|| map(pairs))
}

/// The keys a slide and a layout share: what they set over their parent.
fn overrides(keys: &mut Keys, page: &Xml) {
    if page.flag("showMasterSp") == Some(false) {
        keys.push(("hideParent", Any::Bool(true)));
    }
    let map = page.path(&["clrMapOvr", "overrideClrMapping"]);
    keys.extend(map.and_then(color_map).map(|map| ("colorMap", map)));
}

/// Counts the transition and the notes of a slide, which are not read yet.
fn not_read_yet(
    reader: &mut Reader<'_>,
    counted: &mut BTreeSet<PartName>,
    slide: &Part<'_>,
    page: &Xml,
) -> Result<(), OfficeError> {
    let shows = |child: &Xml| !matches!(&*child.name, "cut" | "extLst");
    if page
        .child("transition")
        .is_some_and(|t| t.kids.iter().any(shows))
    {
        reader.dropped.add(TRANSITIONS);
    }
    let notes = slide.rels.first("notesSlide");
    let Some(name) = notes.filter(|name| counted.insert(name.clone())) else {
        return Ok(());
    };
    let notes = part_xml(reader.package, &name)?;
    let shapes = notes.path(&["cSld", "spTree"]).into_iter();
    let written = shapes.flat_map(|tree| tree.all("sp")).any(|shape| {
        let ph = shape.path(&["nvSpPr", "nvPr", "ph"]);
        ph.and_then(|ph| ph.attr("type")) == Some("body")
            && shape.count(&|node| &*node.name == "t" && !node.text.is_empty()) > 0
    });
    if written {
        reader.dropped.add(NOTES);
    }
    Ok(())
}

impl Pages {
    fn master(
        &mut self,
        reader: &mut Reader<'_>,
        name: &PartName,
        seen: &mut BTreeSet<PartName>,
    ) -> Result<(), OfficeError> {
        let package = reader.package;
        let xml = part_xml(package, name)?;
        let rels = Rels::of(package, name)?;
        let theme = rels.first("theme");
        let theme = theme.map(|theme| part_xml(package, &theme)).transpose()?;
        let theme = Theme::read(theme.as_ref());
        let part = Part {
            rels,
            theme: &theme,
        };
        let mut keys = start("master", &xml);
        let colors = SCHEME.into_iter().zip(&theme.colors);
        let colors = colors.map(|(name, color)| (name, text(color))).collect();
        keys.push(("colors", map(colors)));
        let fonts = vec![("major", text(&theme.major)), ("minor", text(&theme.minor))];
        keys.push(("fonts", map(fonts)));
        keys.extend(
            xml.child("clrMap")
                .and_then(color_map)
                .map(|m| ("colorMap", m)),
        );
        keys.extend(background(reader, &part, &xml)?.map(|bg| ("bg", bg)));
        for name in ["titleStyle", "bodyStyle", "otherStyle"] {
            let style = xml.path(&["txStyles", name]);
            keys.extend(body_text::levels(reader, style, None).map(|levels| (name, levels)));
        }
        let elements = shapes::elements(reader, &part, xml.path(&["cSld", "spTree"]))?;
        let page = Page {
            id: reader.ids.next(),
            keys,
            notes: None,
            elements,
        };
        self.budget.add(&page)?;
        let master = self.masters.len();
        let id = page.id.clone();
        self.masters.push(page);
        let list = xml.child("sldLayoutIdLst").into_iter();
        let layouts: Vec<PartName> = list
            .flat_map(|list| linked(&part.rels, list, seen).collect::<Vec<_>>())
            .collect();
        let at = self.themes.len();
        self.themes.push(theme);
        for layout in layouts {
            if self.layouts.len() >= MAX_LAYOUTS {
                return Err(OfficeError::PayloadTooLarge);
            }
            self.layout(reader, &layout, (master, &id, at))?;
        }
        Ok(())
    }

    fn layout(
        &mut self,
        reader: &mut Reader<'_>,
        name: &PartName,
        (master, parent, theme): (usize, &str, usize),
    ) -> Result<(), OfficeError> {
        let package = reader.package;
        let xml = part_xml(package, name)?;
        let part = Part {
            rels: Rels::of(package, name)?,
            theme: self.themes.get(theme).ok_or(OfficeError::Invalid)?,
        };
        let mut keys = start("layout", &xml);
        keys.push(("parent", text(parent)));
        overrides(&mut keys, &xml);
        keys.extend(background(reader, &part, &xml)?.map(|bg| ("bg", bg)));
        let elements = shapes::elements(reader, &part, xml.path(&["cSld", "spTree"]))?;
        let page = Page {
            id: reader.ids.next(),
            keys,
            notes: None,
            elements,
        };
        self.budget.add(&page)?;
        let parent = Parent {
            page: page.id.clone(),
            theme,
        };
        self.by_part.insert(name.clone(), parent);
        self.layouts.push((master, page));
        Ok(())
    }

    /// The layout of a slide that names none: the first of the file, with the theme of its own
    /// master. Only a file without any layout gets a bare one, and a bare master if it has none.
    fn fallback(&mut self, reader: &mut Reader<'_>) -> Result<Parent, OfficeError> {
        if let Some((master, page)) = self.layouts.first() {
            // Each master brought one theme, in the same order.
            return Ok(Parent {
                page: page.id.clone(),
                theme: *master,
            });
        }
        if self.masters.is_empty() {
            let theme = Theme::read(None);
            let mut keys = vec![("type", text("master"))];
            let colors = SCHEME.into_iter().zip(&theme.colors);
            let colors = colors.map(|(name, color)| (name, text(color))).collect();
            keys.push(("colors", map(colors)));
            let fonts = vec![("major", text(&theme.major)), ("minor", text(&theme.minor))];
            keys.push(("fonts", map(fonts)));
            self.themes.push(theme);
            self.masters.push(Page {
                id: reader.ids.next(),
                keys,
                notes: None,
                elements: Vec::new(),
            });
        }
        let master = self.masters.first().ok_or(OfficeError::Invalid)?;
        let page = Page {
            id: reader.ids.next(),
            keys: vec![("type", text("layout")), ("parent", text(&master.id))],
            notes: None,
            elements: Vec::new(),
        };
        let parent = Parent {
            page: page.id.clone(),
            theme: 0,
        };
        self.layouts.push((0, page));
        Ok(parent)
    }

    fn slide(
        &mut self,
        reader: &mut Reader<'_>,
        name: &PartName,
        fallback: &Parent,
    ) -> Result<(), OfficeError> {
        let package = reader.package;
        let xml = part_xml(package, name)?;
        let rels = Rels::of(package, name)?;
        let layout = rels.first("slideLayout");
        let parent = layout.and_then(|layout| self.by_part.get(&layout));
        let parent = parent.unwrap_or(fallback);
        let part = Part {
            rels,
            theme: self.themes.get(parent.theme).ok_or(OfficeError::Invalid)?,
        };
        let mut keys = start("slide", &xml);
        keys.push(("parent", text(&parent.page)));
        if xml.flag("show") == Some(false) {
            keys.push(("hidden", Any::Bool(true)));
        }
        overrides(&mut keys, &xml);
        keys.extend(background(reader, &part, &xml)?.map(|bg| ("bg", bg)));
        let elements = shapes::elements(reader, &part, xml.path(&["cSld", "spTree"]))?;
        not_read_yet(reader, &mut self.counted, &part, &xml)?;
        let comments = part.rels.ending("comments");
        for comments in comments.filter(|name| self.counted.insert(name.clone())) {
            let count = part_xml(package, &comments)?.all("cm").count();
            reader.dropped.add_all(COMMENTS, count as u64);
        }
        let effects = xml.child("timing").map_or(0, |timing| {
            timing.count(&|node| node.attr("presetClass").is_some())
        });
        reader.dropped.add_all(ANIMATIONS, effects);
        let id = reader.slides.get(name).ok_or(OfficeError::Invalid)?.clone();
        let page = Page {
            id,
            keys,
            notes: Some(vec![Paragraph::default()]),
            elements,
        };
        self.budget.add(&page)?;
        self.slides.push(page);
        Ok(())
    }
}
