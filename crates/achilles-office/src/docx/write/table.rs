//! Tables. ProseMirror lists only the cells that start in a row and lets them overlap or stop
//! short; Word wants every row to cover the whole grid.

use std::collections::BTreeMap;

use achilles_doc_codec::PmNode;
use serde_json::Value;

use crate::docx::write::blocks::{Context, Tail, separator};
use crate::docx::write::{State, attr_int, attr_str, val};
use crate::error::OfficeError;
use crate::ooxml::xml_out::XmlWriter;

/// The most columns Word takes. The schema allows 50.
const MAX_COLUMNS: usize = 63;
/// The width of the text on the page, in twentieths of a point.
const TEXT_WIDTH: u64 = 9_026;
const TWIPS_PER_PIXEL: u64 = 15;
const MAX_COLUMN_PIXELS: u64 = 4_000;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Merge {
    None,
    Start,
    Continue,
}

/// One `w:tc`. A cell that continues a merge or pads a short row has no node.
struct Cell<'a> {
    node: Option<&'a PmNode>,
    column: usize,
    span: usize,
    merge: Merge,
    header: bool,
}

impl Cell<'_> {
    fn padding(column: usize) -> Self {
        Self {
            node: None,
            column,
            span: 1,
            merge: Merge::None,
            header: false,
        }
    }
}

/// A cell that reaches down into the rows below it.
struct Hanging {
    span: usize,
    rows_left: usize,
    header: bool,
}

fn span_of(cell: &PmNode, name: &str, most: usize) -> usize {
    let value = attr_int(cell, name).unwrap_or(1).max(1);
    usize::try_from(value).map_or(most, |value| value.min(most.max(1)))
}

/// Places every cell on the grid and returns the rows and the number of columns.
fn grid(table: &PmNode) -> Result<(Vec<Vec<Cell<'_>>>, usize), OfficeError> {
    let mut hanging: BTreeMap<usize, Hanging> = BTreeMap::new();
    let mut rows = Vec::with_capacity(table.content.len());
    let mut width = 1;
    for (index, row) in table.content.iter().enumerate() {
        let rows_left = table.content.len() - index;
        let mut cells = Vec::new();
        let mut column = 0;
        let mut own = row.content.iter();
        let mut next = own.next();
        loop {
            if let Some(above) = hanging.get_mut(&column).filter(|cell| cell.rows_left > 0) {
                above.rows_left -= 1;
                cells.push(Cell {
                    node: None,
                    column,
                    span: above.span,
                    merge: Merge::Continue,
                    header: above.header,
                });
                column += above.span;
                continue;
            }
            let below = hanging
                .range(column..)
                .find(|(_, cell)| cell.rows_left > 0)
                .map(|(start, _)| *start);
            let Some(node) = next else {
                // Nothing of its own is left: pad up to the next cell hanging from above.
                match below {
                    Some(start) => {
                        cells.extend((column..start).map(Cell::padding));
                        column = start;
                        continue;
                    }
                    None => break,
                }
            };
            next = own.next();
            // A cell must stop where a merge from above begins.
            let room = below.map_or(MAX_COLUMNS + 1, |start| start - column);
            let span = span_of(node, "colspan", MAX_COLUMNS + 1).min(room);
            let down = span_of(node, "rowspan", rows_left);
            let header = node.kind == "tableHeader";
            if column + span > MAX_COLUMNS {
                return Err(OfficeError::Internal("table too wide for Word".to_owned()));
            }
            if down > 1 {
                let merge = Hanging {
                    span,
                    rows_left: down - 1,
                    header,
                };
                hanging.insert(column, merge);
            }
            cells.push(Cell {
                node: Some(node),
                column,
                span,
                merge: if down > 1 { Merge::Start } else { Merge::None },
                header,
            });
            column += span;
        }
        width = width.max(column);
        rows.push(cells);
    }
    for cells in &mut rows {
        let end = cells.last().map_or(0, |cell| cell.column + cell.span);
        cells.extend((end..width).map(Cell::padding));
    }
    Ok((rows, width))
}

