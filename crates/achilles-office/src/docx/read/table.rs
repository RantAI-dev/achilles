//! Tables: where each cell stands on the grid, what merges, and what a table too big for the
//! document turns into.

use std::collections::{BTreeMap, VecDeque};

use achilles_doc_codec::PmNode;
use serde_json::{Value, json};

use crate::docx::read::Reader;
use crate::docx::read::lists::{Assembler, Block, Placed};
use crate::docx::read::xml::{Space, Xml};
use crate::error::OfficeError;

/// A column width in pixels is kept inside what the schema takes.
const MIN_COLUMN: i64 = 10;
const MAX_COLUMN: i64 = 4_000;
const TWIPS_PER_PIXEL: i64 = 15;

/// One cell where it starts, and what it holds: its own `w:tc`, and those merged into it.
struct Cell<'a> {
    column: usize,
    span: usize,
    rows: usize,
    content: Vec<&'a Xml>,
    header: bool,
}

#[derive(Default)]
struct Grid<'a> {
    /// The cells that start in each row.
    rows: Vec<Vec<Cell<'a>>>,
    width: usize,
}

/// The `w:tr` or `w:tc` elements of a table or a row, out of whatever wraps them.
fn members<'a>(parent: &'a Xml, name: &str, found: &mut Vec<&'a Xml>) {
    for element in &parent.kids {
        if element.space != Space::Word {
            continue;
        }
        match &*element.name {
            kind if kind == name => found.push(element),
            "tblPr" | "tblGrid" | "trPr" | "tcPr" | "tblPrEx" | "sdtPr" | "tr" | "tc" | "del"
            | "moveFrom" => {}
            _ => members(element, name, found),
        }
    }
}

/// Whether the element holds text, anywhere.
fn has_text(element: &Xml) -> bool {
    element.is("t") && !element.text.is_empty() || element.kids.iter().any(has_text)
}

