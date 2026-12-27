//! One sheet as CSV, the way the download of Google Sheets writes it: the shown text of each cell,
//! comma and CRLF, UTF-8 without a byte order mark, quotes only where needed, no escaping of `=`.
//! A number without a format of its own is written with up to 15 digits, so none is lost.
//! It runs to the last row and the last column with a value, hidden ones included.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::time::Duration;

use achilles_office::{ChildLimits, OfficeError};
use achilles_sheet_calc::{CalcError, CellValue, evaluate, full_numbers};
use achilles_sheet_codec::{Pos, Workbook};

use crate::document;

/// The task name, with one argument: the id of the sheet.
pub const EXPORT_CSV: &str = "export-csv";

/// The size at which a CSV export stops (docs/ARCHITECTURE.md §4.6).
const MAX_CSV_BYTES: usize = 50 << 20;

/// What the child of this task may use.
pub const EXPORT_CSV_LIMITS: ChildLimits = ChildLimits {
    // A person waits for the download.
    wall: Duration::from_secs(20),
    // Room for the values of the largest workbook a document holds.
    heap_bytes: 768 << 20,
    output_bytes: MAX_CSV_BYTES as u64,
};

const END: &[u8] = b"\r\n";

/// The CSV of the sheet `args` names, calculated from the document state on `input`.
///
/// # Errors
///
/// [`OfficeError::Invalid`] for a state that is no sheet document, a sheet it does not have or a
/// workbook the engine does not calculate, and [`OfficeError::PayloadTooLarge`] above 50 MiB or
/// when the document leaves the calculation no room.
pub fn export_csv(args: &[String], input: &mut dyn Read) -> Result<Vec<u8>, OfficeError> {
    let [sheet_id] = args else {
        return Err(OfficeError::Internal(format!(
            "{EXPORT_CSV} takes one sheet id"
        )));
    };
    csv_of(&document::workbook(input)?, sheet_id)
}

/// The CSV of one sheet of `workbook`.
fn csv_of(workbook: &Workbook, sheet_id: &str) -> Result<Vec<u8>, OfficeError> {
    // Before the calculation: that is the long part.
    if !workbook.sheets.iter().any(|sheet| sheet.id == sheet_id) {
        return Err(OfficeError::Invalid);
    }
    let values = evaluate(workbook).map_err(calc_failed)?;
    let mut sheet = values
        .sheets
        .into_iter()
        .find(|sheet| sheet.id == sheet_id)
        .ok_or(OfficeError::Invalid)?;
    full_numbers(workbook, &mut sheet);
    write(&sheet.cells, MAX_CSV_BYTES)
}

/// The child's address space is the limit set on it, so a thread that no longer fits it is the
/// document taking too much. An engine that refuses or panics is the file's fault.
fn calc_failed(error: CalcError) -> OfficeError {
    match error {
        CalcError::NoThread(_) => OfficeError::PayloadTooLarge,
        CalcError::Engine(_) => OfficeError::Invalid,
    }
}

/// The cells as CSV of at most `limit` bytes.
fn write(cells: &BTreeMap<Pos, CellValue>, limit: usize) -> Result<Vec<u8>, OfficeError> {
    let last_row = cells.keys().map(|at| at.row).max().unwrap_or(0);
    let last_col = cells.keys().map(|at| at.col).max().unwrap_or(0);
    // The writer ends every row, the last one too, which the download does not.
    let sink = Capped::new(limit.saturating_add(END.len()));
    let mut writer = csv::WriterBuilder::new()
        .terminator(csv::Terminator::CRLF)
        .from_writer(sink);
    // Both walks are in row order, so each cell is met once. Every field adds a byte, so the
    // limit also bounds the walk over a wide and sparse sheet.
    let mut rest = cells.iter().peekable();
    for row in 1..=last_row {
        let mut fields = false;
        for col in 1..=last_col {
            let text = rest
                .next_if(|(at, _)| **at == Pos::new(row, col))
                .map_or("", |(_, cell)| cell.text.as_str());
            // The crate writes `""` for a row of one empty field; the download has an empty line.
            if last_col > 1 || !text.is_empty() {
                writer.write_field(text).map_err(too_large)?;
                fields = true;
            }
        }
        if fields {
            writer.write_record(None::<&[u8]>).map_err(too_large)?;
        } else {
            writer.flush().map_err(too_large)?;
            writer.get_ref().push(END).map_err(too_large)?;
        }
    }
    let mut csv = writer.into_inner().map_err(too_large)?.bytes.into_inner();
    if csv.ends_with(END) {
        csv.truncate(csv.len() - END.len());
    }
    if csv.len() > limit {
        return Err(OfficeError::PayloadTooLarge);
    }
    Ok(csv)
}

/// The rows all have the same number of fields, so only the sink can fail.
fn too_large<E>(_: E) -> OfficeError {
    OfficeError::PayloadTooLarge
}

/// Bytes up to a limit. The cell lets a line be added while the CSV writer holds the sink.
struct Capped {
    bytes: RefCell<Vec<u8>>,
    limit: usize,
}

