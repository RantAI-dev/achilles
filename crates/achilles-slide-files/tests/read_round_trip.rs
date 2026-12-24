//! A deck written as a .pptx and read again is the same deck, but for what the format cannot hold.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "tests"
)]

mod read_support;
/// The codec's reading of the shared cases, as the writer's tests take it.
#[path = "../../achilles-slide-codec/tests/shared/mod.rs"]
mod shared;
#[allow(
    dead_code,
    reason = "the writer's helpers, of which this takes the decks"
)]
#[path = "write/support.rs"]
mod support;

use std::collections::{BTreeMap, BTreeSet};

use achilles_slide_codec::deck::{Content, Deck, Element, Page, Paragraph, Source};
use achilles_slide_codec::paint::{Fill, Link};

/// The sides of each picture. An id says nothing across a file, so a picture is told by them.
type Sides = BTreeMap<String, (u32, u32)>;

struct Names {
    pages: BTreeMap<String, String>,
    sides: Sides,
}

impl Names {
    fn image(&self, id: &str) -> Option<String> {
        let (width, height) = self.sides.get(id)?;
        Some(format!("{width}x{height}"))
    }

    fn fill(&self, fill: &mut Fill) {
        if let Fill::Image { image, .. } = fill {
            *image = self.image(image).unwrap_or_default();
        }
    }

    /// A link as a file holds it: to a slide of the deck, or to an address with a scheme.
    fn link(&self, link: &mut Option<Link>) {
        *link = match link.take() {
            Some(Link::Page(id)) => self.pages.get(&id).cloned().map(Link::Page),
            Some(Link::Href(url)) if !url.starts_with(['/', '#']) => Some(Link::Href(url)),
            _ => None,
        };
    }

    fn text(&self, body: &mut [Paragraph]) {
        for run in body.iter_mut().flat_map(|paragraph| &mut paragraph.runs) {
            self.link(&mut run.link);
        }
    }

    fn element(&self, element: &mut Element, at: usize, groups: &mut Vec<String>) {
        element.id = format!("e{at}");
        element.group = element.group.take().map(|group| {
            let found = groups.iter().position(|known| *known == group);
            let found = found.unwrap_or_else(|| {
                groups.push(group);
                groups.len() - 1
            });
            format!("g{found}")
        });
        self.link(&mut element.link);
        self.fill(&mut element.fill.value);
        match &mut element.content {
            Content::Text(body) | Content::Shape(body) => self.text(body),
            Content::Line { .. } => {}
            Content::Image(picture) => {
                picture.image = picture.image.take().and_then(|id| self.image(&id));
            }
            Content::Table(table) => {
                for (at, track) in table.rows.iter_mut().chain(&mut table.cols).enumerate() {
                    track.id = format!("t{at}");
                }
                for cell in &mut table.cells {
                    self.fill(&mut cell.look.fill.value);
                    self.text(&mut cell.look.body);
                }
            }
        }
    }

    fn page(&self, page: &mut Page) {
        page.id = self.pages.get(&page.id).cloned().unwrap_or_default();
        self.fill(&mut page.bg.value);
        let mut groups = Vec::new();
        for (at, element) in page.elements.iter_mut().enumerate() {
            self.element(element, at, &mut groups);
        }
    }
}

/// Names everything by its place in the deck.
fn by_place(deck: &mut Deck, sides: Sides) {
    let mut pages = BTreeMap::new();
    for (at, slide) in deck.slides.iter().enumerate() {
        pages.insert(slide.page.id.clone(), format!("slide {at}"));
    }
    // Only a link to a slide does anything (R9), so the other pages need no entry here.
    let mut names = Names { pages, sides };
    for (at, master) in deck.masters.iter_mut().enumerate() {
        names
            .pages
            .insert(master.page.id.clone(), format!("master {at}"));
        names.page(&mut master.page);
    }
    for (at, layout) in deck.layouts.iter_mut().enumerate() {
        names
            .pages
            .insert(layout.page.id.clone(), format!("layout {at}"));
        names.page(&mut layout.page);
    }
    for slide in &mut deck.slides {
        names.page(&mut slide.page);
        names.text(&mut slide.notes);
    }
    deck.images.clear();
}

