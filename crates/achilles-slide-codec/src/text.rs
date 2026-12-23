//! A text body: the attributes of a paragraph, the marks of its text and the elements in it.

use crate::color::{Color, color};
use crate::ids::{font, printable};
use crate::limits::{
    MAX_BULLET_UTF16, MAX_FONT_SIZE, MAX_LENGTH, MAX_LEVEL, MAX_LINE_SPACING, MAX_LIST_START,
    MAX_PARAGRAPH_SPACE, MIN_FONT_SIZE, MIN_LINE_SPACING,
};
use crate::paint::{Link, link};
use crate::value::{Plain, RuleError, Shape, boolean, fields, needed, one_of, whole_as};

/// The only element of a text body.
pub const PARAGRAPH: &str = "paragraph";

pub const ALIGNS: [&str; 4] = ["left", "center", "right", "justify"];
pub const LISTS: [&str; 3] = ["none", "bullet", "number"];
pub const NUMBERINGS: [&str; 8] = ["1.", "1)", "a.", "a)", "A.", "A)", "i.", "I."];

/// How text looks, as far as one place says it: a level style, or a paragraph.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TextProps {
    pub size: Option<u32>,
    pub font: Option<String>,
    pub color: Option<Color>,
    pub bold: Option<bool>,
    pub italic: Option<bool>,
    pub underline: Option<bool>,
    pub strike: Option<bool>,
    pub align: Option<&'static str>,
    pub list: Option<&'static str>,
    pub bullet: Option<String>,
    pub numbering: Option<&'static str>,
    pub indent: Option<u32>,
    pub hanging: Option<u32>,
    pub line_spacing: Option<u32>,
    pub space_before: Option<u32>,
    pub space_after: Option<u32>,
}

impl TextProps {
    /// Sets one key of a level style.
    pub fn set<'a>(&mut self, key: &str, value: impl Plain<'a>) -> Result<(), RuleError> {
        match key {
            "size" => self.size = Some(font_size(value)?),
            "font" => self.font = Some(font(value)?.to_owned()),
            "color" => self.color = Some(color(value)?),
            "bold" => self.bold = Some(boolean(value)?),
            "italic" => self.italic = Some(boolean(value)?),
            "underline" => self.underline = Some(boolean(value)?),
            "strike" => self.strike = Some(boolean(value)?),
            _ => self.set_paragraph(key, value)?,
        }
        Ok(())
    }

    /// The keys a level style shares with a paragraph.
    fn set_paragraph<'a>(&mut self, key: &str, value: impl Plain<'a>) -> Result<(), RuleError> {
        match key {
            "align" => self.align = Some(one_of(value, &ALIGNS)?),
            "list" => self.list = Some(one_of(value, &LISTS)?),
            "bullet" => self.bullet = Some(printable(value, MAX_BULLET_UTF16)?.to_owned()),
            "numbering" => self.numbering = Some(one_of(value, &NUMBERINGS)?),
            "indent" => self.indent = Some(whole_as(value, 0, MAX_LENGTH)?),
            "hanging" => self.hanging = Some(whole_as(value, 0, MAX_LENGTH)?),
            "lineSpacing" => {
                let spacing = whole_as(value, MIN_LINE_SPACING, MAX_LINE_SPACING)?;
                self.line_spacing = Some(spacing);
            }
            "spaceBefore" => self.space_before = Some(whole_as(value, 0, MAX_PARAGRAPH_SPACE)?),
            "spaceAfter" => self.space_after = Some(whole_as(value, 0, MAX_PARAGRAPH_SPACE)?),
            _ => return Err(RuleError::Invalid),
        }
        Ok(())
    }
}

fn font_size<'a>(value: impl Plain<'a>) -> Result<u32, RuleError> {
    whole_as(value, MIN_FONT_SIZE, MAX_FONT_SIZE)
}

/// The attributes of one paragraph.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Paragraph {
    pub level: Option<u8>,
    pub start: Option<u16>,
    /// The attributes it shares with a level style. It never has a font, a colour or a toggle.
    pub props: TextProps,
}

impl Paragraph {
    /// Sets one attribute. `null` means that it is absent.
    pub fn set<'a>(&mut self, name: &str, value: impl Plain<'a>) -> Result<(), RuleError> {
        let present = value.shape() != Shape::Null;
        match name {
            "level" if present => self.level = Some(whole_as(value, 0, MAX_LEVEL)?),
            "start" if present => self.start = Some(whole_as(value, 1, MAX_LIST_START)?),
            "level" => self.level = None,
            "start" => self.start = None,
            _ if present => self.props.set_paragraph(name, value)?,
            "align" => self.props.align = None,
            "list" => self.props.list = None,
            "bullet" => self.props.bullet = None,
            "numbering" => self.props.numbering = None,
            "indent" => self.props.indent = None,
            "hanging" => self.props.hanging = None,
            "lineSpacing" => self.props.line_spacing = None,
            "spaceBefore" => self.props.space_before = None,
            "spaceAfter" => self.props.space_after = None,
            _ => return Err(RuleError::Invalid),
        }
        Ok(())
    }
}

/// A format of a piece of text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mark {
    /// `false` is `{"off": true}`: against a level style that sets it.
    Bold(bool),
    Italic(bool),
    Underline(bool),
    Strike(bool),
    Link(Link),
    Color(Color),
    Size(u32),
    Font(String),
}

/// The mark `name` with `value`. `null` ends a mark and gives none.
pub fn mark<'a, V: Plain<'a>>(name: &str, value: V) -> Result<Option<Mark>, RuleError> {
    let toggle: Option<fn(bool) -> Mark> = match name {
        "bold" => Some(Mark::Bold),
        "italic" => Some(Mark::Italic),
        "underline" => Some(Mark::Underline),
        "strike" => Some(Mark::Strike),
        "link" | "color" | "size" | "font" => None,
        _ => return Err(RuleError::Invalid),
    };
    if value.shape() == Shape::Null {
        return Ok(None);
    }
    if let Some(toggle) = toggle {
        let [off] = fields(value, ["off"])?;
        let off = off.map(boolean).transpose()?.unwrap_or(false);
        return Ok(Some(toggle(!off)));
    }
    if name == "link" {
        return Ok(Some(Mark::Link(link(value)?)));
    }
    let [inner] = fields(value, ["value"])?;
    let inner = needed(inner)?;
    Ok(Some(match name {
        "color" => Mark::Color(color(inner)?),
        "size" => Mark::Size(font_size(inner)?),
        _ => Mark::Font(font(inner)?.to_owned()),
    }))
}

/// The elements a paragraph holds beside text. Neither has attributes or content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Inline {
    HardBreak,
    SlideNumber,
}

impl Inline {
    /// The element with this name.
    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "hardBreak" => Some(Self::HardBreak),
            "slideNumber" => Some(Self::SlideNumber),
            _ => None,
        }
    }
}
