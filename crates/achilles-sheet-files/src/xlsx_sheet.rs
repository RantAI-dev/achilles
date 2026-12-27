//! The XML of one sheet, with only what a sheet document holds. Every cell is written again: the
//! importer reads a value it cannot make sense of as 0 or `FALSE` without a word.

use achilles_office::OfficeError;
use achilles_sheet_codec::limits::{
    MAX_ARRAY_CELLS, MAX_CELLS, MAX_DOCUMENT_BYTES, MAX_MERGED_CELLS, MAX_MERGES, MAX_REF_COL,
    MAX_REF_ROW, MAX_WORKBOOK_ARRAY_CELLS,
};
use ironcalc::base::expressions::token::get_error_by_english_name;
use ironcalc::base::expressions::utils::number_to_column;
use quick_xml::events::{BytesEnd, BytesStart, Event};

use crate::left_out::LeftOut;
use crate::new_sheet::within;
use crate::xlsx_dates::serial;
use crate::xlsx_kept::{Element as F, Formula, Place, SheetKept, Type, corners, escaped};
use crate::xlsx_lookups::Lookups;
use crate::xlsx_parts::{PHONETIC, holds, too_big};
use crate::xlsx_xml::{
    Element, Visit, attributes, invalid, local, rewrite, subtree_of, text_of, without,
};

/// The most `<c>` elements of a workbook, the styled empty ones included.
const MAX_CELL_ELEMENTS: usize = 2_000_000;
/// What a cell is written with.
struct Value {
    /// The type of the cell, `None` for a number.
    kind: Option<&'static str>,
    text: String,
}

fn empty(formula: bool) -> Option<Value> {
    formula.then(|| Value {
        kind: Some("str"),
        text: String::new(),
    })
}

/// Whether a double keeps the number: not one that is too large, or so small that it loses its
/// digits or turns into 0.
fn kept_number(text: &str) -> bool {
    let mantissa = text.split(['e', 'E']).next().unwrap_or_default();
    let zero = mantissa.bytes().all(|b| !b.is_ascii_digit() || b == b'0');
    text.parse::<f64>()
        .is_ok_and(|number| number.is_normal() || number == 0.0 && zero)
}

/// The 1-based row and column of `A1`, within a sheet.
pub(crate) fn position(reference: &str) -> Option<(u32, u32)> {
    let digits = reference.find(|c: char| c.is_ascii_digit())?;
    let (letters, row) = reference.split_at_checked(digits)?;
    let letters = letters.strip_prefix('$').unwrap_or(letters);
    let letters = letters.strip_suffix('$').unwrap_or(letters);
    if letters.is_empty() || letters.len() > 3 || !letters.bytes().all(|b| b.is_ascii_uppercase()) {
        return None;
    }
    let col = letters
        .bytes()
        .fold(0, |col, b| col * 26 + u32::from(b - b'A' + 1));
    let row: u32 = row.parse().ok()?;
    ((1..=MAX_REF_ROW).contains(&row) && col <= MAX_REF_COL).then_some((row, col))
}

/// The cells a `ref` covers.
pub(crate) fn area(reference: &str) -> Option<u64> {
    let (first, last) = reference.split_once(':').unwrap_or((reference, reference));
    let (first, last) = (position(first)?, position(last)?);
    let side = |a: u32, b: u32| u64::from(a.abs_diff(b)) + 1;
    Some(side(first.0, last.0) * side(first.1, last.1))
}

/// The sheet parts of one workbook, and what they add up to.
pub(crate) struct Sheets {
    date1904: bool,
    /// How many shared strings a cell may name.
    strings: usize,
    /// The row being read and the column of the cell before, for those that name no place.
    row: u32,
    col: u32,
    /// The rows the sheet has given, a bit each.
    given: Vec<u64>,
    /// The columns the row has cells in, one bit each, and the last word with one.
    given_cols: [u64; MAX_REF_COL as usize / 64 + 1],
    widest: usize,
    /// What the formulas may look up, and what they asked of it.
    pub(crate) lookups: Lookups,
    /// Whether the sheet is one whose formulas the importer cannot read.
    barred: bool,
    /// What is read of the sheet and kept.
    kept: SheetKept,
    cells: usize,
    /// The cells with a formula, and the bytes of the texts of those formulas.
    formulas: usize,
    pub(crate) formula_bytes: usize,
    merges: usize,
    merged: u64,
    arrayed: u64,
}

