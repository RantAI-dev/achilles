//! Which key stands on which page type and element kind, whether it must, whether it ever changes,
//! and its rule. There is no key outside these tables.

use crate::color::{color_map, color_scheme, fonts};
use crate::frame::{crop, flip, frame, inset, rotation, slide_size, track_size};
use crate::ids::{alt, id, name, position};
use crate::levels::levels;
use crate::paint::{fill, line, link};
use crate::props::{adjust, ends, fit, permille, placeholder, span_to, transition, v_align};
use crate::shapes::{line_shape, shape};
use crate::value::{Plain, RuleError, flag, one_of};

/// The `type` of a page.
pub const PAGE_TYPES: [&str; 3] = ["slide", "layout", "master"];
/// The `kind` of an element.
pub const KINDS: [&str; 5] = ["text", "shape", "line", "image", "table"];

/// The roots of a document.
pub const ROOTS: [&str; 3] = ["settings", "images", "pages"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageType {
    Slide,
    Layout,
    Master,
}

impl PageType {
    /// The `type` of a page.
    pub fn parse<'a>(value: impl Plain<'a>) -> Result<Self, RuleError> {
        Ok(match one_of(value, &PAGE_TYPES)? {
            "slide" => Self::Slide,
            "layout" => Self::Layout,
            _ => Self::Master,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Text,
    Shape,
    Line,
    Image,
    Table,
}

impl Kind {
    /// The `kind` of an element.
    pub fn parse<'a>(value: impl Plain<'a>) -> Result<Self, RuleError> {
        Ok(match one_of(value, &KINDS)? {
            "text" => Self::Text,
            "shape" => Self::Shape,
            "line" => Self::Line,
            "image" => Self::Image,
            _ => Self::Table,
        })
    }
}

/// Whether the update that makes a thing must give it the key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Presence {
    Optional,
    Required,
    /// An element with `ph` may take the key from its layout instead.
    RequiredWithoutPlaceholder,
}

/// When a key may be deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Removal {
    Never,
    /// Only on an element with `ph`.
    OnPlaceholder,
    Free,
}

/// What stands at a key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rule {
    Flag,
    PageType,
    Kind,
    Position,
    Id,
    Name,
    Alt,
    Fill,
    Line,
    Link,
    Transition,
    ColorScheme,
    ColorMap,
    Fonts,
    Levels,
    Placeholder,
    Frame,
    Rotation,
    Flip,
    ShapeName,
    LineName,
    Adjust,
    Ends,
    Crop,
    Permille,
    Inset,
    VAlign,
    Fit,
    SpanTo,
    TrackSize,
    SlideSize,
    /// A shared Map, never a plain value.
    SharedMap,
    /// A shared XmlFragment, never a plain value.
    TextBody,
}

impl Rule {
    /// Whether a plain value may stand here. A shared type is no plain value, so none may.
    pub fn check<'a>(self, value: impl Plain<'a>) -> Result<(), RuleError> {
        match self {
            Self::Flag => flag(value).map(drop),
            Self::PageType => PageType::parse(value).map(drop),
            Self::Kind => Kind::parse(value).map(drop),
            Self::Position => position(value).map(drop),
            Self::Id => id(value).map(drop),
            Self::Name => name(value).map(drop),
            Self::Alt => alt(value).map(drop),
            Self::Fill => fill(value).map(drop),
            Self::Line => line(value).map(drop),
            Self::Link => link(value).map(drop),
            Self::Transition => transition(value).map(drop),
            Self::ColorScheme => color_scheme(value).map(drop),
            Self::ColorMap => color_map(value).map(drop),
            Self::Fonts => fonts(value).map(drop),
            Self::Levels => levels(value).map(drop),
            Self::Placeholder => placeholder(value).map(drop),
            Self::Frame => frame(value).map(drop),
            Self::Rotation => rotation(value).map(drop),
            Self::Flip => flip(value).map(drop),
            Self::ShapeName => shape(value).map(drop),
            Self::LineName => line_shape(value).map(drop),
            Self::Adjust => adjust(value).map(drop),
            Self::Ends => ends(value).map(drop),
            Self::Crop => crop(value).map(drop),
            Self::Permille => permille(value).map(drop),
            Self::Inset => inset(value).map(drop),
            Self::VAlign => v_align(value).map(drop),
            Self::Fit => fit(value).map(drop),
            Self::SpanTo => span_to(value).map(drop),
            Self::TrackSize => track_size(value).map(drop),
            Self::SlideSize => slide_size(value).map(drop),
            Self::SharedMap | Self::TextBody => Err(RuleError::Invalid),
        }
    }
}

