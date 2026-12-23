//! The structure a slides document is made of (docs/slides.md), and what a room keeps of it. The
//! keys and their rules are the tables of achilles-slide-codec; here are only the places.

use std::collections::{BTreeMap, HashSet};

use achilles_crdt::{RootKind, Wid, WireTypeRef};
use achilles_slide_codec::keys::{
    CELL_KEYS, KeyRule, Kind, PageType, ROOTS, TRACK_KEYS, element_key, element_keys, find,
    page_key, page_keys,
};

pub(crate) const SETTINGS: &str = ROOTS[0];
pub(crate) const IMAGES: &str = ROOTS[1];
pub(crate) const PAGES: &str = ROOTS[2];

pub(crate) const DECLARED: [(&str, RootKind); 3] = [
    (SETTINGS, RootKind::Map),
    (IMAGES, RootKind::Map),
    (PAGES, RootKind::Map),
];

pub(crate) const MAP_TYPE: WireTypeRef = WireTypeRef::Other(1);
pub(crate) const FRAGMENT_TYPE: WireTypeRef = WireTypeRef::Other(4);

/// One item of the document that something sits in, or that is never deleted. The id it names is
/// the thing whose counts it belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Node {
    Page(PageType),
    Elements {
        page: Wid,
    },
    Element {
        kind: Kind,
        /// Whether it has `ph`.
        placeholder: bool,
        page: Wid,
    },
    Rows {
        table: Wid,
    },
    Cols {
        table: Wid,
    },
    /// A row or a column.
    Track {
        axis: Wid,
    },
    Cells {
        table: Wid,
    },
    Cell {
        table: Wid,
    },
    /// The notes of a page, or the text of an element or a cell.
    Body {
        owner: Wid,
    },
    Paragraph {
        body: Wid,
    },
    Text {
        paragraph: Wid,
    },
    /// `hardBreak` or `slideNumber`.
    Inline {
        paragraph: Wid,
    },
    /// The value of a key that is written once.
    Fixed,
    /// An entry of `images`.
    Image,
}

impl Node {
    /// Whether it may be deleted. Everything else never is.
    pub(crate) fn removable(self) -> bool {
        matches!(
            self,
            Self::Paragraph { .. } | Self::Text { .. } | Self::Inline { .. }
        )
    }

    /// The key `name` of a page, element, row, column or cell.
    pub(crate) fn key(self, name: &str) -> Option<&'static KeyRule> {
        match self {
            Self::Page(page) => page_key(page, name),
            Self::Element { kind, .. } => element_key(kind, name),
            Self::Track { .. } => find(TRACK_KEYS, name),
            Self::Cell { .. } => find(CELL_KEYS, name),
            _ => None,
        }
    }

    /// The keys it must have. Empty for what has no keys of its own.
    pub(crate) fn required_keys(self) -> impl Iterator<Item = &'static str> {
        let keys: Vec<&'static KeyRule> = match self {
            Self::Page(page) => page_keys(page).collect(),
            Self::Element { kind, .. } => element_keys(kind).collect(),
            Self::Track { .. } => TRACK_KEYS.iter().collect(),
            Self::Cell { .. } => CELL_KEYS.iter().collect(),
            _ => Vec::new(),
        };
        let placeholder = matches!(
            self,
            Self::Element {
                placeholder: true,
                ..
            }
        );
        keys.into_iter()
            .filter(move |key| key.is_required(placeholder))
            .map(|key| key.name)
    }
}

/// The map a key names a thing in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Keys {
    Pages,
    Images,
    /// An `elements`, `rows`, `cols` or `cells` Map.
    Of(Wid),
}

/// The structure of a document, or what one update adds to it.
#[derive(Debug, Default)]
pub(crate) struct Structure {
    /// In id order, so a delete range is checked with one lookup.
    pub(crate) kept: BTreeMap<Wid, Node>,
    /// Paragraphs, texts and inline elements.
    pub(crate) removable: BTreeMap<Wid, Node>,
    /// The keys in use in each map of things. None is ever freed.
    pub(crate) keys: HashSet<(Keys, Box<str>)>,
}

impl Structure {
    pub(crate) fn node(&self, id: Wid) -> Option<Node> {
        self.kept
            .get(&id)
            .or_else(|| self.removable.get(&id))
            .copied()
    }

    pub(crate) fn insert(&mut self, id: Wid, node: Node) {
        if node.removable() {
            self.removable.insert(id, node);
        } else {
            self.kept.insert(id, node);
        }
    }
}
