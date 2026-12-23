//! The neutral deck: what a Slides document reads as after the reading rules. Every value that a
//! key can leave out stands here as it reads, with the place it comes from, so a writer can write
//! only what a page sets itself. Colours stay as stored; [`Deck::slide_palette`] and its three
//! fellows say what they are where they are shown (R6).
//!
//! Three things have no value of their own to stand here, and a writer decides them: an absent
//! `adjust` means the standard's own values for the shape, a line of width 0 is drawn as thin as
//! can be, and `+major` and `+minor` name no font when the master has no usable `fonts`.

use std::collections::BTreeMap;

use crate::color::{Color, Fonts};
use crate::keys::Kind;
use crate::paint::{Fill, Line, Link};
use crate::props::{Fit, ImageEntry};
use crate::text::TextProps;
use crate::theme::{ColorMap, Palette};

/// Where a value comes from, seen from the element or page that holds it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// Set by the thing itself: the key, the mark, the paragraph or the level styles of the
    /// element.
    Own,
    /// The counterpart on the layout, or the layout of a background.
    Layout,
    /// The counterpart on the master, a style of the master, or the master of a background.
    Master,
    /// Nothing sets it.
    Default,
}

/// A value and where it comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sourced<T> {
    pub value: T,
    pub from: Source,
}

