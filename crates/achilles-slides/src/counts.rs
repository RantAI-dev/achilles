//! The counts the limits are about, kept by difference: only the things and paragraphs an update
//! made, changed or deleted are read.

use std::collections::hash_map::Entry;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use achilles_crdt::{HandlerViolation, Wid};
use achilles_slide_codec::keys::PageType;
use achilles_slide_codec::limits::{
    MAX_BODY_PARAGRAPHS, MAX_BODY_UTF16, MAX_COLS, MAX_DECK_CELLS, MAX_ELEMENTS, MAX_IMAGES,
    MAX_LAYOUTS, MAX_LIVE_COLS, MAX_LIVE_PAGE_ELEMENTS, MAX_LIVE_ROWS, MAX_LIVE_SLIDES,
    MAX_MASTERS, MAX_PAGES, MAX_ROWS, MAX_TABLE_CELLS,
};
use yrs::branch::BranchID;
use yrs::{Map, MapRef, ReadTxn, Text, XmlTextRef};

use crate::schema::{Keys, Node, Structure};
use crate::test_support::count_steps;

/// The key whose presence takes a page, element, row or column out of the deck.
const DELETED: &str = "deleted";

/// One number that has a limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum Count {
    LiveSlides,
    Pages,
    Masters,
    Layouts,
    Elements,
    Images,
    DeckCells,
    /// The elements not deleted of a page.
    PageElements(Wid),
    /// The rows of a table, by its `rows` Map.
    Rows(Wid),
    Cols(Wid),
    LiveRows(Wid),
    LiveCols(Wid),
    /// The cells of a table, by the table.
    TableCells(Wid),
    /// The paragraphs of a body.
    Paragraphs(Wid),
    /// The UTF-16 units of the text of a body.
    Units(Wid),
}

impl Count {
    fn limit(self) -> (usize, HandlerViolation) {
        use HandlerViolation::{TableTooLarge, TextTooLong, TooManyNodes, TooManyTopLevelBlocks};
        match self {
            Self::LiveSlides => (MAX_LIVE_SLIDES, TooManyNodes),
            Self::Pages => (MAX_PAGES, TooManyNodes),
            Self::Masters => (MAX_MASTERS, TooManyNodes),
            Self::Layouts => (MAX_LAYOUTS, TooManyNodes),
            Self::Elements => (MAX_ELEMENTS, TooManyNodes),
            Self::Images => (MAX_IMAGES, TooManyNodes),
            Self::DeckCells => (MAX_DECK_CELLS, TooManyNodes),
            Self::PageElements(_) => (MAX_LIVE_PAGE_ELEMENTS, TooManyNodes),
            Self::Rows(_) => (MAX_ROWS, TableTooLarge),
            Self::Cols(_) => (MAX_COLS, TableTooLarge),
            Self::LiveRows(_) => (MAX_LIVE_ROWS, TableTooLarge),
            Self::LiveCols(_) => (MAX_LIVE_COLS, TableTooLarge),
            Self::TableCells(_) => (MAX_TABLE_CELLS, TableTooLarge),
            Self::Paragraphs(_) => (MAX_BODY_PARAGRAPHS, TooManyTopLevelBlocks),
            Self::Units(_) => (MAX_BODY_UTF16, TextTooLong),
        }
    }
}

/// The counts of a document.
#[derive(Debug, Default)]
pub(crate) struct Counts {
    totals: HashMap<Count, usize>,
    /// The slides, elements, rows and columns that are counted as not deleted.
    live: HashSet<Wid>,
    /// Each paragraph with its body and the units of its pieces.
    paragraphs: HashMap<Wid, (Wid, usize)>,
    /// Each text and inline element with its paragraph and its units.
    pieces: HashMap<Wid, (Wid, usize)>,
}

/// What one apply made and changed.
#[derive(Debug, Default)]
pub(crate) struct Touched {
    /// The things it made that are never deleted.
    made: Vec<Node>,
    /// The entries of `images` it made.
    images: usize,
    /// The ids of what it made, and of the maps, texts and paragraphs it changed.
    pub(crate) changed: BTreeSet<Wid>,
}

