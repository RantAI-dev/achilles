//! A CSV file as a workbook of one sheet. Nothing in it is a formula.

use std::borrow::Cow;

use achilles_office::OfficeError;
use achilles_sheet_codec::raw::{RawCell, RawWorkbook};

use crate::new_sheet::{Budget, key, literal, push_sheet, sheet_of};

/// The records the separator is chosen by.
const SNIFFED_RECORDS: usize = 100;
/// The most digits of a number a double keeps, counted from the first that is not 0.
const MAX_DIGITS: usize = 15;

pub(crate) fn read(bytes: &[u8]) -> Result<RawWorkbook, OfficeError> {
    let text = decode(bytes)?;
    let separator = separator(&text);
    let mut budget = Budget::default();
    let mut cells = Vec::new();
    let (mut rows, mut cols) = (0, 0);
    let mut row: u32 = 0;
    for record in records(&text, separator) {
        let record = record.map_err(|_| OfficeError::Invalid)?;
        let start = record.position().map_or(0, csv::Position::byte);
        let skipped = blank_lines(text.as_bytes(), start);
        row = row.saturating_add(skipped).saturating_add(1);
        for (col, field) in record.iter().enumerate() {
            if field.is_empty() {
                continue;
            }
            let col = u32::try_from(col + 1).map_err(|_| OfficeError::PayloadTooLarge)?;
            let cell = content(field)?;
            budget.cell(&cell)?;
            (rows, cols) = (row, cols.max(col));
            cells.push((row, col, cell));
        }
    }
    let mut sheet = sheet_of(rows, cols, &mut budget)?;
    sheet.name = Some("Sheet1".to_owned());
    sheet.cells = cells
        .into_iter()
        .map(|(row, col, cell)| (key(row, col), cell))
        .collect();
    let mut workbook = RawWorkbook::default();
    push_sheet(&mut workbook, sheet);
    Ok(workbook)
}

fn records(
    text: &str,
    separator: u8,
) -> impl Iterator<Item = Result<csv::StringRecord, csv::Error>> {
    csv::ReaderBuilder::new()
        .delimiter(separator)
        .has_headers(false)
        .flexible(true)
        .from_reader(text.as_bytes())
        .into_records()
}

/// The empty lines at `start`, which the reader skips and a sheet keeps as rows.
fn blank_lines(text: &[u8], start: u64) -> u32 {
    let mut at = usize::try_from(start).unwrap_or(usize::MAX);
    // The reader leaves the `\n` of the record before for the next one.
    if text.get(at) == Some(&b'\n') && at.checked_sub(1).and_then(|i| text.get(i)) == Some(&b'\r') {
        at += 1;
    }
    let mut count: u32 = 0;
    loop {
        match text.get(at..) {
            Some([b'\r', b'\n', ..]) => at += 2,
            Some([b'\r' | b'\n', ..]) => at += 1,
            _ => return count,
        }
        count = count.saturating_add(1);
    }
}

/// Of tab, semicolon and comma, the one that splits the most of the first records into the same
/// number of fields, and of two that split as many the first in that order: a comma stands in
/// numbers and in prose, a semicolon seldom, a tab almost never. A comma when none splits any.
fn separator(text: &str) -> u8 {
    let mut best = (0, b',');
    for separator in *b"\t;," {
        let mut widths = records(text, separator)
            .take(SNIFFED_RECORDS)
            .map_while(Result::ok)
            .map(|record| record.len())
            .filter(|width| *width > 1)
            .collect::<Vec<_>>();
        widths.sort_unstable();
        let even = widths
            .chunk_by(|a, b| a == b)
            .map(<[usize]>::len)
            .max()
            .unwrap_or(0);
        if even > best.0 {
            best = (even, separator);
        }
    }
    best.1
}

/// UTF-16 by its byte order mark, else UTF-8, else Windows-1252. NUL is in none of them.
fn decode(bytes: &[u8]) -> Result<Cow<'_, str>, OfficeError> {
    let wide = |rest: &[u8], unit: fn([u8; 2]) -> u16| {
        let pairs = rest.chunks_exact(2);
        if !pairs.remainder().is_empty() {
            return Err(OfficeError::Invalid);
        }
        let units = pairs.map(|pair| unit(pair.try_into().unwrap_or_default()));
        let text = char::decode_utf16(units)
            .collect::<Result<String, _>>()
            .map_err(|_| OfficeError::Invalid)?;
        // As in the other encodings, no text holds it. This also refuses UTF-32.
        if text.contains('\0') {
            return Err(OfficeError::UnsupportedMediaType);
        }
        Ok(Cow::Owned(text))
    };
    match bytes {
        [0xFF, 0xFE, rest @ ..] => wide(rest, u16::from_le_bytes),
        [0xFE, 0xFF, rest @ ..] => wide(rest, u16::from_be_bytes),
        // A NUL byte is a NUL character in both of the other encodings.
        _ if bytes.contains(&0) => Err(OfficeError::UnsupportedMediaType),
        _ => {
            let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
            Ok(std::str::from_utf8(bytes).map_or_else(
                |_| Cow::Owned(bytes.iter().map(|byte| windows_1252(*byte)).collect()),
                Cow::Borrowed,
            ))
        }
    }
}

fn windows_1252(byte: u8) -> char {
    const HIGH: [char; 32] = [
        '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8D}', 'Ž',
        '\u{8F}', '\u{90}', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '\u{9D}',
        'ž', 'Ÿ',
    ];
    usize::from(byte)
        .checked_sub(0x80)
        .and_then(|at| HIGH.get(at).copied())
        .unwrap_or(char::from(byte))
}

/// A plain JSON number that a double keeps is a number, `TRUE` and `FALSE` are booleans, and all
/// else is text.
fn content(field: &str) -> Result<RawCell, OfficeError> {
    Ok(match field {
        "TRUE" => RawCell::Bool(true),
        "FALSE" => RawCell::Bool(false),
        _ => match number(field) {
            Some(number) => RawCell::Number(number),
            None => literal(field)?,
        },
    })
}

fn number(field: &str) -> Option<f64> {
    let unsigned = field.strip_prefix('-').unwrap_or(field);
    let mantissa = unsigned.split(['e', 'E']).next()?;
    let digits = mantissa
        .bytes()
        .filter(u8::is_ascii_digit)
        .skip_while(|digit| *digit == b'0')
        .count();
    // The JSON reader skips spaces around a number, which would drop them from the cell.
    let bare = unsigned.starts_with(|c: char| c.is_ascii_digit())
        && unsigned.ends_with(|c: char| c.is_ascii_digit());
    if digits > MAX_DIGITS || !bare {
        return None;
    }
    // serde_json checks the form only: without float_roundtrip its value can be one bit off.
    serde_json::from_str::<serde_json::Number>(field).ok()?;
    let number = field.parse::<f64>().ok()?;
    // Below the smallest normal double a number loses its digits or turns into 0.
    let zero = mantissa.bytes().all(|b| !b.is_ascii_digit() || b == b'0');
    Some(number).filter(|number| number.is_normal() || zero)
}