impl Sheets {
    pub(crate) fn new(date1904: bool, strings: usize, lookups: Lookups) -> Self {
        Self {
            date1904,
            strings,
            row: 0,
            col: 0,
            given: Vec::new(),
            given_cols: [0; MAX_REF_COL as usize / 64 + 1],
            widest: 0,
            lookups,
            barred: false,
            kept: SheetKept::default(),
            cells: 0,
            formulas: 0,
            formula_bytes: 0,
            merges: 0,
            merged: 0,
            arrayed: 0,
        }
    }

    /// The part of the sheet `name` with only what a sheet document holds, and what of it is kept.
    pub(crate) fn clean(
        &mut self,
        name: &str,
        xml: &[u8],
        dropped: &mut LeftOut,
    ) -> Result<(Vec<u8>, SheetKept), OfficeError> {
        let mut merged = 0;
        (self.row, self.col) = (0, 0);
        self.given = vec![0; MAX_REF_ROW as usize / 64 + 1];
        // The importer splits `name!A1` at its first `!`.
        self.barred = name.contains('!');
        let out = rewrite(xml, true, |path, start, element| {
            // A file can hold millions of cells with nothing but a format, so one goes through as
            // it is, before anything is allocated for it.
            if start.local_name().as_ref() == b"c"
                && !element.is_open()
                && let Some(cell) = self.bare(start)?
            {
                self.count_cell()?;
                return Ok(cell);
            }
            let name = local(start);
            if path.len() == 1 {
                const KEPT: [&str; 7] = [
                    "sheetPr",
                    "dimension",
                    "sheetViews",
                    "sheetFormatPr",
                    "cols",
                    "sheetData",
                    "mergeCells",
                ];
                if !KEPT.contains(&name.as_str()) {
                    let mut page_setup = false;
                    element.walk(|one| count_lost(one, dropped, &mut page_setup))?;
                    dropped.add("pageSetup", u64::from(page_setup));
                    return Ok(Visit::Drop);
                }
            }
            match name.as_str() {
                // A row stands in the data of the sheet and nowhere else.
                "row"
                    if !(path.len() == 2 && path.get(1).is_some_and(|one| one == "sheetData")) =>
                {
                    return Err(OfficeError::Invalid);
                }
                "row" | "col" => {
                    let attributes = attributes(start)?;
                    let grouped = attributes.get("outlineLevel").is_some_and(|l| l != "0");
                    dropped.add("grouping", u64::from(grouped));
                    if name == "row" {
                        let named = attributes.get("r").map(String::as_str);
                        return self.row(start, named, element);
                    }
                }
                "mergeCell" => {
                    let reference = attributes(start)?.remove("ref").unwrap_or_default();
                    let cells = area(&reference).ok_or(OfficeError::Invalid)?;
                    let corners = corners(&reference).ok_or(OfficeError::Invalid)?;
                    self.merges += 1;
                    within(self.merges, MAX_MERGES)?;
                    merged += cells;
                    self.merged += cells;
                    // The cells that merged areas cover have a limit.
                    if merged > MAX_MERGED_CELLS || self.merged > 4 * MAX_MERGED_CELLS {
                        return Err(OfficeError::PayloadTooLarge);
                    }
                    if corners.0 != corners.1 {
                        self.kept.merges.push(corners);
                    }
                    return Ok(Visit::Drop);
                }
                "c" => {
                    return Ok(Visit::Replace(self.cell(
                        start,
                        element.events()?,
                        dropped,
                    )?));
                }
                _ => {}
            }
            Ok(Visit::Keep)
        })?;
        Ok((out, std::mem::take(&mut self.kept)))
    }

