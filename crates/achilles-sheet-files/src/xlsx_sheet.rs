//! The XML of one sheet, with only what a sheet document holds. Every cell is written again: the
//! importer reads a value it cannot make sense of as 0 or `FALSE` without a word.

use achilles_office::OfficeError;
use achilles_sheet_codec::limits::{
    MAX_ARRAY_CELLS, MAX_MERGED_CELLS, MAX_MERGES, MAX_REF_COL, MAX_REF_ROW,
    MAX_WORKBOOK_ARRAY_CELLS,
};
use quick_xml::events::{BytesEnd, BytesStart, BytesText, Event};

use crate::left_out::LeftOut;
use crate::new_sheet::within;
use crate::xlsx_parts::{holds, too_big};
use crate::xlsx_xml::{Visit, attributes, invalid, local, rewrite, subtree_of, text_of};

/// The most `<c>` elements of a workbook, the styled empty ones included.
const MAX_CELL_ELEMENTS: usize = 2_000_000;
/// The days from 1899-12-30 to 1904-01-01.
pub(crate) const DAYS_1904: f64 = 1_462.0;

/// What a cell is written with.
enum Value<'e, 'a> {
    None,
    /// The `<is>` of the file.
    Inline(&'e [Event<'a>]),
    Written {
        /// The type of the cell, `None` for a number.
        kind: Option<&'static str>,
        text: String,
    },
}

impl Value<'_, '_> {
    fn kind(&self) -> Option<&'static str> {
        match self {
            Self::None => None,
            Self::Inline(_) => Some("inlineStr"),
            Self::Written { kind, .. } => *kind,
        }
    }
}

fn empty<'e, 'a>(formula: bool) -> Value<'e, 'a> {
    if formula {
        Value::Written {
            kind: Some("str"),
            text: String::new(),
        }
    } else {
        Value::None
    }
}

/// Whether a double keeps the number: not one that is too large, or so small that it loses its
/// digits or turns into 0.
fn kept_number(text: &str) -> bool {
    let mantissa = text.split(['e', 'E']).next().unwrap_or_default();
    let zero = mantissa.bytes().all(|b| !b.is_ascii_digit() || b == b'0');
    text.parse::<f64>()
        .is_ok_and(|number| number.is_normal() || number == 0.0 && zero)
}

/// Whether an element without content is a cell the importer reads right as it stands: one with a
/// place on a sheet and no type. With a type it reads the missing value as 0 or `FALSE`.
fn bare(start: &BytesStart<'_>) -> Result<bool, OfficeError> {
    let mut placed = false;
    for attribute in start.attributes() {
        let attribute = attribute.map_err(invalid)?;
        match attribute.key.as_ref() {
            b"r" => {
                placed = std::str::from_utf8(&attribute.value)
                    .is_ok_and(|reference| position(reference).is_some());
            }
            b"t" => return Ok(false),
            _ => {}
        }
    }
    Ok(placed)
}