/// One key of one kind of thing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyRule {
    pub name: &'static str,
    pub presence: Presence,
    /// Written when the thing is made and never again.
    pub fixed: bool,
    pub rule: Rule,
}

impl KeyRule {
    const fn new(name: &'static str, rule: Rule) -> Self {
        Self {
            name,
            presence: Presence::Optional,
            fixed: false,
            rule,
        }
    }

    const fn required(mut self) -> Self {
        self.presence = Presence::Required;
        self
    }

    const fn required_without_placeholder(mut self) -> Self {
        self.presence = Presence::RequiredWithoutPlaceholder;
        self
    }

    const fn fixed(mut self) -> Self {
        self.fixed = true;
        self
    }

    /// Whether the thing must have the key. `placeholder` says that it is an element with `ph`.
    #[must_use]
    pub fn is_required(&self, placeholder: bool) -> bool {
        match self.presence {
            Presence::Optional => false,
            Presence::Required => true,
            Presence::RequiredWithoutPlaceholder => !placeholder,
        }
    }

    #[must_use]
    pub fn removal(&self) -> Removal {
        match self.presence {
            _ if self.fixed => Removal::Never,
            Presence::Required => Removal::Never,
            Presence::RequiredWithoutPlaceholder => Removal::OnPlaceholder,
            Presence::Optional => Removal::Free,
        }
    }

    /// Checks a plain value for this key.
    pub fn check<'a>(&self, value: impl Plain<'a>) -> Result<(), RuleError> {
        self.rule.check(value)
    }
}

/// The key `name` of a table.
#[must_use]
pub fn find<'t>(table: &'t [KeyRule], name: &str) -> Option<&'t KeyRule> {
    table.iter().find(|key| key.name == name)
}

/// A key and the page types or element kinds it stands on.
struct On<T: 'static> {
    on: &'static [T],
    key: KeyRule,
}

const fn on<T>(on: &'static [T], key: KeyRule) -> On<T> {
    On { on, key }
}

use Kind::{Image, Shape, Table, Text};
use PageType::{Layout, Master, Slide};

const PAGES: &[PageType] = &[Slide, Layout, Master];
const ELEMENTS: &[Kind] = &[Text, Shape, Kind::Line, Image, Table];
const BOXES: &[Kind] = &[Text, Shape, Image, Table];
const TURNS: &[Kind] = &[Text, Shape, Kind::Line, Image];
const WORDS: &[Kind] = &[Text, Shape];

#[rustfmt::skip]
static PAGE_KEYS: [On<PageType>; 17] = [
    on(PAGES, KeyRule::new("type", Rule::PageType).required().fixed()),
    on(PAGES, KeyRule::new("pos", Rule::Position).required()),
    on(&[Slide, Layout], KeyRule::new("parent", Rule::Id).required()),
    on(PAGES, KeyRule::new("deleted", Rule::Flag)),
    on(&[Slide], KeyRule::new("hidden", Rule::Flag)),
    on(&[Slide, Layout], KeyRule::new("hideParent", Rule::Flag)),
    on(PAGES, KeyRule::new("name", Rule::Name)),
    on(PAGES, KeyRule::new("bg", Rule::Fill)),
    on(&[Slide], KeyRule::new("transition", Rule::Transition)),
    on(&[Master], KeyRule::new("colors", Rule::ColorScheme).required()),
    on(PAGES, KeyRule::new("colorMap", Rule::ColorMap)),
    on(&[Master], KeyRule::new("fonts", Rule::Fonts).required()),
    on(&[Master], KeyRule::new("titleStyle", Rule::Levels)),
    on(&[Master], KeyRule::new("bodyStyle", Rule::Levels)),
    on(&[Master], KeyRule::new("otherStyle", Rule::Levels)),
    on(&[Slide], KeyRule::new("notes", Rule::TextBody).required().fixed()),
    on(PAGES, KeyRule::new("elements", Rule::SharedMap).required().fixed()),
];