impl Capped {
    const fn new(limit: usize) -> Self {
        Self {
            bytes: RefCell::new(Vec::new()),
            limit,
        }
    }

    fn push(&self, more: &[u8]) -> io::Result<()> {
        let mut bytes = self.bytes.borrow_mut();
        if more.len() > self.limit.saturating_sub(bytes.len()) {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        bytes.extend_from_slice(more);
        Ok(())
    }
}

impl Write for Capped {
    fn write(&mut self, more: &[u8]) -> io::Result<usize> {
        self.push(more)?;
        Ok(more.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use achilles_sheet_calc::Value;
    use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};
    use achilles_sheet_codec::{Props, Style};

    use super::*;

    fn cells(texts: &[(u32, u32, &str)]) -> BTreeMap<Pos, CellValue> {
        texts
            .iter()
            .map(|&(row, col, text)| {
                let value = CellValue {
                    value: Value::Text(text.to_owned()),
                    text: text.to_owned(),
                };
                (Pos::new(row, col), value)
            })
            .collect()
    }

    fn csv(texts: &[(u32, u32, &str)]) -> String {
        String::from_utf8(write(&cells(texts), 1_000).unwrap()).unwrap()
    }

    /// The CSV of one row: each cell with its number format, "" for none.
    fn exported(locale: &str, row: &[(RawCell, &str)]) -> String {
        let ids: Vec<String> = (1..=row.len()).map(|col| format!("c{col}")).collect();
        let mut sheet = RawSheet {
            rows: vec!["r1".to_owned()],
            cols: ids.clone(),
            ..RawSheet::default()
        };
        let mut book = RawWorkbook {
            order: vec!["s1".to_owned()],
            locale: Some(locale.to_owned()),
            ..RawWorkbook::default()
        };
        for (id, (content, format)) in ids.iter().zip(row) {
            let key = format!("r1:{id}");
            sheet.cells.push((key.clone(), content.clone()));
            sheet.cell_styles.push((key, id.clone()));
            let style = Style {
                num_fmt: (!format.is_empty()).then(|| (*format).to_owned()),
                ..Style::default()
            };
            book.styles.insert(id.clone(), style);
        }
        book.sheets.insert("s1".to_owned(), sheet);
        String::from_utf8(csv_of(&book.assemble(), "s1").unwrap()).unwrap()
    }

    #[test]
    fn a_general_number_is_written_with_up_to_15_digits() {
        let number = |number| (RawCell::Number(number), "");
        let row = [
            number(812_345_678_901.0),
            (RawCell::Number(-812_345_678_901.0), "General"),
            (RawCell::Number(1.000_000_000_1), "GENERAL"),
            (RawCell::Text("=0.1+0.2".to_owned()), ""),
            number(999_999_999_999_999.0),
            number(1_234_567_890_123_456.0),
            number(0.000_001),
            number(0.000_000_15),
            number(123_456_789_012.345),
            number(-0.0),
        ];
        assert_eq!(
            exported("en-US", &row),
            "812345678901,-812345678901,1.0000000001,0.3,999999999999999,\
             1.23456789012346E+15,0.000001,1.5E-7,123456789012.345,0"
        );
    }

    #[test]
    fn a_general_number_takes_an_exponent_below_a_millionth_and_from_1e15() {
        let number = |number| (RawCell::Number(number), "");
        let row = [
            number(0.000_000_000_000_01),
            number(-0.000_000_999_999_999_999_999),
            number(0.000_123_456_789_012_345),
            number(1e15),
        ];
        assert_eq!(
            exported("en-US", &row),
            "1E-14,-9.99999999999999E-7,0.000123456789012345,1E+15"
        );
    }

    #[test]
    fn every_general_number_comes_in_again_as_the_number_the_file_shows() {
        let number = |number| (RawCell::Number(number), "");
        let formula = |text: &str| (RawCell::Text(text.to_owned()), "");
        let row = [
            formula("=1/3"),
            formula("=2/3"),
            formula("=1/7"),
            number(0.000_001_234_567_890_123),
            number(0.000_000_999_999_999_999_999),
            number(999_999_999_999_999.0),
            // Below 1e15 itself, and 1e15 at 15 digits: the exponent is that of the rounded number.
            number(999_999_999_999_999.9),
            number(1e15),
        ];
        let file = exported("en-US", &row);
        assert_eq!(
            file,
            "0.333333333333333,0.666666666666667,0.142857142857143,0.000001234567890123,\
             9.99999999999999E-7,999999999999999,1E+15,1E+15"
        );
        let shown: Vec<RawCell> = file
            .split(',')
            .map(|field| RawCell::Number(field.parse().unwrap()))
            .collect();
        let book = crate::import_csv::read(file.as_bytes()).unwrap();
        let sheet = book.sheets.values().next().unwrap();
        let read: Vec<RawCell> = sheet.cells.iter().map(|(_, cell)| cell.clone()).collect();
        assert_eq!(read, shown);
    }

    #[test]
    fn the_general_format_of_a_row_or_a_column_counts_too() {
        let styled = |id: &str| Props {
            style: Some(id.to_owned()),
            ..Props::default()
        };
        let number = RawCell::Number(812_345_678_901.0);
        let mut sheet = RawSheet {
            rows: vec!["r1".to_owned(), "r2".to_owned()],
            cols: vec!["c1".to_owned(), "c2".to_owned()],
            row_props: vec![("r1".to_owned(), styled("general"))],
            col_props: vec![("c2".to_owned(), styled("money"))],
            ..RawSheet::default()
        };
        for key in ["r1:c1", "r1:c2", "r2:c1", "r2:c2"] {
            sheet.cells.push((key.to_owned(), number.clone()));
        }
        // A style that is gone counts as none.
        sheet.cell_styles = vec![("r2:c1".to_owned(), "gone".to_owned())];
        let mut book = RawWorkbook {
            order: vec!["s1".to_owned()],
            ..RawWorkbook::default()
        };
        for (id, format) in [("general", "General"), ("money", "#,##0.00")] {
            let style = Style {
                num_fmt: Some(format.to_owned()),
                ..Style::default()
            };
            book.styles.insert(id.to_owned(), style);
        }
        book.sheets.insert("s1".to_owned(), sheet);
        let csv = csv_of(&book.assemble(), "s1").unwrap();
        assert_eq!(
            String::from_utf8(csv).unwrap(),
            "812345678901,812345678901\r\n812345678901,\"812,345,678,901.00\""
        );
    }

    #[test]
    fn a_formula_result_and_the_smallest_numbers_keep_their_digits() {
        let row = [
            (RawCell::Text("=1234567890.123456789".to_owned()), ""),
            (RawCell::Number(5e-324), ""),
            // Its 15 digits are below the smallest normal double, which imports as text.
            (RawCell::Number(f64::MIN_POSITIVE), ""),
        ];
        assert_eq!(
            exported("en-US", &row),
            "1234567890.12346,5E-324,2.2250738585072E-308"
        );
    }

    #[test]
    fn a_general_number_keeps_its_point_in_every_locale() {
        let row = [(RawCell::Number(1_234_567_890.25), "")];
        assert_eq!(exported("id-ID", &row), "1234567890.25");
    }

    #[test]
    fn a_number_with_its_own_format_goes_out_as_shown() {
        let row = [(RawCell::Number(812_345_678_901.0), "#,##0.00")];
        assert_eq!(exported("en-US", &row), "\"812,345,678,901.00\"");
    }

    #[test]
    fn a_calculation_without_room_is_too_large_and_one_the_engine_refuses_invalid() {
        let no_thread = CalcError::NoThread(String::new());
        assert_eq!(calc_failed(no_thread), OfficeError::PayloadTooLarge);
        let refused = CalcError::Engine(String::new());
        assert_eq!(calc_failed(refused), OfficeError::Invalid);
    }

    #[test]
    fn a_field_is_quoted_only_where_it_has_to_be() {
        let row = [
            (1, 1, "a,b"),
            (1, 2, "say \"hi\""),
            (1, 3, "two\nlines"),
            (1, 4, "cr\r"),
            (1, 5, " spaced "),
            (1, 6, "=1+1"),
            (1, 7, "naïve ✓"),
        ];
        assert_eq!(
            csv(&row),
            "\"a,b\",\"say \"\"hi\"\"\",\"two\nlines\",\"cr\r\", spaced ,=1+1,naïve ✓"
        );
    }

    #[test]
    fn rows_and_columns_run_to_the_last_value_and_no_line_ends_the_file() {
        assert_eq!(csv(&[(2, 2, "b"), (4, 1, "a")]), ",\r\n,b\r\n,\r\na,");
        assert_eq!(csv(&[]), "");
    }

    #[test]
    fn an_empty_row_of_a_single_column_is_an_empty_line() {
        assert_eq!(csv(&[(2, 1, "b"), (4, 1, "d")]), "\r\nb\r\n\r\nd");
        assert_eq!(csv(&[(1, 1, "a"), (2, 1, "")]), "a\r\n");
    }

    #[test]
    fn a_line_break_at_the_end_of_the_last_field_stays() {
        assert_eq!(csv(&[(1, 1, "a\r\n")]), "\"a\r\n\"");
    }

    #[test]
    fn a_file_of_the_limit_passes_and_one_byte_more_does_not() {
        let two_rows = cells(&[(1, 1, "abc"), (2, 1, "de")]);
        assert_eq!(write(&two_rows, 7).unwrap(), b"abc\r\nde");
        assert_eq!(write(&two_rows, 6), Err(OfficeError::PayloadTooLarge));
        // One column, so the empty line goes past the CSV writer.
        let blank_first = cells(&[(3, 1, "a")]);
        assert_eq!(write(&blank_first, 2), Err(OfficeError::PayloadTooLarge));
    }

    #[test]
    fn a_far_corner_stops_at_the_limit_without_walking_the_grid() {
        let corner = cells(&[(1_048_576, 16_384, "x")]);
        assert_eq!(write(&corner, 1_000_000), Err(OfficeError::PayloadTooLarge));
    }
}
