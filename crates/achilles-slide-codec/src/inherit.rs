//! What a thing reads as when it does not say it itself: the keys of a placeholder (R4), the
//! properties of text (R5) and what an absent key stands for (R12).

use std::collections::{HashMap, HashSet};

use crate::color::{Color, ColorBase};
use crate::deck::{Paragraph, ParagraphStyle, Run, RunContent, Source, Sourced, TextStyle};
use crate::keys::element_key;
use crate::numbering::Numbering;
use crate::paint::{Fill, Line, Link};
use crate::parse::{Boxed, Piece, StoredElement, StoredPage, StoredParagraph};
use crate::props::Fit;
use crate::text::{Inline, Mark, TextProps};

pub(crate) const INSET: [i64; 4] = [91_440, 45_720, 91_440, 45_720];
const SIZE: u32 = 1_800;
pub(crate) const NOTES_SIZE: u32 = 1_200;
const LINE_SPACING: u32 = 100_000;

/// The roles that stand for each other; every other role stands alone.
pub(crate) fn family(role: &'static str) -> &'static str {
    match role {
        "title" | "centerTitle" => "title",
        "body" | "subtitle" | "object" => "body",
        other => other,
    }
}

/// The first placeholder of each kind of fit, in the order the elements are given.
#[derive(Default)]
struct Fits<'s, 'a> {
    exact: HashMap<(u32, &'static str), &'s StoredElement<'a>>,
    role: HashMap<&'static str, &'s StoredElement<'a>>,
    family: HashMap<&'static str, &'s StoredElement<'a>>,
}

/// The placeholders of one page, looked up without a search.
#[derive(Default)]
pub(crate) struct Counterparts<'s, 'a> {
    live: Fits<'s, 'a>,
    deleted: Fits<'s, 'a>,
}

impl<'s, 'a> Counterparts<'s, 'a> {
    /// `page.elements` in drawing order.
    pub fn new(page: &'s StoredPage<'a>) -> Self {
        let mut found = Self::default();
        for element in &page.elements {
            let Some((role, index)) = element.ph else {
                continue;
            };
            let fits = if element.deleted {
                &mut found.deleted
            } else {
                &mut found.live
            };
            let family = family(role);
            fits.exact.entry((index, family)).or_insert(element);
            fits.role.entry(role).or_insert(element);
            fits.family.entry(family).or_insert(element);
        }
        found
    }

    /// The counterpart on a layout: same index and family, else same role, else same family; a
    /// deleted one only when no other fits.
    fn on_layout(&self, role: &'static str, index: u32) -> Option<&'s StoredElement<'a>> {
        let family = family(role);
        [&self.live, &self.deleted].into_iter().find_map(|fits| {
            let exact = fits.exact.get(&(index, family));
            let found = exact.or_else(|| fits.role.get(role));
            found.or_else(|| fits.family.get(family)).copied()
        })
    }

    /// The counterpart on a master: the first of the family.
    fn on_master(&self, role: &'static str) -> Option<&'s StoredElement<'a>> {
        let family = family(role);
        let fits = [&self.live, &self.deleted].into_iter();
        fits.filter_map(|fits| fits.family.get(family).copied())
            .next()
    }
}

/// An element with the counterparts it takes from.
#[derive(Clone, Copy)]
pub(crate) struct Chain<'s, 'a> {
    pub own: &'s StoredElement<'a>,
    pub layout: Option<&'s StoredElement<'a>>,
    pub master: Option<&'s StoredElement<'a>>,
}

impl<'s, 'a> Chain<'s, 'a> {
    /// `layout` and `master` are those of the pages behind the element's own page.
    pub fn new(
        own: &'s StoredElement<'a>,
        layout: Option<&Counterparts<'s, 'a>>,
        master: Option<&Counterparts<'s, 'a>>,
    ) -> Self {
        let ph = own.ph;
        let layout = ph.and_then(|(role, index)| layout?.on_layout(role, index));
        let master = ph.and_then(|(role, _)| {
            // The family of the layout's counterpart, or its own when the layout has none.
            let role = layout.and_then(|found| found.ph).map_or(role, |ph| ph.0);
            master?.on_master(role)
        });
        Self {
            own,
            layout,
            master,
        }
    }

    fn links(&self) -> impl Iterator<Item = (&'s StoredElement<'a>, Source)> {
        let behind = [(self.layout, Source::Layout), (self.master, Source::Master)];
        let behind = behind.into_iter();
        std::iter::once((self.own, Source::Own))
            .chain(behind.filter_map(|(element, from)| element.map(|element| (element, from))))
    }

    /// The value of a key from the nearest link that has it, as far as the element's kind has the
    /// key. A counterpart only has the keys of its own kind.
    fn first<T>(&self, key: &str, get: impl Fn(&'s Boxed) -> Option<T>) -> Option<Sourced<T>> {
        element_key(self.own.kind, key)?;
        self.links()
            .find_map(|(element, from)| get(&element.boxed).map(|v| Sourced::new(v, from)))
    }

    fn value<T>(&self, key: &str, get: impl Fn(&'s Boxed) -> Option<T>, absent: T) -> Sourced<T> {
        let found = self.first(key, get);
        found.unwrap_or(Sourced::new(absent, Source::Default))
    }

    /// A key that goes with `lead`: taken no further along the chain than the element that
    /// `lead` comes from, so an element with its own `lead` takes it from nowhere else.
    fn with<T>(
        &self,
        leads: impl Fn(&Boxed) -> bool,
        key: &str,
        get: impl Fn(&'s Boxed) -> Option<T>,
    ) -> Option<Sourced<T>> {
        element_key(self.own.kind, key)?;
        let mut links = self.links();
        let mut led = false;
        links
            .by_ref()
            .take_while(|(element, _)| {
                let take = !led;
                led = leads(&element.boxed);
                take
            })
            .find_map(|(element, from)| get(&element.boxed).map(|v| Sourced::new(v, from)))
    }

    /// `frame`, `rot` and `flip`. Without any frame the middle half of a slide of `size`.
    pub fn placed(
        &self,
        size: [u32; 2],
    ) -> (
        Sourced<[i64; 4]>,
        Sourced<u32>,
        Sourced<Option<&'static str>>,
    ) {
        let [width, height] = size.map(i64::from);
        let middle = [width / 4, height / 4, width / 2, height / 2];
        let frame = self.value("frame", |b| b.frame, middle);
        let rot = self.with(|b| b.frame.is_some(), "rot", |b| b.rot);
        let flip = self.with(|b| b.frame.is_some(), "flip", |b| b.flip.map(Some));
        (
            frame,
            rot.unwrap_or(Sourced::new(0, Source::Default)),
            flip.unwrap_or(Sourced::new(None, Source::Default)),
        )
    }

    /// `geom` and `adjust`. No `geom` is `straight` on a line and `rect` on anything else.
    pub fn shaped(&self) -> (Sourced<String>, Sourced<Option<Vec<i32>>>) {
        let absent = if self.own.kind == crate::keys::Kind::Line {
            "straight"
        } else {
            "rect"
        };
        let geom = self.first("geom", |b| b.geom.as_ref());
        let geom = geom.map(|found| Sourced::new(found.value.clone(), found.from));
        let adjust = self.with(
            |b| b.geom.is_some(),
            "adjust",
            |b| b.adjust.clone().map(Some),
        );
        (
            geom.unwrap_or(Sourced::new(absent.to_owned(), Source::Default)),
            adjust.unwrap_or(Sourced::new(None, Source::Default)),
        )
    }

    pub fn fill(&self) -> Sourced<Fill> {
        let found = self.first("fill", |b| b.fill.as_ref());
        cloned(found, Fill::None)
    }

    pub fn stroke(&self) -> Sourced<Line> {
        let found = self.first("stroke", |b| b.stroke.as_ref());
        cloned(found, Line::None)
    }

    pub fn inset(&self) -> Sourced<[i64; 4]> {
        self.value("inset", |b| b.inset, INSET)
    }

    pub fn v_align(&self) -> Sourced<&'static str> {
        self.value("vAlign", |b| b.v_align, "top")
    }

    pub fn fit(&self) -> Sourced<Fit> {
        self.value("fit", |b| b.fit, Fit::None)
    }

    /// The level styles of the element and its counterparts, the nearest first.
    pub fn levels(&self) -> impl Iterator<Item = (&'s [TextProps], Source)> {
        self.links()
            .map(|(element, from)| (element.levels.as_slice(), from))
    }
}

fn cloned<T: Clone>(found: Option<Sourced<&T>>, absent: T) -> Sourced<T> {
    match found {
        Some(found) => Sourced::new(found.value.clone(), found.from),
        None => Sourced::new(absent, Source::Default),
    }
}

/// A theme colour without a change.
pub(crate) fn theme_color(name: &'static str) -> Color {
    Color {
        base: ColorBase::Theme(name),
        tint: None,
        shade: None,
        alpha: None,
        lum_mod: None,
        lum_off: None,
    }
}

/// Where the paragraphs of one body take their properties from.
pub(crate) struct TextChain<'s> {
    /// The level styles, the nearest first. Notes have none.
    pub styles: Vec<(&'s [TextProps], Source)>,
    /// The size when nothing sets one.
    pub size: u32,
}

impl<'s> TextChain<'s> {
    pub fn new(styles: impl IntoIterator<Item = (&'s [TextProps], Source)>) -> Self {
        Self {
            styles: styles.into_iter().collect(),
            size: SIZE,
        }
    }

    pub fn notes() -> Self {
        Self {
            styles: Vec::new(),
            size: NOTES_SIZE,
        }
    }

    /// The level styles of one level, the nearest first. A list that ends before the level
    /// gives its last.
    fn at(&self, level: u8) -> impl Iterator<Item = (&'s TextProps, Source)> {
        self.styles.iter().filter_map(move |(levels, from)| {
            let last = levels.len().checked_sub(1)?;
            let style = levels.get(usize::from(level).min(last))?;
            Some((style, *from))
        })
    }

    /// The paragraphs of a stored body; a body without one reads as one empty paragraph.
    pub fn body(&self, stored: &[StoredParagraph], links: &HashSet<&str>) -> Vec<Paragraph> {
        let empty = StoredParagraph {
            attrs: crate::text::Paragraph::default(),
            pieces: Vec::new(),
        };
        let stored = if stored.is_empty() {
            std::slice::from_ref(&empty)
        } else {
            stored
        };
        let mut numbering = Numbering::default();
        stored
            .iter()
            .map(|paragraph| self.paragraph(paragraph, &mut numbering, links))
            .collect()
    }

    fn paragraph(
        &self,
        stored: &StoredParagraph,
        numbering: &mut Numbering<'static>,
        links: &HashSet<&str>,
    ) -> Paragraph {
        let level = stored.attrs.level.unwrap_or(0);
        let mut chain = vec![(&stored.attrs.props, Source::Own)];
        chain.extend(self.at(level));
        let layout = ParagraphStyle {
            align: nearest(&chain, |p| p.align, "left"),
            list: nearest(&chain, |p| p.list, "none"),
            bullet: nearest(&chain, |p| p.bullet.clone(), "•".to_owned()),
            numbering: nearest(&chain, |p| p.numbering, "1."),
            indent: nearest(&chain, |p| p.indent, 0),
            hanging: nearest(&chain, |p| p.hanging, 0),
            line_spacing: nearest(&chain, |p| p.line_spacing, LINE_SPACING),
            space_before: nearest(&chain, |p| p.space_before, 0),
            space_after: nearest(&chain, |p| p.space_after, 0),
        };
        let style = TextStyle {
            size: nearest(&chain, |p| p.size, self.size),
            font: nearest(&chain, |p| p.font.clone(), "+minor".to_owned()),
            color: nearest(&chain, |p| p.color.clone(), theme_color("tx1")),
            bold: nearest(&chain, |p| p.bold, false),
            italic: nearest(&chain, |p| p.italic, false),
            underline: nearest(&chain, |p| p.underline, false),
            strike: nearest(&chain, |p| p.strike, false),
        };
        let number = numbering.take(
            level,
            layout.list.value,
            layout.numbering.value,
            stored.attrs.start,
        );
        let runs = stored.pieces.iter();
        let runs = runs.map(|(piece, marks)| run(piece, marks, &style, links));
        Paragraph {
            level,
            start: stored.attrs.start,
            runs: runs.collect(),
            layout,
            style,
            number,
        }
    }
}

fn nearest<T>(
    chain: &[(&TextProps, Source)],
    get: impl Fn(&TextProps) -> Option<T>,
    absent: T,
) -> Sourced<T> {
    let found = chain
        .iter()
        .find_map(|(props, from)| get(props).map(|value| Sourced::new(value, *from)));
    found.unwrap_or(Sourced::new(absent, Source::Default))
}

/// A link, unless it goes to a page that is no slide or is deleted (R9).
pub(crate) fn linked(link: &Link, slides: &HashSet<&str>) -> Option<Link> {
    match link {
        Link::Page(page) if !slides.contains(page.as_str()) => None,
        link => Some(link.clone()),
    }
}

fn run(piece: &Piece, marks: &[Mark], paragraph: &TextStyle, links: &HashSet<&str>) -> Run {
    let mut style = paragraph.clone();
    let mut link = None;
    for mark in marks {
        match mark {
            Mark::Bold(on) => style.bold = Sourced::new(*on, Source::Own),
            Mark::Italic(on) => style.italic = Sourced::new(*on, Source::Own),
            Mark::Underline(on) => style.underline = Sourced::new(*on, Source::Own),
            Mark::Strike(on) => style.strike = Sourced::new(*on, Source::Own),
            Mark::Link(to) => link = linked(to, links),
            Mark::Color(color) => style.color = Sourced::new(color.clone(), Source::Own),
            Mark::Size(size) => style.size = Sourced::new(*size, Source::Own),
            Mark::Font(font) => style.font = Sourced::new(font.clone(), Source::Own),
        }
    }
    let content = match piece {
        Piece::Text(text) => RunContent::Text(text.clone()),
        Piece::Inline(Inline::HardBreak) => RunContent::Break,
        Piece::Inline(Inline::SlideNumber) => RunContent::SlideNumber,
    };
    Run {
        content,
        style,
        link,
    }
}