impl Touched {
    /// What `added` holds. The caller adds what was changed.
    pub(crate) fn new(added: &Structure) -> Self {
        let images = added.keys.iter().filter(|(map, _)| *map == Keys::Images);
        Self {
            made: added.kept.values().copied().collect(),
            images: images.count(),
            changed: added
                .kept
                .keys()
                .chain(added.removable.keys())
                .copied()
                .collect(),
        }
    }
}

/// The totals a change moved, with what each was before it, in the order of [`Count`]: of the
/// limits one change passes, the first of them refuses it.
#[derive(Default)]
struct Moved(BTreeMap<Count, usize>);

impl Counts {
    /// The units of a paragraph, or 0 for a paragraph that is not counted.
    pub(crate) fn units(&self, paragraph: Wid) -> usize {
        self.paragraphs.get(&paragraph).map_or(0, |held| held.1)
    }

    /// Every count above 0, sorted.
    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn rendered(&self) -> Vec<String> {
        let totals = self.totals.iter().filter(|(_, total)| **total > 0);
        let mut lines: Vec<String> = totals.map(|total| format!("total {total:?}")).collect();
        lines.extend(self.live.iter().map(|id| format!("live {id:?}")));
        let paragraphs = self.paragraphs.iter();
        lines.extend(paragraphs.map(|held| format!("paragraph {held:?}")));
        lines.extend(self.pieces.iter().map(|held| format!("piece {held:?}")));
        lines.sort();
        lines
    }

    fn add(&mut self, moved: &mut Moved, count: Count, more: usize, less: usize) {
        if more == less {
            return;
        }
        let total = self.totals.entry(count).or_default();
        moved.0.entry(count).or_insert(*total);
        *total = total.saturating_add(more).saturating_sub(less);
    }

    /// Counts one change of the document and says which limit it passed. Every count is brought up
    /// to date either way. `gone` is the paragraphs, texts and inline elements it deleted.
    pub(crate) fn apply(
        &mut self,
        txn: &impl ReadTxn,
        structure: &Structure,
        touched: &Touched,
        gone: &[Wid],
    ) -> Result<(), HandlerViolation> {
        let mut moved = Moved::default();
        self.take_off(&mut moved, gone);
        self.stored(&mut moved, structure, touched);
        // Read after every new paragraph is counted, whatever the order of their ids.
        let mut pieces = Vec::new();
        for &id in &touched.changed {
            match structure.node(id) {
                Some(Node::Page(PageType::Slide)) => {
                    self.liveness(&mut moved, txn, id, Count::LiveSlides);
                }
                Some(Node::Element { page, .. }) => {
                    self.liveness(&mut moved, txn, id, Count::PageElements(page));
                }
                Some(Node::Track { axis }) => match structure.node(axis) {
                    Some(Node::Rows { .. }) => {
                        self.liveness(&mut moved, txn, id, Count::LiveRows(axis));
                    }
                    Some(Node::Cols { .. }) => {
                        self.liveness(&mut moved, txn, id, Count::LiveCols(axis));
                    }
                    _ => {}
                },
                Some(Node::Paragraph { body }) => self.paragraph(&mut moved, id, body),
                Some(Node::Text { paragraph }) => pieces.push((id, paragraph, true)),
                Some(Node::Inline { paragraph }) => pieces.push((id, paragraph, false)),
                _ => {}
            }
        }
        for (id, paragraph, text) in pieces {
            if text {
                self.text(&mut moved, txn, id, paragraph);
            } else if !self.pieces.contains_key(&id) {
                count_steps(1);
                self.piece(&mut moved, id, paragraph, 1);
            }
        }
        for (count, before) in moved.0 {
            let after = self.totals.get(&count).copied().unwrap_or(0);
            let (limit, refusal) = count.limit();
            if after > before && after > limit {
                return Err(refusal);
            }
        }
        Ok(())
    }