impl<T> Sourced<T> {
    pub const fn new(value: T, from: Source) -> Self {
        Self { value, from }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Deck {
    /// `[w, h]` in EMU.
    pub size: [u32; 2],
    pub images: BTreeMap<String, ImageEntry>,
    /// By `pos`, then id. A deleted one is here only when a page has no other to take.
    pub masters: Vec<Master>,
    /// By the order of their masters, then `pos`, then id.
    pub layouts: Vec<Layout>,
    /// In reading order: the place in this list, from 1, is the number a slide shows (R13).
    pub slides: Vec<Slide>,
    /// How many stored parts and values broke a rule and were left out.
    pub skipped: usize,
}

/// What a slide, a layout and a master have in common.
#[derive(Debug, Clone, PartialEq)]
pub struct Page {
    pub id: String,
    pub name: Option<String>,
    pub deleted: bool,
    pub bg: Sourced<Fill>,
    pub color_map: ColorMap,
    /// Its own elements that are not deleted, in drawing order.
    pub elements: Vec<Element>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Master {
    pub page: Page,
    /// In the order of [`crate::color::SCHEME`]; nothing when the master has no usable `colors`.
    pub colors: Option<[String; 12]>,
    pub fonts: Option<Fonts>,
    pub title_style: Vec<TextProps>,
    pub body_style: Vec<TextProps>,
    pub other_style: Vec<TextProps>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Layout {
    pub page: Page,
    /// Its place in [`Deck::masters`].
    pub master: Option<usize>,
    pub hide_parent: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Slide {
    pub page: Page,
    /// Its place in [`Deck::layouts`]; nothing when the first master has no layout.
    pub layout: Option<usize>,
    /// Its place in [`Deck::masters`].
    pub master: Option<usize>,
    pub hidden: bool,
    pub hide_parent: bool,
    pub transition: Transition,
    pub notes: Vec<Paragraph>,
}

/// How a slide comes in, `none` when nothing is stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Transition {
    pub kind: &'static str,
    pub ms: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Element {
    pub id: String,
    /// `ph`: the role and the index.
    pub placeholder: Option<(&'static str, u32)>,
    /// Only when another element of the page has it too (R9).
    pub group: Option<String>,
    pub name: Option<String>,
    pub alt: Option<String>,
    pub link: Option<Link>,
    pub frame: Sourced<[i64; 4]>,
    pub rot: Sourced<u32>,
    pub flip: Sourced<Option<&'static str>>,
    pub fill: Sourced<Fill>,
    pub stroke: Sourced<Line>,
    /// The name as stored; a reader that cannot draw it draws `rect`.
    pub geom: Sourced<String>,
    pub adjust: Sourced<Option<Vec<i32>>>,
    pub inset: Sourced<[i64; 4]>,
    pub v_align: Sourced<&'static str>,
    pub fit: Sourced<Fit>,
    /// Its own level styles.
    pub levels: Vec<TextProps>,
    pub content: Content,
}

/// What only one kind of element has.
#[derive(Debug, Clone, PartialEq)]
pub enum Content {
    Text(Vec<Paragraph>),
    Shape(Vec<Paragraph>),
    Line { ends: [&'static str; 2] },
    Image(Picture),
    Table(Box<Table>),
}

impl Content {
    #[must_use]
    pub fn kind(&self) -> Kind {
        match self {
            Self::Text(_) => Kind::Text,
            Self::Shape(_) => Kind::Shape,
            Self::Line { .. } => Kind::Line,
            Self::Image(_) => Kind::Image,
            Self::Table(_) => Kind::Table,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Picture {
    /// The id as stored; [`Deck::images`] without it means an empty box.
    pub image: Option<String>,
    /// `[left, top, right, bottom]` (R11).
    pub crop: [i64; 4],
    pub alpha: u32,
}

/// A table. Only the crossings that store a cell are listed, every other one reads as `blank`.
#[derive(Debug, Clone, PartialEq)]
pub struct Table {
    pub header_row: bool,
    pub rows: Vec<Track>,
    pub cols: Vec<Track>,
    pub merges: Vec<Merge>,
    /// By row, then column.
    pub cells: Vec<Cell>,
    pub blank: CellLook,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Track {
    pub id: String,
    /// The height of a row or the width of a column, in EMU.
    pub size: u32,
}

/// A merge, in places of [`Table::rows`] and [`Table::cols`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Merge {
    pub row: usize,
    pub col: usize,
    pub rows: usize,
    pub cols: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Cell {
    pub row: usize,
    pub col: usize,
    /// Under the merge of another cell: not shown, its content kept.
    pub covered: bool,
    pub look: CellLook,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CellLook {
    pub fill: Sourced<Fill>,
    /// Top, right, bottom, left.
    pub borders: [Sourced<Line>; 4],
    pub v_align: Sourced<&'static str>,
    pub inset: Sourced<[i64; 4]>,
    pub body: Vec<Paragraph>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Paragraph {
    pub level: u8,
    pub start: Option<u16>,
    pub layout: ParagraphStyle,
    /// How text of the paragraph looks without a mark, as an empty line does.
    pub style: TextStyle,
    /// Its number when its `list` is `number` (R10).
    pub number: Option<u32>,
    pub runs: Vec<Run>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParagraphStyle {
    pub align: Sourced<&'static str>,
    pub list: Sourced<&'static str>,
    pub bullet: Sourced<String>,
    pub numbering: Sourced<&'static str>,
    pub indent: Sourced<u32>,
    pub hanging: Sourced<u32>,
    pub line_spacing: Sourced<u32>,
    pub space_before: Sourced<u32>,
    pub space_after: Sourced<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextStyle {
    pub size: Sourced<u32>,
    /// A font, `+major` or `+minor`.
    pub font: Sourced<String>,
    pub color: Sourced<Color>,
    pub bold: Sourced<bool>,
    pub italic: Sourced<bool>,
    pub underline: Sourced<bool>,
    pub strike: Sourced<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
    pub content: RunContent,
    pub style: TextStyle,
    pub link: Option<Link>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunContent {
    Text(String),
    Break,
    SlideNumber,
}

impl Deck {
    /// The elements a person sees on a slide, each with its page, the lowest first (R3).
    pub fn drawing<'a>(
        &'a self,
        slide: &'a Slide,
    ) -> impl Iterator<Item = (&'a Page, &'a Element)> {
        let layout = slide.layout.and_then(|at| self.layouts.get(at));
        let master = slide.master.and_then(|at| self.masters.get(at));
        let of_layout = layout.filter(|_| !slide.hide_parent);
        let of_master = master.filter(|_| !slide.hide_parent);
        let of_master = of_master.filter(|_| !layout.is_some_and(|layout| layout.hide_parent));
        let behind = of_master.map(|master| &master.page);
        let behind = behind
            .into_iter()
            .chain(of_layout.map(|layout| &layout.page));
        let behind = behind.flat_map(|page| {
            let drawn = page.elements.iter().filter(|e| e.placeholder.is_none());
            drawn.map(move |element| (page, element))
        });
        let own = slide.page.elements.iter();
        behind.chain(own.map(move |element| (&slide.page, element)))
    }

    /// The colours of a slide and of everything drawn on it (R6).
    #[must_use]
    pub fn slide_palette(&self, slide: &Slide) -> Palette {
        let layout = slide.layout.and_then(|at| self.layouts.get(at));
        let layout = layout.map(|layout| &layout.page);
        self.palette([Some(&slide.page), layout], slide.master)
    }

    /// The colours of a slide's notes, which take no `colorMap` (R6).
    #[must_use]
    pub fn notes_palette(&self, slide: &Slide) -> Palette {
        let master = slide.master.and_then(|at| self.masters.get(at));
        Palette::new(&[], master.and_then(|master| master.colors.as_ref()))
    }

    /// The colours of a layout shown alone.
    #[must_use]
    pub fn layout_palette(&self, layout: &Layout) -> Palette {
        self.palette([Some(&layout.page), None], layout.master)
    }

    /// The colours of a master shown alone.
    #[must_use]
    pub fn master_palette(&self, master: &Master) -> Palette {
        Palette::new(&[&master.page.color_map], master.colors.as_ref())
    }

    fn palette(&self, pages: [Option<&Page>; 2], master: Option<usize>) -> Palette {
        let master = master.and_then(|at| self.masters.get(at));
        let pages = pages.into_iter().chain([master.map(|master| &master.page)]);
        let maps: Vec<&ColorMap> = pages.flatten().map(|page| &page.color_map).collect();
        Palette::new(&maps, master.and_then(|master| master.colors.as_ref()))
    }
}
