//! The stored parts checked against the value rules, key by key. A key that breaks its rule is
//! left out and counted; a page, element, row or column without a key it cannot be read without
//! is left out whole. A key that no table names is passed over.

use crate::Plain;
use crate::RuleError;
use crate::color::{Fonts, color_map, color_scheme, fonts};
use crate::defaults;
use crate::frame::{crop, flip, frame, inset, rotation, slide_size, track_size};
use crate::ids::{alt, id, is_id, name, position, split_cell_key};
use crate::keys::{
    CELL_KEYS, Kind, PageType, Rule, SETTINGS_KEYS, TRACK_KEYS, element_key, find, page_key,
};
use crate::levels::levels;
use crate::paint::{Fill, Line, Link, fill, line, link};
use crate::props::{
    Fit, ImageEntry, adjust, ends, fit, image_entry, permille, placeholder, span_to, transition,
    v_align,
};
use crate::raw::{Entries, RawBody, RawCell, RawElement, RawPage, RawPiece, RawTrack};
use crate::shapes::line_shape;
use crate::text::{Inline, Mark, PARAGRAPH, Paragraph, TextProps, mark};
use crate::theme::ColorMap;

const PARAGRAPH_ATTRS: [&str; 11] = [
    "level",
    "start",
    "align",
    "list",
    "bullet",
    "numbering",
    "indent",
    "hanging",
    "lineSpacing",
    "spaceBefore",
    "spaceAfter",
];
const MARKS: [&str; 8] = [
    "bold",
    "italic",
    "underline",
    "strike",
    "link",
    "color",
    "size",
    "font",
];

pub(crate) struct StoredPage<'a> {
    pub id: &'a str,
    pub kind: PageType,
    pub pos: &'a str,
    pub parent: Option<&'a str>,
    pub deleted: bool,
    pub hidden: bool,
    pub hide_parent: bool,
    pub name: Option<String>,
    pub bg: Option<Fill>,
    pub transition: Option<(&'static str, Option<u32>)>,
    pub colors: Option<[String; 12]>,
    pub color_map: ColorMap,
    pub fonts: Option<Fonts>,
    pub title_style: Vec<TextProps>,
    pub body_style: Vec<TextProps>,
    pub other_style: Vec<TextProps>,
    pub notes: StoredBody,
    pub elements: Vec<StoredElement<'a>>,
}

/// The keys of an element that another one can take (R4).
#[derive(Default)]
pub(crate) struct Boxed {
    pub frame: Option<[i64; 4]>,
    pub rot: Option<u32>,
    pub flip: Option<&'static str>,
    pub geom: Option<String>,
    pub adjust: Option<Vec<i32>>,
    pub fill: Option<Fill>,
    pub stroke: Option<Line>,
    pub inset: Option<[i64; 4]>,
    pub v_align: Option<&'static str>,
    pub fit: Option<Fit>,
}

pub(crate) struct StoredElement<'a> {
    pub id: &'a str,
    pub pos: &'a str,
    pub kind: Kind,
    pub deleted: bool,
    pub ph: Option<(&'static str, u32)>,
    pub group: Option<String>,
    pub name: Option<String>,
    pub alt: Option<String>,
    pub link: Option<Link>,
    pub boxed: Boxed,
    pub ends: Option<[&'static str; 2]>,
    pub image: Option<String>,
    pub crop: Option<[i64; 4]>,
    pub alpha: Option<u32>,
    pub header_row: bool,
    pub levels: Vec<TextProps>,
    pub body: StoredBody,
    pub rows: Vec<StoredTrack<'a>>,
    pub cols: Vec<StoredTrack<'a>>,
    pub cells: Vec<StoredCell<'a>>,
}

pub(crate) struct StoredTrack<'a> {
    pub id: &'a str,
    pub pos: &'a str,
    pub size: u32,
    pub deleted: bool,
}