    /// The counts of what is stored, which never fall.
    fn stored(&mut self, moved: &mut Moved, structure: &Structure, touched: &Touched) {
        for node in &touched.made {
            match *node {
                Node::Page(kind) => {
                    self.add(moved, Count::Pages, 1, 0);
                    match kind {
                        PageType::Master => self.add(moved, Count::Masters, 1, 0),
                        PageType::Layout => self.add(moved, Count::Layouts, 1, 0),
                        PageType::Slide => {}
                    }
                }
                Node::Element { .. } => self.add(moved, Count::Elements, 1, 0),
                Node::Track { axis } => match structure.node(axis) {
                    Some(Node::Rows { .. }) => self.add(moved, Count::Rows(axis), 1, 0),
                    Some(Node::Cols { .. }) => self.add(moved, Count::Cols(axis), 1, 0),
                    _ => {}
                },
                Node::Cell { table } => {
                    self.add(moved, Count::DeckCells, 1, 0);
                    self.add(moved, Count::TableCells(table), 1, 0);
                }
                _ => {}
            }
        }
        self.add(moved, Count::Images, touched.images, 0);
    }

    /// Reads whether the thing at `id` is deleted and moves `count` to match.
    fn liveness(&mut self, moved: &mut Moved, txn: &impl ReadTxn, id: Wid, count: Count) {
        let Some(map) = BranchID::get_nested(txn, &id.to_yrs_id()).map(MapRef::from) else {
            return;
        };
        count_steps(1);
        if map.contains_key(txn, DELETED) {
            if self.live.remove(&id) {
                self.add(moved, count, 0, 1);
            }
        } else if self.live.insert(id) {
            self.add(moved, count, 1, 0);
        }
    }

    /// Takes off what was deleted: the pieces first, so that a paragraph then gives back only
    /// what is left of it.
    fn take_off(&mut self, moved: &mut Moved, gone: &[Wid]) {
        for id in gone {
            if let Some((paragraph, units)) = self.pieces.remove(id) {
                self.add_units(moved, paragraph, 0, units);
            }
        }
        for id in gone {
            if let Some((body, units)) = self.paragraphs.remove(id) {
                self.add(moved, Count::Paragraphs(body), 0, 1);
                self.add(moved, Count::Units(body), 0, units);
            }
        }
    }

    /// Counts a paragraph once, with no units: its pieces bring them.
    fn paragraph(&mut self, moved: &mut Moved, id: Wid, body: Wid) {
        if let Entry::Vacant(new) = self.paragraphs.entry(id) {
            count_steps(1);
            new.insert((body, 0));
            self.add(moved, Count::Paragraphs(body), 1, 0);
        }
    }

    /// Reads how long one text is.
    fn text(&mut self, moved: &mut Moved, txn: &impl ReadTxn, id: Wid, paragraph: Wid) {
        let Some(text) = BranchID::get_nested(txn, &id.to_yrs_id()).map(XmlTextRef::from) else {
            return;
        };
        count_steps(1);
        // An empty text counts as one, as a break and a slide number do.
        let units = (text.len(txn) as usize).max(1);
        self.piece(moved, id, paragraph, units);
    }

    /// Holds the units of one text or inline element of a counted paragraph.
    fn piece(&mut self, moved: &mut Moved, id: Wid, paragraph: Wid, units: usize) {
        if !self.paragraphs.contains_key(&paragraph) {
            return;
        }
        let before = self.pieces.insert(id, (paragraph, units));
        self.add_units(moved, paragraph, units, before.map_or(0, |held| held.1));
    }

    /// Moves the units of a paragraph and of its body.
    fn add_units(&mut self, moved: &mut Moved, paragraph: Wid, more: usize, less: usize) {
        let Some(held) = self.paragraphs.get_mut(&paragraph) else {
            return;
        };
        held.1 = held.1.saturating_add(more).saturating_sub(less);
        let body = held.0;
        self.add(moved, Count::Units(body), more, less);
    }
}