    /// Takes up the next row: the one it names, else the one its first cell names, else the one
    /// after the row before.
    fn row<'a>(
        &mut self,
        start: &BytesStart<'a>,
        named: Option<&str>,
        element: &Element<'_, 'a>,
    ) -> Result<Visit<'a>, OfficeError> {
        let row_of = |row: &str| position(&format!("A{row}")).map(|(row, _)| row);
        self.col = 0;
        if let Some(named) = named {
            self.row = row_of(named).ok_or(OfficeError::Invalid)?;
            self.take_row()?;
            return Ok(Visit::Keep);
        }
        let first = match element.first_inside("c")? {
            Some(cell) => attributes(&cell)?.remove("r"),
            None => None,
        };
        self.row = match first {
            Some(at) => position(&at).ok_or(OfficeError::Invalid)?.0,
            None => self.row + 1,
        };
        self.take_row()?;
        let mut tag = start.clone();
        tag.push_attribute(("r", self.row.to_string().as_str()));
        Ok(Visit::Reopen(tag))
    }

    /// The importer keeps only the last of a row given twice.
    fn take_row(&mut self) -> Result<(), OfficeError> {
        let (word, bit) = (self.row as usize / 64, 1_u64 << (self.row % 64));
        match self.given.get_mut(word) {
            Some(rows) if self.row <= MAX_REF_ROW && *rows & bit == 0 => {
                *rows |= bit;
                self.given_cols
                    .iter_mut()
                    .take(self.widest + 1)
                    .for_each(|word| *word = 0);
                self.widest = 0;
                Ok(())
            }
            _ => Err(OfficeError::Invalid),
        }
    }

    /// The column of a cell that names its place, which is in the row it stands in.
    fn take_place(&mut self, (row, col): (u32, u32)) -> Result<(), OfficeError> {
        if row != self.row {
            return Err(OfficeError::Invalid);
        }
        self.col = col;
        self.take_column()
    }

    /// A cell stands in its row once.
    fn take_column(&mut self) -> Result<(), OfficeError> {
        let (word, bit) = (self.col as usize / 64, 1_u64 << (self.col % 64));
        let cols = self.given_cols.get_mut(word).ok_or(OfficeError::Invalid)?;
        if *cols & bit != 0 {
            return Err(OfficeError::Invalid);
        }
        *cols |= bit;
        self.widest = self.widest.max(word);
        Ok(())
    }

    /// The place of a cell that names none: after the one before it.
    fn next_place(&mut self) -> Result<String, OfficeError> {
        self.col += 1;
        let col = i32::try_from(self.col).map_err(invalid)?;
        let letters = number_to_column(col).ok_or(OfficeError::Invalid)?;
        let place = format!("{letters}{}", self.row);
        position(&place).ok_or(OfficeError::Invalid)?;
        self.take_column()?;
        Ok(place)
    }

    /// What becomes of a cell without content when the importer reads it right as it stands, one
    /// with no type: with a type it reads the missing value as 0 or `FALSE`.
    fn bare<'a>(&mut self, start: &BytesStart<'a>) -> Result<Option<Visit<'a>>, OfficeError> {
        let mut named = None;
        for attribute in start.attributes() {
            let attribute = attribute.map_err(invalid)?;
            match attribute.key.as_ref() {
                b"r" => named = Some(attribute.value),
                b"t" => return Ok(None),
                _ => {}
            }
        }
        let Some(named) = named else {
            let mut tag = start.clone();
            tag.push_attribute(("r", self.next_place()?.as_str()));
            return Ok(Some(Visit::Reopen(tag)));
        };
        // One that is no place goes the long way, which refuses it.
        let place = std::str::from_utf8(&named).ok().and_then(position);
        let Some(place) = place else {
            return Ok(None);
        };
        self.take_place(place)?;
        Ok(Some(Visit::Keep))
    }

    fn count_cell(&mut self) -> Result<(), OfficeError> {
        self.cells += 1;
        within(self.cells, MAX_CELL_ELEMENTS)
    }

    /// One cell as the importer is to read it.
    fn cell<'a>(
        &mut self,
        start: &BytesStart<'a>,
        events: &[Event<'a>],
        dropped: &mut LeftOut,
    ) -> Result<Vec<Event<'a>>, OfficeError> {
        self.count_cell()?;
        let mut cell = attributes(start)?;
        let reference = match cell.remove("r") {
            Some(named) => {
                self.take_place(position(&named).ok_or(OfficeError::Invalid)?)?;
                named
            }
            None => self.next_place()?,
        };
        let kind = cell.remove("t").unwrap_or_default();
        let inline = subtree_of(events, "is").map(|inline| without(inline, &PHONETIC));
        if inline.as_deref().is_some_and(|inline| holds(inline, b"r")) {
            dropped.add("richText", 1);
        }
        let inline = inline.map(|inline| text_of(&inline, "t")).transpose()?;
        let formula = match subtree_of(events, "f") {
            Some(f) => self.formula((self.row, self.col), F::read(f)?, dropped)?,
            None => None,
        };
        let value = subtree_of(events, "v")
            .map(|v| text_of(v, "v"))
            .transpose()?;
        // The importer gets no string for a cell with a formula, which may be left out later.
        if formula.is_some() && kind == "s" {
            let string = value
                .as_deref()
                .and_then(|at| at.trim().parse::<usize>().ok());
            if let Some(string) = string.filter(|at| *at < self.strings) {
                self.kept.strings.insert((self.row, self.col), string);
            }
        }

        let value = self.value(&kind, value, inline, formula.is_some())?;
        let mut tag = BytesStart::new("c");
        tag.push_attribute(("r", reference.as_str()));
        // `cm` marks an array that spills, `vm` which error a value is.
        for key in ["s", "cm", "vm"] {
            if let Some(kept) = cell.get(key) {
                tag.push_attribute((key, kept.as_str()));
            }
        }
        if let Some(kind) = value.as_ref().and_then(|value| value.kind) {
            tag.push_attribute(("t", kind));
        }
        let mut out = vec![Event::Start(tag)];
        out.extend(formula.iter().flat_map(F::write));
        if let Some(Value { kind, text }) = value {
            let names: &[&str] = if kind == Some("inlineStr") {
                &["is", "t"]
            } else {
                &["v"]
            };
            out.extend(names.iter().map(|n| Event::Start(BytesStart::new(*n))));
            out.push(Event::Text(escaped(&text)));
            out.extend(names.iter().rev().map(|n| Event::End(BytesEnd::new(*n))));
        }
        out.push(Event::End(BytesEnd::new("c")));
        Ok(out)
    }

    /// The `<f>` the importer is to read for the cell at `place`, `None` for a formula a document
    /// does not hold, which is counted. The text of one it does is kept.
    fn formula(
        &mut self,
        place: Place,
        element: F,
        dropped: &mut LeftOut,
    ) -> Result<Option<F>, OfficeError> {
        if element.is_mark() {
            return Ok(Some(element));
        }
        self.formula_bytes += element.text.len();
        within(self.formula_bytes, MAX_DOCUMENT_BYTES)?;
        // From its second `ref` on, a number stands for another formula: the importer gets only the
        // first, which is the one its cells before this take.
        if let Some(number) = element.shared
            && element.range.is_some()
            && self.kept.shared.contains_key(&number)
        {
            self.kept.repeated.insert(number);
        }
        let again = element
            .shared
            .is_some_and(|number| self.kept.repeated.contains(&number));
        if again || self.barred || self.must_strip(&element)? {
            dropped.add("formulas", 1);
            return Ok(None);
        }
        self.formulas += 1;
        within(self.formulas, MAX_CELLS)?;
        let formula = match element.shared {
            Some(number) => {
                // The first cell is the one with the `ref`.
                if element.range.is_some() {
                    let first = (place, element.text.clone());
                    self.kept.shared.insert(number, first);
                }
                Formula::Shared(number)
            }
            None => Formula::Own(element.text.clone()),
        };
        self.kept.formulas.insert(place, formula);
        Ok(Some(element))
    }

    /// What a cell of the type `kind` holds. A value that is none of its type stays as text.
    fn value(
        &self,
        kind: &str,
        value: Option<String>,
        inline: Option<String>,
        formula: bool,
    ) -> Result<Option<Value>, OfficeError> {
        let written = |kind, text| Some(Value { kind, text });
        // The cached text of a formula is a `str`, any other literal an inline string.
        let text = |text| written(Some(if formula { "str" } else { "inlineStr" }), text);
        // The formula is what counts: what its cell claims to hold is no reason to refuse.
        if formula && matches!(kind, "s" | "inlineStr") {
            return Ok(written(Some("str"), inline.unwrap_or_default()));
        }
        if kind == "inlineStr"
            && let Some(inline) = inline
        {
            return Ok(written(Some("inlineStr"), inline));
        }
        let Some(value) = value else {
            // Without `<v></v>` a formula has an error for its cached value.
            return Ok(empty(formula));
        };
        let trimmed = value.trim();
        Ok(match kind {
            "" | "n" | "d" if trimmed.is_empty() => empty(formula),
            "" | "n" => match kept_number(trimmed) {
                true => written(None, trimmed.to_owned()),
                false => text(value),
            },
            "b" => match trimmed {
                "1" | "true" => written(Some("b"), "1".to_owned()),
                "0" | "false" => written(Some("b"), "0".to_owned()),
                "" => empty(formula),
                _ => text(value),
            },
            "d" => match serial(trimmed, self.date1904) {
                Some(serial) => written(None, serial.to_string()),
                None => text(value),
            },
            "s" => {
                let at = trimmed.parse::<usize>().ok();
                if !at.is_some_and(|at| at < self.strings) {
                    return Err(OfficeError::Invalid);
                }
                written(Some("s"), trimmed.to_owned())
            }
            // The importer makes `#ERROR!` of one it has no name for.
            "e" if get_error_by_english_name(&value).is_none() => text(value),
            "e" => written(Some("e"), value),
            "str" => written(Some("str"), value),
            "inlineStr" => written(Some("inlineStr"), value),
            _ => return Err(OfficeError::Invalid),
        })
    }

    fn must_strip(&mut self, formula: &F) -> Result<bool, OfficeError> {
        match formula.of {
            Type::Table => return Ok(true),
            // The importer makes a cell for every one the array covers.
            Type::Array => {
                let cells = formula.range.as_deref().and_then(area);
                let cells = cells.ok_or(OfficeError::Invalid)?;
                if cells > MAX_ARRAY_CELLS || self.arrayed + cells > MAX_WORKBOOK_ARRAY_CELLS {
                    return Ok(true);
                }
                self.arrayed += cells;
            }
            Type::Normal | Type::Shared => {}
        }
        Ok(too_big(&formula.text) || !self.lookups.importer(&formula.text))
    }
}