#[derive(Default)]
pub(crate) struct StoredCell<'a> {
    pub key: &'a str,
    pub row: &'a str,
    pub col: &'a str,
    pub fill: Option<Fill>,
    /// Top, right, bottom, left.
    pub borders: [Option<Line>; 4],
    pub v_align: Option<&'static str>,
    pub inset: Option<[i64; 4]>,
    pub span_to: Option<(String, String)>,
    pub body: StoredBody,
}

pub(crate) type StoredBody = Vec<StoredParagraph>;

pub(crate) struct StoredParagraph {
    pub attrs: Paragraph,
    pub pieces: Vec<(Piece, Vec<Mark>)>,
}

pub(crate) enum Piece {
    Text(String),
    Inline(Inline),
}

/// Reads parts and counts what it leaves out.
#[derive(Default)]
pub(crate) struct Parser {
    pub skipped: usize,
}

fn entry<V: Copy>(values: &[(&str, V)], key: &str) -> Option<V> {
    let found = values.iter().find(|(name, _)| *name == key);
    found.map(|(_, value)| *value)
}

impl Parser {
    /// What `read` gives, or nothing and one more left out.
    fn take<T, E>(&mut self, read: Result<T, E>) -> Option<T> {
        if read.is_err() {
            self.skipped += 1;
        }
        read.ok()
    }

    /// A key a thing cannot be read without: absent counts like broken.
    fn needed<'a, V: Plain<'a>, T, E>(
        &mut self,
        values: &[(&str, V)],
        key: &str,
        read: impl FnOnce(V) -> Result<T, E>,
    ) -> Option<T> {
        let read = entry(values, key).and_then(|value| read(value).ok());
        if read.is_none() {
            self.skipped += 1;
        }
        read
    }

