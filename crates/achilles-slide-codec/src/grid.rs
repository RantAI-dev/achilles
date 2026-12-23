//! A table as a grid: the cells of each crossing (R7) and the merges that count (R8).

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::deck::{Cell, CellLook, Merge, Paragraph, Source, Sourced, Table, Track};
use crate::defaults;
use crate::inherit::TextChain;
use crate::paint::{Fill, Line};
use crate::parse::{StoredCell, StoredElement, StoredParagraph, StoredTrack};

/// The rows or the columns of a table, the deleted ones known too.
struct Tracks<'a> {
    live: Vec<Track>,
    /// Per stored id: its place in the stored order, its place among the live ones when it is
    /// one, and that of the last live one at or before it.
    places: HashMap<&'a str, Place>,
}

#[derive(Clone, Copy)]
struct Place {
    stored: usize,
    live: Option<usize>,
    before: Option<usize>,
}

impl<'a> Tracks<'a> {
    fn new(stored: &[StoredTrack<'a>]) -> Self {
        let mut ordered: Vec<&StoredTrack<'a>> = stored.iter().collect();
        ordered.sort_unstable_by_key(|track| (track.pos, track.id));
        let mut live = Vec::new();
        let mut places = HashMap::with_capacity(ordered.len());
        for (stored, track) in ordered.into_iter().enumerate() {
            let own = (!track.deleted).then_some(live.len());
            if !track.deleted {
                live.push(Track {
                    id: track.id.to_owned(),
                    size: track.size,
                });
            }
            let place = Place {
                stored,
                live: own,
                before: live.len().checked_sub(1),
            };
            places.insert(track.id, place);
        }
        Self { live, places }
    }

    fn live(&self, id: &str) -> Option<usize> {
        self.places.get(id)?.live
    }

    /// Where a merge that starts at `start` ends: nothing for an end that is unknown or stands
    /// before the start; a deleted end moves to the last live one before it.
    fn end(&self, start: &str, end: &str) -> Option<usize> {
        let (start, end) = (self.places.get(start)?, self.places.get(end)?);
        if end.stored < start.stored {
            return None;
        }
        end.before
    }
}

/// The columns that merges taken so far cover, by first column: last column and last row. The
/// merges come by the row they start on, so one that ended above the row asked about is dropped.
/// What is kept never overlaps.
#[derive(Default)]
struct Covers(BTreeMap<usize, (usize, usize)>);

impl Covers {
    /// Whether a column from `left` to `right` is covered on `row`.
    fn covers(&mut self, row: usize, left: usize, right: usize) -> bool {
        while let Some((&first, &(last, bottom))) = self.0.range(..=right).next_back() {
            if bottom >= row {
                return last >= left;
            }
            self.0.remove(&first);
        }
        false
    }
}

/// Whether a body holds nothing: no text and no element, in no more than one paragraph.
fn is_empty(body: &[StoredParagraph]) -> bool {
    body.len() <= 1 && body.iter().all(|paragraph| paragraph.pieces.is_empty())
}

pub(crate) fn table(
    element: &StoredElement<'_>,
    text: &TextChain<'_>,
    links: &HashSet<&str>,
) -> Table {
    let rows = Tracks::new(&element.rows);
    let cols = Tracks::new(&element.cols);
    // By crossing, in row then column order: a cell in a deleted or unknown track is not shown.
    let mut crossings: BTreeMap<(usize, usize), Vec<&StoredCell<'_>>> = BTreeMap::new();
    for cell in &element.cells {
        if let (Some(row), Some(col)) = (rows.live(cell.row), cols.live(cell.col)) {
            crossings.entry((row, col)).or_default().push(cell);
        }
    }
    let mut covers = Covers::default();
    let mut merges = Vec::new();
    let mut cells = Vec::with_capacity(crossings.len());
    for ((row, col), mut stored) in crossings {
        stored.sort_unstable_by_key(|cell| cell.key);
        let covered = covers.covers(row, col, col);
        let span = stored.iter().find_map(|cell| {
            let (to_row, to_col) = cell.span_to.as_ref()?;
            Some((cell, to_row, to_col))
        });
        let merge = span.and_then(|(cell, to_row, to_col)| {
            let bottom = rows.end(cell.row, to_row)?;
            let right = cols.end(cell.col, to_col)?;
            (bottom > row || right > col).then_some((bottom, right))
        });
        if let Some((bottom, right)) = merge
            && !covered
            && !covers.covers(row, col, right)
        {
            // No column of it is covered on this row, so none on the rows below.
            covers.0.insert(col, (right, bottom));
            merges.push(Merge {
                row,
                col,
                rows: bottom - row + 1,
                cols: right - col + 1,
            });
        }
        cells.push(Cell {
            row,
            col,
            covered,
            look: look(&stored, text, links),
        });
    }
    Table {
        header_row: element.header_row,
        rows: rows.live,
        cols: cols.live,
        merges,
        cells,
        blank: look(&[], text, links),
    }
}

/// The cells of one crossing in key order, read as one.
fn look(cells: &[&StoredCell<'_>], text: &TextChain<'_>, links: &HashSet<&str>) -> CellLook {
    fn first<'c, 'a: 'c, T: Clone + 'c>(
        cells: &[&'c StoredCell<'a>],
        get: impl Fn(&'c StoredCell<'a>) -> Option<&'c T>,
        absent: T,
    ) -> Sourced<T> {
        match cells.iter().find_map(|cell| get(cell)) {
            Some(value) => Sourced::new(value.clone(), Source::Own),
            None => Sourced::new(absent, Source::Default),
        }
    }
    let mut body: Vec<Paragraph> = Vec::new();
    for (at, cell) in cells.iter().enumerate() {
        if at == 0 || !is_empty(&cell.body) {
            body.extend(text.body(&cell.body, links));
        }
    }
    if cells.is_empty() {
        body = text.body(&[], links);
    }
    CellLook {
        fill: first(cells, |c| c.fill.as_ref(), Fill::None),
        borders: std::array::from_fn(|side| {
            first(cells, |c| c.borders.get(side)?.as_ref(), Line::None)
        }),
        v_align: first(cells, |c| c.v_align.as_ref(), defaults::V_ALIGN),
        inset: first(cells, |c| c.inset.as_ref(), defaults::INSET.map(i64::from)),
        body,
    }
}
