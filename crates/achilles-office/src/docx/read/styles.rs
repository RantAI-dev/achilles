//! `word/styles.xml`: what a style means for a block and what it says about its runs.

use std::collections::HashMap;
use std::rc::Rc;

use crate::docx::read::xml::Xml;
use crate::error::OfficeError;

const MAX_STYLES: usize = 10_000;
/// The longest chain of `basedOn` that is followed.
const MAX_CHAIN: usize = 32;

/// What `w:rPr` says about the marks of a run. `None` says nothing.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct RunLook {
    pub bold: Option<bool>,
    pub italic: Option<bool>,
    pub strike: Option<bool>,
    pub double_strike: Option<bool>,
    pub underline: Option<bool>,
    pub hidden: Option<bool>,
}

impl RunLook {
    pub(super) fn of(properties: Option<&Xml>) -> Self {
        let Some(properties) = properties else {
            return Self::default();
        };
        Self {
            bold: properties.flag("b"),
            italic: properties.flag("i"),
            strike: properties.flag("strike"),
            double_strike: properties.flag("dstrike"),
            underline: properties
                .child("u")
                .map(|u| !matches!(u.attr("val"), Some("none"))),
            hidden: properties.flag("vanish"),
        }
    }

    /// `self`, and what it does not say from `base`.
    fn over(self, base: Self) -> Self {
        Self {
            bold: self.bold.or(base.bold),
            italic: self.italic.or(base.italic),
            strike: self.strike.or(base.strike),
            double_strike: self.double_strike.or(base.double_strike),
            underline: self.underline.or(base.underline),
            hidden: self.hidden.or(base.hidden),
        }
    }
}

/// What `w:pPr` says that the reader uses. `None` says nothing.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct ParagraphLook {
    pub outline: Option<i64>,
    pub num_id: Option<i64>,
    pub level: Option<i64>,
    /// The left indent in twentieths of a point.
    pub indent: Option<i64>,
}

impl ParagraphLook {
    pub(super) fn of(properties: Option<&Xml>) -> Self {
        let Some(properties) = properties else {
            return Self::default();
        };
        let list = properties.child("numPr");
        Self {
            outline: properties.val_int("outlineLvl"),
            num_id: list.and_then(|list| list.val_int("numId")),
            level: list.and_then(|list| list.val_int("ilvl")),
            indent: properties
                .child("ind")
                .and_then(|ind| ind.int("left").or_else(|| ind.int("start"))),
        }
    }

    pub(super) fn over(self, base: Self) -> Self {
        Self {
            outline: self.outline.or(base.outline),
            num_id: self.num_id.or(base.num_id),
            level: self.level.or(base.level),
            indent: self.indent.or(base.indent),
        }
    }
}

/// The block a paragraph of a style is.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Role {
    #[default]
    Text,
    Heading(u8),
    Quote,
    Code,
    /// The empty paragraph that keeps two blocks apart.
    Separator,
    TableHeading,
}

/// What a character style stands for.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum CharRole {
    #[default]
    Look,
    Code,
    /// The style of links: its colour and line are how a link looks, not marks of its text.
    Link,
}

/// A style with everything its chain gives it.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Style {
    pub run: RunLook,
    pub paragraph: ParagraphLook,
    pub role: Role,
    pub char_role: CharRole,
}

struct Written {
    name: String,
    based_on: Option<String>,
    run: RunLook,
    paragraph: ParagraphLook,
}

#[derive(Default)]
pub(super) struct Styles {
    written: HashMap<String, Written>,
    resolved: HashMap<String, Rc<Style>>,
    /// `docDefaults`.
    pub run_default: RunLook,
    pub paragraph_default: ParagraphLook,
    /// The style of a paragraph that names none.
    default_paragraph: Option<String>,
}