    fn id<'a>(&mut self, text: &'a str) -> Option<&'a str> {
        let found = is_id(text).then_some(text);
        self.take(found.ok_or(()))
    }

    pub fn size<'a, V: Plain<'a>>(&mut self, settings: &Entries<'a, V>) -> Option<[u32; 2]> {
        let value = entry(settings, "size").filter(|_| find(SETTINGS_KEYS, "size").is_some())?;
        self.take(slide_size(value))
    }

    pub fn image<'a, V: Plain<'a>>(&mut self, key: &'a str, value: V) -> Option<ImageEntry> {
        self.id(key)?;
        self.take(image_entry(value))
    }

    pub fn page<'a, V: Plain<'a>>(&mut self, raw: &RawPage<'a, V>) -> Option<StoredPage<'a>> {
        let id = self.id(raw.id)?;
        let kind = self.needed(&raw.values, "type", PageType::parse)?;
        let pos = self.needed(&raw.values, "pos", position)?;
        let mut page = StoredPage {
            id,
            kind,
            pos,
            parent: None,
            deleted: false,
            hidden: false,
            hide_parent: false,
            name: None,
            bg: None,
            transition: None,
            colors: None,
            color_map: Vec::new(),
            fonts: None,
            title_style: Vec::new(),
            body_style: Vec::new(),
            other_style: Vec::new(),
            notes: Vec::new(),
            elements: Vec::new(),
        };
        for (key, value) in &raw.values {
            if page_key(kind, key).is_some() {
                let read = page_value(&mut page, key, *value);
                self.take(read);
            }
        }
        if kind == PageType::Slide {
            page.notes = self.body(&raw.notes);
        }
        let elements = raw.elements.iter().filter_map(|raw| self.element(raw));
        page.elements = elements.collect();
        Some(page)
    }

    fn element<'a, V: Plain<'a>>(&mut self, raw: &RawElement<'a, V>) -> Option<StoredElement<'a>> {
        let id = self.id(raw.id)?;
        let kind = self.needed(&raw.values, "kind", Kind::parse)?;
        let pos = self.needed(&raw.values, "pos", position)?;
        let mut element = StoredElement {
            id,
            pos,
            kind,
            deleted: false,
            ph: None,
            group: None,
            name: None,
            alt: None,
            link: None,
            boxed: Boxed::default(),
            ends: None,
            image: None,
            crop: None,
            alpha: None,
            header_row: false,
            levels: Vec::new(),
            body: Vec::new(),
            rows: Vec::new(),
            cols: Vec::new(),
            cells: Vec::new(),
        };
        for (key, value) in &raw.values {
            if let Some(rule) = element_key(kind, key) {
                let read = element_value(&mut element, key, rule.rule, *value);
                self.take(read);
            }
        }
        match kind {
            Kind::Text | Kind::Shape => element.body = self.body(&raw.body),
            Kind::Table => {
                element.rows = raw.rows.iter().filter_map(|t| self.track(t)).collect();
                element.cols = raw.cols.iter().filter_map(|t| self.track(t)).collect();
                element.cells = raw.cells.iter().filter_map(|c| self.cell(c)).collect();
            }
            Kind::Line | Kind::Image => {}
        }
        Some(element)
    }

    fn track<'a, V: Plain<'a>>(&mut self, raw: &RawTrack<'a, V>) -> Option<StoredTrack<'a>> {
        let id = self.id(raw.id)?;
        let pos = self.needed(&raw.values, "pos", position)?;
        let size = self.needed(&raw.values, "size", track_size)?;
        let deleted = entry(&raw.values, "deleted");
        let deleted = deleted.filter(|_| find(TRACK_KEYS, "deleted").is_some());
        let deleted = deleted.is_some_and(|value| self.take(crate::flag(value)).is_some());
        Some(StoredTrack {
            id,
            pos,
            size,
            deleted,
        })
    }

    fn cell<'a, V: Plain<'a>>(&mut self, raw: &RawCell<'a, V>) -> Option<StoredCell<'a>> {
        let (row, col, _) = self.take(split_cell_key(raw.key).ok_or(()))?;
        let mut cell = StoredCell {
            key: raw.key,
            row,
            col,
            ..StoredCell::default()
        };
        for (key, value) in &raw.values {
            if find(CELL_KEYS, key).is_some() {
                let read = cell_value(&mut cell, key, *value);
                self.take(read);
            }
        }
        cell.body = self.body(&raw.body);
        Some(cell)
    }

    fn body<'a, V: Plain<'a>>(&mut self, raw: &RawBody<'a, V>) -> StoredBody {
        let paragraphs = raw.iter().filter(|block| block.name == PARAGRAPH);
        paragraphs
            .map(|block| {
                let mut attrs = Paragraph::default();
                for (name, value) in &block.attrs {
                    if PARAGRAPH_ATTRS.contains(name) {
                        let read = attrs.set(name, *value);
                        self.take(read);
                    }
                }
                let pieces = block.content.iter().filter_map(|piece| self.piece(piece));
                StoredParagraph {
                    attrs,
                    pieces: pieces.collect(),
                }
            })
            .collect()
    }

    fn piece<'a, V: Plain<'a>>(&mut self, raw: &RawPiece<'a, V>) -> Option<(Piece, Vec<Mark>)> {
        match raw {
            RawPiece::Element { name } => {
                Inline::parse(name).map(|inline| (Piece::Inline(inline), Vec::new()))
            }
            RawPiece::Text { text, marks } => {
                let known = marks.iter().filter(|(name, _)| MARKS.contains(name));
                let marks = known
                    .filter_map(|(name, value)| self.take(mark(name, *value)).flatten())
                    .collect();
                (!text.is_empty()).then(|| (Piece::Text((*text).to_owned()), marks))
            }
        }
    }
}

/// Sets the key of a page that its table names.
fn page_value<'a, V: Plain<'a>>(
    page: &mut StoredPage<'a>,
    key: &str,
    value: V,
) -> Result<(), crate::RuleError> {
    match key {
        "parent" => page.parent = Some(id(value)?),
        "deleted" => page.deleted = crate::flag(value)?,
        "hidden" => page.hidden = crate::flag(value)?,
        "hideParent" => page.hide_parent = crate::flag(value)?,
        "name" => page.name = Some(name(value)?.to_owned()),
        "bg" => page.bg = Some(read_fill(value)?),
        "transition" => {
            let found = transition(value)?;
            page.transition = Some((found.kind, found.ms));
        }
        "colors" => page.colors = Some(color_scheme(value)?),
        "colorMap" => page.color_map = color_map(value)?,
        "fonts" => page.fonts = Some(fonts(value)?),
        "titleStyle" => page.title_style = levels(value)?,
        "bodyStyle" => page.body_style = levels(value)?,
        "otherStyle" => page.other_style = levels(value)?,
        // `type` and `pos` are read before, and the shared types come apart from the values.
        _ => {}
    }
    Ok(())
}

/// Sets the key of an element that its table names.
fn element_value<'a, V: Plain<'a>>(
    element: &mut StoredElement<'a>,
    key: &str,
    rule: Rule,
    value: V,
) -> Result<(), crate::RuleError> {
    let boxed = &mut element.boxed;
    match key {
        "deleted" => element.deleted = crate::flag(value)?,
        "ph" => element.ph = Some(placeholder(value)?),
        "group" => element.group = Some(id(value)?.to_owned()),
        "name" => element.name = Some(name(value)?.to_owned()),
        "alt" => element.alt = Some(alt(value)?.to_owned()),
        "link" => element.link = Some(link(value)?),
        "frame" => boxed.frame = Some(frame(value)?),
        "rot" => boxed.rot = Some(rotation(value)?),
        "flip" => boxed.flip = Some(flip(value)?),
        "geom" if rule == Rule::LineName => boxed.geom = Some(line_shape(value)?.to_owned()),
        // A name this crate does not know is kept, and drawn as `rect` (R9).
        "geom" => boxed.geom = Some(crate::value::text(value)?.to_owned()),
        "adjust" => boxed.adjust = Some(adjust(value)?),
        "fill" => boxed.fill = Some(read_fill(value)?),
        "stroke" => boxed.stroke = Some(line(value)?),
        "inset" => boxed.inset = Some(inset(value)?),
        "vAlign" => boxed.v_align = Some(v_align(value)?),
        "fit" => boxed.fit = Some(fit(value)?),
        "ends" => element.ends = Some(ends(value)?),
        "image" => element.image = Some(id(value)?.to_owned()),
        "crop" => element.crop = Some(crop(value)?),
        "alpha" => element.alpha = Some(permille(value)?),
        "headerRow" => element.header_row = crate::flag(value)?,
        "levels" => element.levels = levels(value)?,
        _ => {}
    }
    Ok(())
}

fn cell_value<'a, V: Plain<'a>>(
    cell: &mut StoredCell<'_>,
    key: &str,
    value: V,
) -> Result<(), crate::RuleError> {
    match key {
        "fill" => cell.fill = Some(read_fill(value)?),
        "borderTop" => cell.borders[0] = Some(line(value)?),
        "borderRight" => cell.borders[1] = Some(line(value)?),
        "borderBottom" => cell.borders[2] = Some(line(value)?),
        "borderLeft" => cell.borders[3] = Some(line(value)?),
        "vAlign" => cell.v_align = Some(v_align(value)?),
        "inset" => cell.inset = Some(inset(value)?),
        "spanTo" => {
            let (row, col) = span_to(value)?;
            cell.span_to = Some((row.to_owned(), col.to_owned()));
        }
        _ => {}
    }
    Ok(())
}

/// R12: a picture fill holds what its absent `mode` and `alpha` read as.
fn read_fill<'a>(value: impl Plain<'a>) -> Result<Fill, RuleError> {
    let mut found = fill(value)?;
    if let Fill::Image { mode, alpha, .. } = &mut found {
        mode.get_or_insert(defaults::IMAGE_MODE);
        alpha.get_or_insert(defaults::ALPHA);
    }
    Ok(found)
}