/// Column widths in twentieths of a point: the first `colwidth` that names a column, else an
/// equal share of the text width.
fn column_widths(rows: &[Vec<Cell<'_>>], columns: usize) -> Vec<u64> {
    let mut pixels: Vec<Option<u64>> = vec![None; columns];
    for cell in rows.iter().flatten() {
        let Some(Value::Array(widths)) = cell.node.and_then(|node| node.attrs.get("colwidth"))
        else {
            continue;
        };
        for (slot, width) in pixels
            .iter_mut()
            .skip(cell.column)
            .take(cell.span)
            .zip(widths)
        {
            *slot = slot.or(width.as_u64().filter(|width| *width > 0));
        }
    }
    let share = TEXT_WIDTH / (columns.max(1) as u64);
    pixels
        .into_iter()
        .map(|width| {
            width.map_or(share, |width| {
                width.min(MAX_COLUMN_PIXELS) * TWIPS_PER_PIXEL
            })
        })
        .collect()
}

fn width_of(widths: &[u64], cell: &Cell<'_>) -> u64 {
    widths.iter().skip(cell.column).take(cell.span).sum()
}

impl State {
    pub(super) fn table(
        &mut self,
        w: &mut XmlWriter,
        node: &PmNode,
        context: Context,
        tail: &mut Tail,
    ) -> Result<(), OfficeError> {
        if node.content.is_empty() {
            return Ok(());
        }
        let (rows, columns) = grid(node)?;
        let widths = column_widths(&rows, columns);
        if tail.table {
            separator(w, tail);
        }
        w.element("w:tbl", &[], |w| {
            table_properties(w, widths.iter().sum(), context.indent);
            w.element("w:tblGrid", &[], |w| {
                for width in &widths {
                    w.empty("w:gridCol", &[("w:w", &width.to_string())]);
                }
            });
            for cells in &rows {
                w.element("w:tr", &[], |w| {
                    // A row is a heading row when every cell of the document in it is one.
                    let mut real = cells
                        .iter()
                        .filter(|cell| cell.node.is_some() || cell.merge == Merge::Continue)
                        .peekable();
                    if real.peek().is_some() && real.all(|cell| cell.header) {
                        w.element("w:trPr", &[], |w| w.empty("w:tblHeader", &[]));
                    }
                    cells.iter().try_for_each(|cell| {
                        self.cell(w, cell, width_of(&widths, cell), context.nesting)
                    })
                })?;
            }
            Ok::<_, OfficeError>(())
        })?;
        *tail = Tail {
            written: true,
            table: true,
            ..Tail::default()
        };
        Ok(())
    }

    fn cell(
        &mut self,
        w: &mut XmlWriter,
        cell: &Cell<'_>,
        width: u64,
        nesting: usize,
    ) -> Result<(), OfficeError> {
        w.element("w:tc", &[], |w| {
            cell_properties(w, cell, width);
            let mut tail = Tail::default();
            if let Some(node) = cell.node {
                let inside = Context {
                    align: match attr_str(node, "align") {
                        Some("left") => Some("left"),
                        Some("center") => Some("center"),
                        Some("right") => Some("right"),
                        _ => None,
                    },
                    in_header_cell: cell.header,
                    nesting: nesting + 1,
                    ..Context::default()
                };
                self.blocks(w, &node.content, inside, &mut tail)?;
            }
            // The last child of a cell has to be a paragraph.
            if !tail.written {
                w.empty("w:p", &[]);
            } else if tail.table {
                separator(w, &mut tail);
            }
            Ok(())
        })
    }
}

fn table_properties(w: &mut XmlWriter, width: u64, indent: u32) {
    w.element("w:tblPr", &[], |w| {
        let width = width.to_string();
        w.empty("w:tblW", &[("w:w", &width), ("w:type", "dxa")]);
        if indent > 0 {
            let indent = indent.to_string();
            w.empty("w:tblInd", &[("w:w", &indent), ("w:type", "dxa")]);
        }
        w.element("w:tblBorders", &[], |w| {
            let line = [
                ("w:val", "single"),
                ("w:sz", "4"),
                ("w:space", "0"),
                ("w:color", "auto"),
            ];
            for side in [
                "w:top",
                "w:left",
                "w:bottom",
                "w:right",
                "w:insideH",
                "w:insideV",
            ] {
                w.empty(side, &line);
            }
        });
        w.empty("w:tblLayout", &[("w:type", "fixed")]);
    });
}

fn cell_properties(w: &mut XmlWriter, cell: &Cell<'_>, width: u64) {
    w.element("w:tcPr", &[], |w| {
        let width = width.to_string();
        w.empty("w:tcW", &[("w:w", &width), ("w:type", "dxa")]);
        if cell.span > 1 {
            val(w, "w:gridSpan", &cell.span.to_string());
        }
        match cell.merge {
            Merge::Start => val(w, "w:vMerge", "restart"),
            Merge::Continue => w.empty("w:vMerge", &[]),
            Merge::None => {}
        }
        if cell.header {
            w.empty(
                "w:shd",
                &[
                    ("w:val", "clear"),
                    ("w:color", "auto"),
                    ("w:fill", "D9D9D9"),
                ],
            );
        }
    });
}