fn pages(deck: &mut Deck) -> impl Iterator<Item = &mut Page> {
    let masters = deck.masters.iter_mut().map(|master| &mut master.page);
    let layouts = deck.layouts.iter_mut().map(|layout| &mut layout.page);
    masters
        .chain(layouts)
        .chain(deck.slides.iter_mut().map(|slide| &mut slide.page))
}

/// Everything a .pptx cannot give back stands here; all else must be equal.
fn as_a_file_holds_it(original: &mut Deck, read: &mut Deck) {
    // A deleted master or layout that a slide still stands on is written as a page like any other.
    for page in pages(original) {
        page.deleted = false;
    }
    // The presentation's text defaults are written from the first master, and they win over every
    // master's own `otherStyle`.
    let first = original.masters.first().map(|m| m.other_style.clone());
    for master in &mut original.masters {
        master.other_style = first.clone().unwrap_or_default();
    }
    // A slide gets the colour map of its layout written into its own: what it shows stays.
    for (at, slide) in original.slides.iter().enumerate() {
        let shown = original.slide_palette(slide);
        assert_eq!(shown, read.slide_palette(&read.slides[at]), "slide {at}");
    }
    for deck in [&mut *original, &mut *read] {
        for page in pages(deck) {
            page.color_map = Default::default();
        }
    }
    for page in pages(original) {
        // A group with a placeholder or a table in it is written apart.
        let apart: BTreeSet<String> = page
            .elements
            .iter()
            .filter(|e| e.placeholder.is_some() || matches!(e.content, Content::Table(_)))
            .filter_map(|e| e.group.clone())
            .collect();
        for element in &mut page.elements {
            if element.group.as_ref().is_some_and(|g| apart.contains(g)) {
                element.group = None;
            }
            // The format gives every table a box, an inherited one too.
            if matches!(element.content, Content::Table(_)) {
                element.frame.from = Source::Own;
            }
        }
    }
    // Every object of a file has a name.
    for (page, back) in pages(original).zip(pages(read)) {
        for (element, again) in page.elements.iter().zip(&mut back.elements) {
            if element.name.is_none() {
                again.name = None;
            }
        }
    }
    // A file has a cell at every crossing; an empty one reads like none.
    for deck in [original, read] {
        for page in pages(deck) {
            for element in &mut page.elements {
                if let Content::Table(table) = &mut element.content {
                    let blank = table.blank.clone();
                    table.cells.retain(|cell| cell.look != blank);
                }
            }
        }
    }
}

fn round_trip(mut original: Deck, case: &str) {
    let pictures = support::pictures();
    let written = support::written(&original);
    let (file, mut read) = read_support::read(&written.bytes);

    let sides = |id: &String| {
        let entry = original.images.get(id)?;
        pictures
            .contains_key(id)
            .then(|| (id.clone(), (entry.width, entry.height)))
    };
    let theirs: Sides = original.images.keys().filter_map(sides).collect();
    let ours = file.pictures.iter();
    let ours: Sides = ours.map(|p| (p.id.clone(), (p.width, p.height))).collect();
    by_place(&mut original, theirs);
    by_place(&mut read, ours);
    as_a_file_holds_it(&mut original, &mut read);

    assert_eq!(read.size, original.size, "{case}");
    assert_eq!(read.masters.len(), original.masters.len(), "{case}");
    assert_eq!(read.layouts.len(), original.layouts.len(), "{case}");
    assert_eq!(read.slides.len(), original.slides.len(), "{case}");
    for (again, master) in read.masters.iter().zip(&original.masters) {
        assert_eq!(again, master, "{case}");
    }
    for (again, layout) in read.layouts.iter().zip(&original.layouts) {
        assert_eq!(again, layout, "{case}");
    }
    for (again, slide) in read.slides.iter().zip(&original.slides) {
        assert_eq!(again, slide, "{case}");
    }
}

#[test]
fn write_then_read_gives_the_same_deck() {
    round_trip(support::every_feature(), "every feature");
    for case in shared::cases("slide-doc-cases.json") {
        round_trip(
            support::deck(&case["parts"]),
            case["name"].as_str().unwrap_or_default(),
        );
    }
    // A deck without slides.
    let mut empty = support::every_feature();
    empty.slides.clear();
    round_trip(empty, "no slides");
}