impl Reader<'_> {
    pub(super) fn table(&mut self, table: &Xml, into: &mut Assembler) -> Result<(), OfficeError> {
        let indent = table
            .child("tblPr")
            .and_then(|properties| properties.child("tblInd"))
            .and_then(|indent| indent.int("w"))
            .unwrap_or(0);
        let depth = into.depth_at(indent);
        let grid = self.grid(table);
        // A table, its row, its cell, a paragraph and a line break in it.
        let fits = depth + 4 <= self.limits.max_depth && grid.width <= self.limits.max_table_cols;
        if !fits {
            self.dropped.add("tables");
            for cell in grid.rows.into_iter().flatten() {
                for content in cell.content {
                    self.blocks(content, into)?;
                }
            }
            return Ok(());
        }
        let widths: Vec<Option<i64>> = table.child("tblGrid").map_or_else(Vec::new, |columns| {
            columns
                .all("gridCol")
                .take(grid.width)
                .map(|column| {
                    let twips = column.int("w").filter(|width| *width > 0)?;
                    Some((twips.saturating_add(7) / TWIPS_PER_PIXEL).clamp(MIN_COLUMN, MAX_COLUMN))
                })
                .collect()
        });
        let mut rows: VecDeque<Vec<Cell<'_>>> = settle(grid);
        let most = self.limits.max_table_rows.max(1);
        if rows.len() > most {
            self.dropped.add("tables");
        }
        while !rows.is_empty() {
            let rest = split(&mut rows, most);
            let mut node = self.node("table")?;
            for cells in rows {
                let mut row = self.node("tableRow")?;
                for cell in cells {
                    row.content.push(self.cell(cell, &widths, depth)?);
                }
                node.content.push(row);
            }
            let placed = Placed {
                block: Block::Alone(node),
                indent,
                list: None,
            };
            into.push(placed, &mut self.nodes)?;
            rows = rest;
        }
        Ok(())
    }

    /// Places the cells row by row. A cell that continues a merge grows the cell above; a row
    /// without it ends the merge.
    fn grid<'a>(&mut self, table: &'a Xml) -> Grid<'a> {
        let most = self.limits.max_table_cols + 1;
        let count = |element: Option<i64>| {
            element
                .and_then(|value| usize::try_from(value).ok())
                .map_or(0, |value| value.min(most))
        };
        let mut grid = Grid::default();
        // The merges that the next row may continue: column to the place of their first cell.
        let mut open: BTreeMap<usize, (usize, usize)> = BTreeMap::new();
        let mut rows = Vec::new();
        members(table, "tr", &mut rows);
        for row in rows {
            let properties = row.child("trPr");
            if properties.is_some_and(|of| of.child("del").is_some()) {
                self.dropped.add("trackedChanges");
                continue;
            }
            let header = properties.is_some_and(|of| of.flag("tblHeader") == Some(true));
            let mut column = count(properties.and_then(|of| of.val_int("gridBefore")));
            let mut next = BTreeMap::new();
            let mut cells: Vec<Cell<'a>> = Vec::new();
            let mut found = Vec::new();
            members(row, "tc", &mut found);
            for content in found {
                let properties = content.child("tcPr");
                if properties.is_some_and(|of| of.child("cellDel").is_some()) {
                    self.dropped.add("trackedChanges");
                    continue;
                }
                let span = count(properties.and_then(|of| of.val_int("gridSpan"))).max(1);
                let merged = |name: &str| {
                    properties
                        .and_then(|of| of.child(name))
                        .map(|merge| merge.attr("val") == Some("restart"))
                };
                // The older way to merge across: the cell before takes this one in.
                if merged("hMerge") == Some(false)
                    && let Some(before) = cells.last_mut()
                {
                    before.span = before.span.saturating_add(span).min(most);
                    if has_text(content) {
                        before.content.push(content);
                    }
                    column = column.saturating_add(span).min(most);
                    continue;
                }
                let vertical = merged("vMerge");
                if vertical == Some(false)
                    && let Some(&(at, index)) = open.get(&column)
                    && let Some(above) = grid
                        .rows
                        .get_mut(at)
                        .and_then(|row: &mut Vec<Cell<'a>>| row.get_mut(index))
                    && above.span == span
                {
                    above.rows += 1;
                    if has_text(content) {
                        above.content.push(content);
                    }
                    next.insert(column, (at, index));
                } else {
                    if vertical == Some(true) {
                        next.insert(column, (grid.rows.len(), cells.len()));
                    }
                    cells.push(Cell {
                        column,
                        span,
                        rows: 1,
                        content: vec![content],
                        header,
                    });
                }
                column = column.saturating_add(span).min(most);
            }
            let after = count(row.child("trPr").and_then(|of| of.val_int("gridAfter")));
            grid.width = grid.width.max(column.saturating_add(after).min(most));
            grid.rows.push(cells);
            open = next;
        }
        grid
    }

    fn cell(
        &mut self,
        cell: Cell<'_>,
        widths: &[Option<i64>],
        table_depth: usize,
    ) -> Result<PmNode, OfficeError> {
        let mut paragraphs = Vec::new();
        for content in &cell.content {
            members(content, "p", &mut paragraphs);
        }
        let header = cell.header
            || !paragraphs.is_empty()
                && paragraphs
                    .iter()
                    .all(|paragraph| self.is_table_heading(paragraph));
        let mut aligns = paragraphs.iter().map(|paragraph| {
            paragraph
                .child("pPr")
                .and_then(|properties| properties.val("jc"))
                .and_then(alignment)
        });
        let first = aligns.next().flatten();
        let align = first.filter(|first| aligns.all(|other| other == Some(*first)));

        let mut into = Assembler::new(
            table_depth + 3,
            self.limits.max_depth,
            self.limits.max_textblock_bytes,
        );
        let outer = std::mem::replace(&mut self.cell_align, align);
        let carried = std::mem::take(&mut self.carried);
        for content in cell.content {
            self.blocks(content, &mut into)?;
        }
        self.flush_carried(&mut into)?;
        self.carried = carried;
        self.cell_align = outer;
        let (mut blocks, flattened) = into.finish(&mut self.nodes)?;
        self.dropped.add_all("listLevels", flattened);
        if blocks.is_empty() {
            blocks.push(self.node("paragraph")?);
        }

        let mut node = self.node(if header { "tableHeader" } else { "tableCell" })?;
        node.content = blocks;
        let known: Option<Vec<i64>> = widths
            .get(cell.column..cell.column + cell.span)
            .and_then(|columns| columns.iter().copied().collect());
        for (name, value) in [
            ("colspan", json!(cell.span)),
            ("rowspan", json!(cell.rows)),
            ("colwidth", known.map_or(Value::Null, Value::from)),
            ("align", align.map_or(Value::Null, Value::from)),
        ] {
            node.attrs.insert(name.to_owned(), value);
        }
        Ok(node)
    }

    fn is_table_heading(&mut self, paragraph: &Xml) -> bool {
        let id = paragraph
            .child("pPr")
            .and_then(|properties| properties.val("pStyle"));
        self.styles.paragraph_style(id).role == crate::docx::read::styles::Role::TableHeading
    }
}