/// Counts what one element of a dropped section held, by the feature it is.
fn count_lost(
    start: &BytesStart<'_>,
    dropped: &mut LeftOut,
    page_setup: &mut bool,
) -> Result<(), OfficeError> {
    let feature = match local(start).as_str() {
        "conditionalFormatting" => "conditionalFormats",
        "dataValidation" => "dataValidations",
        "hyperlink" => "hyperlinks",
        "autoFilter" => "filters",
        "sparkline" => "sparklines",
        "sheetProtection" => {
            let locked = attributes(start)?.remove("sheet");
            if !matches!(locked.as_deref(), Some("1" | "true")) {
                return Ok(());
            }
            "protection"
        }
        "pageSetup" | "headerFooter" | "rowBreaks" | "colBreaks" => {
            *page_setup = true;
            return Ok(());
        }
        _ => return Ok(()),
    };
    dropped.add(feature, 1);
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "tests")]

    use super::*;

    /// A cell with nothing but a format takes its own way through, and counts all the same.
    #[test]
    fn the_most_cell_elements_of_a_workbook() {
        for cell in [r#"<c r="A1"/>"#, "<c/>", r#"<c r="A1"><v>1</v></c>"#] {
            let xml = format!(r#"<a><sheetData><row r="1">{cell}</row></sheetData></a>"#);
            let mut sheets = Sheets::new(false, 0, Lookups::default());
            sheets.cells = MAX_CELL_ELEMENTS - 1;
            let mut clean = || sheets.clean("Sheet1", xml.as_bytes(), &mut LeftOut::default());
            assert!(clean().is_ok(), "{cell}");
            assert_eq!(clean().err(), Some(OfficeError::PayloadTooLarge), "{cell}");
        }
    }
}