#[rustfmt::skip]
static ELEMENT_KEYS: [On<Kind>; 30] = [
    on(ELEMENTS, KeyRule::new("kind", Rule::Kind).required().fixed()),
    on(BOXES, KeyRule::new("ph", Rule::Placeholder).fixed()),
    on(ELEMENTS, KeyRule::new("pos", Rule::Position).required()),
    on(ELEMENTS, KeyRule::new("deleted", Rule::Flag)),
    on(ELEMENTS, KeyRule::new("frame", Rule::Frame).required_without_placeholder()),
    on(TURNS, KeyRule::new("rot", Rule::Rotation)),
    on(TURNS, KeyRule::new("flip", Rule::Flip)),
    on(ELEMENTS, KeyRule::new("group", Rule::Id)),
    on(ELEMENTS, KeyRule::new("name", Rule::Name)),
    on(ELEMENTS, KeyRule::new("alt", Rule::Alt)),
    on(&[Text, Shape, Image], KeyRule::new("link", Rule::Link)),
    on(&[Text, Shape, Table], KeyRule::new("fill", Rule::Fill)),
    on(TURNS, KeyRule::new("stroke", Rule::Line)),
    on(&[Shape], KeyRule::new("geom", Rule::ShapeName).required()),
    on(&[Kind::Line], KeyRule::new("geom", Rule::LineName)),
    on(&[Image], KeyRule::new("geom", Rule::ShapeName)),
    on(&[Shape, Kind::Line, Image], KeyRule::new("adjust", Rule::Adjust)),
    on(&[Kind::Line], KeyRule::new("ends", Rule::Ends)),
    on(&[Image], KeyRule::new("image", Rule::Id).required_without_placeholder()),
    on(&[Image], KeyRule::new("crop", Rule::Crop)),
    on(&[Image], KeyRule::new("alpha", Rule::Permille)),
    on(WORDS, KeyRule::new("inset", Rule::Inset)),
    on(WORDS, KeyRule::new("vAlign", Rule::VAlign)),
    on(WORDS, KeyRule::new("fit", Rule::Fit)),
    on(WORDS, KeyRule::new("levels", Rule::Levels)),
    on(WORDS, KeyRule::new("body", Rule::TextBody).required().fixed()),
    on(&[Table], KeyRule::new("headerRow", Rule::Flag)),
    on(&[Table], KeyRule::new("rows", Rule::SharedMap).required().fixed()),
    on(&[Table], KeyRule::new("cols", Rule::SharedMap).required().fixed()),
    on(&[Table], KeyRule::new("cells", Rule::SharedMap).required().fixed()),
];

/// The keys of a row and of a column.
pub const TRACK_KEYS: &[KeyRule] = &[
    KeyRule::new("pos", Rule::Position).required(),
    KeyRule::new("size", Rule::TrackSize).required(),
    KeyRule::new("deleted", Rule::Flag),
];

/// The keys of a cell.
pub const CELL_KEYS: &[KeyRule] = &[
    KeyRule::new("body", Rule::TextBody).required().fixed(),
    KeyRule::new("fill", Rule::Fill),
    KeyRule::new("vAlign", Rule::VAlign),
    KeyRule::new("inset", Rule::Inset),
    KeyRule::new("spanTo", Rule::SpanTo),
    KeyRule::new("borderTop", Rule::Line),
    KeyRule::new("borderRight", Rule::Line),
    KeyRule::new("borderBottom", Rule::Line),
    KeyRule::new("borderLeft", Rule::Line),
];

/// The keys of `settings`.
pub const SETTINGS_KEYS: &[KeyRule] = &[KeyRule::new("size", Rule::SlideSize)];

/// The keys of a page of this type.
pub fn page_keys(page: PageType) -> impl Iterator<Item = &'static KeyRule> {
    let entries = PAGE_KEYS
        .iter()
        .filter(move |entry| entry.on.contains(&page));
    entries.map(|entry| &entry.key)
}

/// The keys of an element of this kind.
pub fn element_keys(kind: Kind) -> impl Iterator<Item = &'static KeyRule> {
    let entries = ELEMENT_KEYS
        .iter()
        .filter(move |entry| entry.on.contains(&kind));
    entries.map(|entry| &entry.key)
}

#[must_use]
pub fn page_key(page: PageType, name: &str) -> Option<&'static KeyRule> {
    page_keys(page).find(|key| key.name == name)
}

#[must_use]
pub fn element_key(kind: Kind, name: &str) -> Option<&'static KeyRule> {
    element_keys(kind).find(|key| key.name == name)
}