/// The alignment of a cell that a `w:jc` stands for.
pub(super) fn alignment(value: &str) -> Option<&'static str> {
    match value {
        "left" | "start" => Some("left"),
        "center" => Some("center"),
        "right" | "end" => Some("right"),
        _ => None,
    }
}

/// Takes out the rows that no cell starts in, and fills every place that no cell covers.
fn settle(grid: Grid<'_>) -> VecDeque<Vec<Cell<'_>>> {
    let Grid { mut rows, width } = grid;
    // How many rows that stay come before each row.
    let mut kept = Vec::with_capacity(rows.len() + 1);
    let mut before = 0;
    for row in &rows {
        kept.push(before);
        before += usize::from(!row.is_empty());
    }
    kept.push(before);
    for (at, row) in rows.iter_mut().enumerate() {
        for cell in row {
            let end = kept.get(at + cell.rows).copied().unwrap_or(before);
            let start = kept.get(at).copied().unwrap_or(0);
            cell.rows = end.saturating_sub(start).max(1);
        }
    }
    rows.retain(|row| !row.is_empty());

    let mut covered: Vec<Vec<(usize, usize)>> = vec![Vec::new(); rows.len()];
    for (at, row) in rows.iter().enumerate() {
        for cell in row {
            for places in covered.iter_mut().skip(at).take(cell.rows) {
                places.push((cell.column, cell.span));
            }
        }
    }
    for (row, mut places) in rows.iter_mut().zip(covered) {
        places.sort_unstable();
        places.push((width, 0));
        let mut column = 0;
        for (start, span) in places {
            row.extend((column..start).map(|column| Cell {
                column,
                span: 1,
                rows: 1,
                content: Vec::new(),
                header: false,
            }));
            column = start + span;
        }
        row.sort_by_key(|cell| cell.column);
    }
    rows.into()
}

/// Cuts `rows` after `most` of them and returns the rest. A cell that reaches across the cut goes
/// on as an empty cell of the next table.
fn split<'a>(rows: &mut VecDeque<Vec<Cell<'a>>>, most: usize) -> VecDeque<Vec<Cell<'a>>> {
    if rows.len() <= most {
        return VecDeque::new();
    }
    let mut rest = rows.split_off(most);
    let mut continued = Vec::new();
    for (at, row) in rows.iter_mut().enumerate() {
        let left = most - at;
        for cell in row.iter_mut().filter(|cell| cell.rows > left) {
            continued.push(Cell {
                column: cell.column,
                span: cell.span,
                rows: cell.rows - left,
                content: Vec::new(),
                header: cell.header,
            });
            cell.rows = left;
        }
    }
    if let Some(first) = rest.front_mut() {
        first.append(&mut continued);
        first.sort_by_key(|cell| cell.column);
    }
    rest
}