/// The 1-based row and column of `A1`, within a sheet.
fn position(reference: &str) -> Option<(u32, u32)> {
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
fn area(reference: &str) -> Option<u64> {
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
    cells: usize,
    merges: usize,
    merged: u64,
    arrayed: u64,
}

impl Sheets {
    pub(crate) fn new(date1904: bool, strings: usize) -> Self {
        Self {
            date1904,
            strings,
            cells: 0,
            merges: 0,
            merged: 0,
            arrayed: 0,
        }
    }

    /// The part with only what a sheet document holds.
    pub(crate) fn clean(
        &mut self,
        xml: &[u8],
        dropped: &mut LeftOut,
    ) -> Result<Vec<u8>, OfficeError> {
        let mut merged = 0;
        let out = rewrite(xml, |path, start, element| {
            // A file can hold millions of cells with nothing but a format, so one goes through as
            // it is, before anything is allocated for it.
            if start.local_name().as_ref() == b"c" && !element.is_open() && bare(start)? {
                self.count_cell()?;
                return Ok(Visit::Keep);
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
                    count_lost(element.events()?, dropped)?;
                    return Ok(Visit::Drop);
                }
            }
            match name.as_str() {
                "row" | "col" => {
                    let attributes = attributes(start)?;
                    let grouped = attributes.get("outlineLevel").is_some_and(|l| l != "0");
                    dropped.add("grouping", u64::from(grouped));
                    let row = attributes.get("r").filter(|_| name == "row");
                    if row.is_some_and(|r| position(&format!("A{r}")).is_none()) {
                        return Err(OfficeError::Invalid);
                    }
                }
                "mergeCell" => {
                    let reference = attributes(start)?.remove("ref").unwrap_or_default();
                    let cells = area(&reference).ok_or(OfficeError::Invalid)?;
                    self.merges += 1;
                    within(self.merges, MAX_MERGES)?;
                    merged += cells;
                    self.merged += cells;
                    // The importer visits every covered cell.
                    if merged > MAX_MERGED_CELLS || self.merged > 4 * MAX_MERGED_CELLS {
                        return Err(OfficeError::PayloadTooLarge);
                    }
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
        Ok(out)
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
        let reference = cell.remove("r").unwrap_or_default();
        position(&reference).ok_or(OfficeError::Invalid)?;
        let kind = cell.remove("t").unwrap_or_default();
        let inline = subtree_of(events, "is");
        if inline.is_some_and(|inline| holds(inline, b"r")) {
            dropped.add("richText", 1);
        }
        let mut formula = subtree_of(events, "f");
        if let Some(f) = formula
            && self.must_strip(f)?
        {
            dropped.add("formulas", 1);
            formula = None;
        }
        let value = subtree_of(events, "v")
            .map(|v| text_of(v, "v"))
            .transpose()?;

        let value = self.value(&kind, value, inline, formula.is_some())?;
        let mut tag = BytesStart::new("c");
        tag.push_attribute(("r", reference.as_str()));
        // `cm` marks an array that spills, `vm` which error a value is.
        for key in ["s", "cm", "vm"] {
            if let Some(kept) = cell.get(key) {
                tag.push_attribute((key, kept.as_str()));
            }
        }
        if let Some(kind) = value.kind() {
            tag.push_attribute(("t", kind));
        }
        let mut out = vec![Event::Start(tag)];
        out.extend(formula.into_iter().flatten().cloned());
        match value {
            Value::None => {}
            Value::Inline(inline) => out.extend_from_slice(inline),
            Value::Written { kind, text } => {
                let names: &[&str] = if kind == Some("inlineStr") {
                    &["is", "t"]
                } else {
                    &["v"]
                };
                out.extend(names.iter().map(|n| Event::Start(BytesStart::new(*n))));
                out.push(Event::Text(BytesText::new(&text).into_owned()));
                out.extend(names.iter().rev().map(|n| Event::End(BytesEnd::new(*n))));
            }
        }
        out.push(Event::End(BytesEnd::new("c")));
        Ok(out)
    }

    /// What a cell of the type `kind` holds. A value that is none of its type stays as text.
    fn value<'e, 'a>(
        &self,
        kind: &str,
        value: Option<String>,
        inline: Option<&'e [Event<'a>]>,
        formula: bool,
    ) -> Result<Value<'e, 'a>, OfficeError> {
        let written = |kind, text| Value::Written { kind, text };
        // The cached text of a formula is a `str`, any other literal an inline string.
        let text = |text| written(Some(if formula { "str" } else { "inlineStr" }), text);
        if kind == "inlineStr" {
            if formula {
                return Err(OfficeError::Invalid);
            }
            if let Some(inline) = inline {
                return Ok(Value::Inline(inline));
            }
        }
        let Some(value) = value else {
            // Without `<v></v>` a formula has an error for its cached value.
            return Ok(if formula {
                written(Some("str"), String::new())
            } else {
                Value::None
            });
        };
        let trimmed = value.trim();
        Ok(match kind {
            "" | "n" if trimmed.is_empty() => empty(formula),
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
            "d" => written(None, self.serial(&value)?.to_string()),
            "s" => {
                let at = trimmed.parse::<usize>().ok();
                if formula || !at.is_some_and(|at| at < self.strings) {
                    return Err(OfficeError::Invalid);
                }
                written(Some("s"), trimmed.to_owned())
            }
            "e" => written(Some("e"), value),
            "str" => written(Some("str"), value),
            "inlineStr" => written(Some("inlineStr"), value),
            _ => return Err(OfficeError::Invalid),
        })
    }

    fn must_strip(&mut self, formula: &[Event<'_>]) -> Result<bool, OfficeError> {
        let Some(Event::Start(start) | Event::Empty(start)) = formula.first() else {
            return Err(OfficeError::Invalid);
        };
        let mut attributes = attributes(start)?;
        match attributes.remove("t").as_deref() {
            Some("dataTable") => return Ok(true),
            // The importer makes a cell for every one the array covers.
            Some("array") => {
                let cells = attributes.get("ref").and_then(|r| area(r));
                let cells = cells.ok_or(OfficeError::Invalid)?;
                if cells > MAX_ARRAY_CELLS || self.arrayed + cells > MAX_WORKBOOK_ARRAY_CELLS {
                    return Ok(true);
                }
                self.arrayed += cells;
            }
            _ => {}
        }
        Ok(too_big(&text_of(formula, "f")?))
    }

    /// The serial number of an ISO date or time, in the calendar of the workbook.
    fn serial(&self, value: &str) -> Result<f64, OfficeError> {
        let value = value.trim().trim_end_matches('Z');
        let (date, time) = match value.split_once('T') {
            Some((date, time)) => (Some(date), time),
            None if value.contains(':') => (None, value),
            None => (Some(value), ""),
        };
        let mut serial = 0.0;
        if let Some(date) = date {
            let mut parts = date.splitn(3, '-').map(str::parse::<i64>);
            let (Some(Ok(year)), Some(Ok(month)), Some(Ok(day))) =
                (parts.next(), parts.next(), parts.next())
            else {
                return Err(OfficeError::Invalid);
            };
            if !(0..=9_999).contains(&year)
                || !(1..=12).contains(&month)
                || !(1..=31).contains(&day)
            {
                return Err(OfficeError::Invalid);
            }
            serial = days_from_1899(year, month, day) as f64;
            if self.date1904 {
                serial -= DAYS_1904;
            }
        }
        // Added up first: one division keeps 08:30 the same number a date format gives.
        let mut seconds = 0.0;
        for (part, unit) in time.split(':').zip([3_600.0, 60.0, 1.0]) {
            if !part.is_empty() {
                let part: f64 = part.parse().map_err(invalid)?;
                seconds += part * unit;
            }
        }
        Ok(serial + seconds / 86_400.0)
    }
}

/// Days since 1899-12-30, the day 0 of a sheet, by the civil calendar.
fn days_from_1899(year: i64, month: i64, day: i64) -> i64 {
    // Counted from March, so the leap day is the last of its year.
    let year = if month <= 2 { year - 1 } else { year };
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let days = year * 365 + year.div_euclid(4) - year.div_euclid(100) + year.div_euclid(400);
    days + of_year - 693_899
}

/// What a dropped element of a sheet held, by the feature it is.
fn count_lost(events: &[Event<'_>], dropped: &mut LeftOut) -> Result<(), OfficeError> {
    let mut page_setup = false;
    for event in events {
        let (Event::Start(start) | Event::Empty(start)) = event else {
            continue;
        };
        let feature = match local(start).as_str() {
            "conditionalFormatting" => "conditionalFormats",
            "dataValidation" => "dataValidations",
            "hyperlink" => "hyperlinks",
            "autoFilter" => "filters",
            "sheetProtection" => {
                let locked = attributes(start)?.remove("sheet");
                if !matches!(locked.as_deref(), Some("1" | "true")) {
                    continue;
                }
                "protection"
            }
            "pageSetup" | "headerFooter" | "rowBreaks" | "colBreaks" => {
                page_setup = true;
                continue;
            }
            _ => continue,
        };
        dropped.add(feature, 1);
    }
    dropped.add("pageSetup", u64::from(page_setup));
    Ok(())
}