/// A name as it compares: built-in names are written in either case, and a style id is the name
/// without its blanks.
fn folded(name: &str) -> String {
    name.chars()
        .filter(|ch| !ch.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect()
}

fn role_of(name: &str) -> Role {
    match name {
        "title" => Role::Heading(1),
        "quote" | "intensequote" => Role::Quote,
        "code" | "htmlpreformatted" | "sourcecode" => Role::Code,
        "blockseparator" => Role::Separator,
        "tableheading" => Role::TableHeading,
        _ => match name
            .strip_prefix("heading")
            .and_then(|level| level.parse::<u8>().ok())
        {
            Some(level @ 1..=9) => Role::Heading(level.min(6)),
            _ => Role::Text,
        },
    }
}

fn char_role_of(name: &str) -> CharRole {
    match name {
        "inlinecode" | "htmlcode" => CharRole::Code,
        "hyperlink" | "followedhyperlink" => CharRole::Link,
        _ => CharRole::Look,
    }
}

impl Styles {
    pub(super) fn read(root: &Xml) -> Result<Self, OfficeError> {
        let mut styles = Self::default();
        if let Some(defaults) = root.child("docDefaults") {
            let run = defaults.child("rPrDefault").and_then(|of| of.child("rPr"));
            let paragraph = defaults.child("pPrDefault").and_then(|of| of.child("pPr"));
            styles.run_default = RunLook::of(run);
            styles.paragraph_default = ParagraphLook::of(paragraph);
        }
        for style in root.all("style") {
            if styles.written.len() >= MAX_STYLES {
                return Err(OfficeError::PayloadTooLarge);
            }
            let Some(id) = style.attr("styleId") else {
                continue;
            };
            let kind = style.attr("type").unwrap_or("paragraph");
            if kind == "paragraph" && matches!(style.attr("default"), Some("1" | "true" | "on")) {
                styles.default_paragraph = Some(id.to_owned());
            }
            let written = Written {
                name: folded(style.val("name").unwrap_or(id)),
                based_on: style.val("basedOn").map(str::to_owned),
                run: RunLook::of(style.child("rPr")),
                paragraph: ParagraphLook::of(style.child("pPr")),
            };
            styles.written.insert(id.to_owned(), written);
        }
        Ok(styles)
    }

    /// The style `id`, resolved once. A style that is not defined is known by its id alone.
    pub(super) fn get(&mut self, id: &str) -> Rc<Style> {
        if let Some(style) = self.resolved.get(id) {
            return Rc::clone(style);
        }
        let style = Rc::new(self.resolve(id));
        self.resolved.insert(id.to_owned(), Rc::clone(&style));
        style
    }

    pub(super) fn paragraph_style(&mut self, id: Option<&str>) -> Rc<Style> {
        let id = match id {
            Some(id) => id.to_owned(),
            None => match &self.default_paragraph {
                Some(id) => id.clone(),
                None => return Rc::default(),
            },
        };
        self.get(&id)
    }

    fn resolve(&self, id: &str) -> Style {
        let own = self.written.get(id);
        let name = own.map_or_else(|| folded(id), |style| style.name.clone());
        let mut run = RunLook::default();
        let mut paragraph = ParagraphLook::default();
        let mut seen: Vec<&str> = Vec::new();
        let mut next = Some(id);
        while let Some(id) = next {
            if seen.len() >= MAX_CHAIN || seen.contains(&id) {
                break;
            }
            seen.push(id);
            let Some(style) = self.written.get(id) else {
                break;
            };
            run = run.over(style.run);
            paragraph = paragraph.over(style.paragraph);
            next = style.based_on.as_deref();
        }
        let mut role = role_of(&name);
        // A style with an outline level is a heading, whatever it is called.
        if role == Role::Text
            && let Some(level @ 0..=8) = paragraph.outline
        {
            role = Role::Heading(heading_of_outline(level));
        }
        Style {
            run,
            paragraph,
            role,
            char_role: char_role_of(&name),
        }
    }
}

/// The heading level of an outline level from 0 to 8.
pub(super) fn heading_of_outline(level: i64) -> u8 {
    u8::try_from(level.clamp(0, 5)).map_or(1, |level| level + 1)
}

/// `b`, `i`, `strike` and `vanish` toggle: what the paragraph style and the character style say
/// cancel each other, a default stays true, and the run's own word is final.
pub(super) fn toggle(
    default: Option<bool>,
    paragraph: Option<bool>,
    character: Option<bool>,
    direct: Option<bool>,
) -> bool {
    match direct {
        Some(direct) => direct,
        None if default == Some(true) => true,
        None => paragraph.unwrap_or(false) ^ character.unwrap_or(false),
    }
}
