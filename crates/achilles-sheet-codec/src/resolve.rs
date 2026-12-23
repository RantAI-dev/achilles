//! What a reference token points at in a workbook (reading rules R5 and R9).

use std::cell::OnceCell;
use std::collections::HashMap;

use crate::axis::AxisIndex;
use crate::formula::{At, Coord, Corner, Reference, Token};
use crate::limits::{MAX_REF_COL, MAX_REF_ROW};
use crate::{Area, Pos, Resolved, Workbook};

/// Resolves many tokens against one workbook: the index of a sheet is built at its first token
/// and kept.
#[derive(Debug)]
pub struct Resolver<'a> {
    workbook: &'a Workbook,
    sheets: HashMap<&'a str, usize>,
    axes: Vec<OnceCell<(AxisIndex<'a>, AxisIndex<'a>)>>,
}

impl Workbook {
    #[must_use]
    pub fn resolver(&self) -> Resolver<'_> {
        let mut sheets = HashMap::with_capacity(self.sheets.len());
        for (index, sheet) in self.sheets.iter().enumerate() {
            sheets.entry(sheet.id.as_str()).or_insert(index);
        }
        Resolver {
            workbook: self,
            sheets,
            axes: self.sheets.iter().map(|_| OnceCell::new()).collect(),
        }
    }

    /// Resolves a token of a formula on the sheet at index `sheet`. A formula with no sheet of its
    /// own (a workbook-wide name) passes an index past the last sheet: a token without a sheet is
    /// then [`Resolved::Ref`]. For many tokens, keep one [`Workbook::resolver`].
    #[must_use]
    pub fn resolve(&self, sheet: usize, token: &Token) -> Resolved {
        self.resolver().resolve(sheet, token)
    }
}

impl<'a> Resolver<'a> {
    /// The workbook the tokens are resolved in.
    #[must_use]
    pub fn workbook(&self) -> &'a Workbook {
        self.workbook
    }

    /// Whether the first end of a range now lies after its last one, on the rows and on the
    /// columns: the `$` of each end then goes with the other side of the area
    /// [`Resolver::resolve`] gives.
    #[must_use]
    pub fn ends_swapped(&self, sheet: usize, token: &Token) -> (bool, bool) {
        self.swapped(sheet, token).unwrap_or_default()
    }

    fn swapped(&self, own: usize, token: &Token) -> Option<(bool, bool)> {
        let (_, rows, cols) = self.axes_of(own, token)?;
        let after = |axis: &AxisIndex<'_>, first: &Coord, last: &Coord| {
            Some(place(axis, first)? > place(axis, last)?)
        };
        Some(match &token.reference {
            Reference::Cell(_) => (false, false),
            Reference::Range(first, last) => (
                after(rows, &first.row, &last.row)?,
                after(cols, &first.col, &last.col)?,
            ),
            Reference::Columns(first, last) => (false, after(cols, first, last)?),
            Reference::Rows(first, last) => (after(rows, first, last)?, false),
        })
    }

    /// The sheet a token points into and the indexes of its axes.
    fn axes_of(
        &self,
        own: usize,
        token: &Token,
    ) -> Option<(usize, &AxisIndex<'a>, &AxisIndex<'a>)> {
        let sheet = match &token.sheet {
            Some(id) => *self.sheets.get(id.as_str())?,
            None => own,
        };
        let found = self.workbook.sheets.get(sheet)?;
        let (rows, cols) = self
            .axes
            .get(sheet)?
            .get_or_init(|| (AxisIndex::new(&found.rows), AxisIndex::new(&found.cols)));
        Some((sheet, rows, cols))
    }

    /// As [`Workbook::resolve`].
    #[must_use]
    pub fn resolve(&self, sheet: usize, token: &Token) -> Resolved {
        self.lookup(sheet, token).unwrap_or(Resolved::Ref)
    }

    fn lookup(&self, own: usize, token: &Token) -> Option<Resolved> {
        let (sheet, rows, cols) = self.axes_of(own, token)?;
        let area = |(top, bottom): (u32, u32), (left, right): (u32, u32)| Resolved::Area {
            sheet,
            area: Area {
                top,
                left,
                bottom,
                right,
            },
        };
        Some(match &token.reference {
            Reference::Cell(Corner { row, col }) => Resolved::Cell {
                sheet,
                at: Pos::new(number(rows, row)?, number(cols, col)?),
            },
            Reference::Range(first, last) => area(
                span(rows, &first.row, &last.row)?,
                span(cols, &first.col, &last.col)?,
            ),
            Reference::Columns(first, last) => area((1, MAX_REF_ROW), span(cols, first, last)?),
            Reference::Rows(first, last) => area(span(rows, first, last)?, (1, MAX_REF_COL)),
        })
    }
}

/// The number of one cell's row or column.
fn number(axis: &AxisIndex<'_>, coord: &Coord) -> Option<u32> {
    match &coord.at {
        At::Id(id) => axis.number(id),
        At::Index(n) => Some(*n),
    }
}

/// Where one end of a range sits in the list of its axis.
fn place(axis: &AxisIndex<'_>, coord: &Coord) -> Option<u32> {
    match &coord.at {
        At::Id(id) => axis.place(id),
        At::Index(n) => Some(axis.place_of_number(*n)),
    }
}

/// The numbers of a range on one axis: the ends move inwards past deleted ids, and the range is
/// gone when they cross.
fn span(axis: &AxisIndex<'_>, first: &Coord, last: &Coord) -> Option<(u32, u32)> {
    let (first, last) = (place(axis, first)?, place(axis, last)?);
    let low = axis.live_before(first.min(last)).saturating_add(1);
    let high = axis.live_through(first.max(last));
    (low <= high).then_some((low, high))
}
