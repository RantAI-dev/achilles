//! A table of a graphic frame: its grid, its cells and their merges. A table holds what its cells
//! say themselves; the styles of a file have no place in a deck.

use achilles_office::OfficeError;
use achilles_slide_codec::limits::{MAX_LENGTH, MAX_LIVE_COLS, MAX_LIVE_ROWS};
use yrs::Any;

use super::deck::{Cell, Keys, Table, list, num, place, text};
use super::dropped::{EFFECTS, OTHER, TABLE_STYLES, VERTICAL_TEXT};
use super::fill;
use super::text as body_text;
use super::xml::Xml;
use super::{Part, Reader};

/// The built-in "No Style, No Grid", which draws nothing of its own.
const NO_STYLE: &str = "{2D5ABB26-0587-4C30-8999-92F81FD0307C}";

/// What the frame of a table and each of its cells are read with.
struct Context<'a, 'p, 't> {
    reader: &'a mut Reader<'p>,
    part: &'a Part<'t>,
    /// The `grpSpPr` that an `a:grpFill` shows.
    group_fill: Option<&'a Xml>,
}

/// The keys an `a:tbl` gives its element, and its rows, columns and cells. Nothing for one without
/// a row or a column.
pub(crate) fn read(
    reader: &mut Reader<'_>,
    part: &Part<'_>,
    table: &Xml,
    group_fill: Option<&Xml>,
) -> Result<Option<(Keys, Table)>, OfficeError> {
    let grid = table.child("tblGrid").into_iter();
    let widths: Vec<&Xml> = grid.flat_map(|grid| grid.all("gridCol")).collect();
    let rows: Vec<&Xml> = table.all("tr").collect();
    if widths.len() > MAX_LIVE_COLS || rows.len() > MAX_LIVE_ROWS {
        return Err(OfficeError::PayloadTooLarge);
    }
    if widths.is_empty() || rows.is_empty() {
        return Ok(None);
    }
    let mut context = Context {
        reader,
        part,
        group_fill,
    };
    let keys = context.table_keys(table.child("tblPr"))?;
    let mut read = Table {
        cols: context.tracks(&widths, "w"),
        rows: context.tracks(&rows, "h"),
        cells: Vec::new(),
    };
    for (row, node) in rows.iter().enumerate() {
        let mut cells = node.all("tc");
        for (col, node) in cells.by_ref().take(read.cols.len()).enumerate() {
            let cell = context.cell(node, &read, [row, col])?;
            read.cells.push(cell);
        }
        // A cell past the grid has no place.
        context.reader.dropped.add_all(OTHER, cells.count() as u64);
    }
    Ok(Some((keys, read)))
}

impl Context<'_, '_, '_> {
    fn table_keys(&mut self, properties: Option<&Xml>) -> Result<Keys, OfficeError> {
        let Some(properties) = properties else {
            return Ok(Vec::new());
        };
        let mut keys = Vec::new();
        if properties.flag("firstRow") == Some(true) {
            keys.push(("headerRow", Any::Bool(true)));
        }
        let style = properties.child("tableStyleId").map(|id| id.text.trim());
        if style.is_some_and(|id| !id.is_empty() && !id.eq_ignore_ascii_case(NO_STYLE)) {
            self.reader.dropped.add(TABLE_STYLES);
        }
        // Columns from right to left.
        if properties.flag("rtl") == Some(true) {
            self.reader.dropped.add(OTHER);
        }
        fill::effects(self.reader, properties);
        let fill = fill::painted(self.reader, self.part, properties, self.group_fill, None)?;
        keys.extend(fill.map(|fill| ("fill", fill)));
        Ok(keys)
    }

    /// The rows or the columns, each with its id, its size and its place.
    fn tracks(&mut self, nodes: &[&Xml], size: &str) -> Vec<(String, Keys)> {
        let tracks = nodes.iter().map(|node| {
            let size = node.int(size).unwrap_or(0).clamp(1, MAX_LENGTH);
            (self.reader.ids.next(), vec![("size", num(size))])
        });
        let mut tracks: Vec<_> = tracks.collect();
        place(tracks.iter_mut().map(|(_, keys)| keys));
        tracks
    }

    fn cell(
        &mut self,
        node: &Xml,
        table: &Table,
        [row, col]: [usize; 2],
    ) -> Result<Cell, OfficeError> {
        let mut keys = Vec::new();
        // The first cell of a merge names its size; the others are marked as under it, and say
        // only how far the merge still goes.
        let under = ["hMerge", "vMerge"].map(|mark| node.flag(mark) == Some(true));
        let last = |span: &str, from: usize, tracks: &[(String, Keys)]| {
            let span = usize::try_from(node.int(span).unwrap_or(1)).unwrap_or(1);
            let rest = tracks.len().saturating_sub(from);
            from + span.clamp(1, rest.max(1)) - 1
        };
        let bottom = last("rowSpan", row, &table.rows);
        let right = last("gridSpan", col, &table.cols);
        if under == [false; 2] && [bottom, right] != [row, col] {
            let corner = table.rows.get(bottom).zip(table.cols.get(right));
            let corner = corner.map(|((row, _), (col, _))| list(vec![text(row), text(col)]));
            keys.extend(corner.map(|corner| ("spanTo", corner)));
        }
        if let Some(properties) = node.child("tcPr") {
            self.properties(properties, &mut keys)?;
        }
        let tx_body = node.child("txBody");
        // A table has no level styles: a cell that brings its own loses them.
        let styles = tx_body.and_then(|body| body.child("lstStyle"));
        if styles.is_some_and(|styles| !styles.kids.is_empty()) {
            self.reader.dropped.add(OTHER);
        }
        let ids = table.rows.get(row).zip(table.cols.get(col));
        let ((row, _), (col, _)) = ids.ok_or(OfficeError::Invalid)?;
        Ok(Cell {
            key: format!("{row}:{col}:{}", self.reader.ids.next()),
            keys,
            body: body_text::body(self.reader, self.part, tx_body)?,
        })
    }

    fn properties(&mut self, properties: &Xml, keys: &mut Keys) -> Result<(), OfficeError> {
        if properties.attr("vert").is_some_and(|vert| vert != "horz") {
            self.reader.dropped.add(VERTICAL_TEXT);
        }
        // Text centred as a block, which a cell has no key for.
        if properties.flag("anchorCtr") == Some(true) {
            self.reader.dropped.add(OTHER);
        }
        keys.extend(body_text::inset(
            properties,
            ["marL", "marT", "marR", "marB"],
        ));
        keys.extend(body_text::anchor(properties));
        let sides = [
            ("lnL", "borderLeft"),
            ("lnR", "borderRight"),
            ("lnT", "borderTop"),
            ("lnB", "borderBottom"),
        ];
        for (name, key) in sides {
            let line = properties.child(name);
            let line = line.and_then(|line| fill::line(self.reader, Some(line), None));
            keys.extend(line.map(|line| (key, line)));
        }
        let diagonals = ["lnTlToBr", "lnBlToTr"].into_iter();
        let mut diagonals = diagonals.filter_map(|name| properties.child(name));
        if diagonals.any(|line| line.child("noFill").is_none() && !line.kids.is_empty()) {
            self.reader.dropped.add(OTHER);
        }
        if properties.child("cell3D").is_some() {
            self.reader.dropped.add(EFFECTS);
        }
        let fill = fill::painted(self.reader, self.part, properties, self.group_fill, None)?;
        keys.extend(fill.map(|fill| ("fill", fill)));
        Ok(())
    }
}
