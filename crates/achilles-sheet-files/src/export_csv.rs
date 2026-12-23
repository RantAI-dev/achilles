//! One sheet as CSV, the way the download of Google Sheets writes it: the shown text of each cell,
//! comma and CRLF, UTF-8 without a byte order mark, quotes only where needed, no escaping of `=`.
//! It runs to the last row and the last column with a value, hidden ones included.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::time::Duration;

use achilles_office::{ChildLimits, OfficeError};
use achilles_sheet_calc::{CalcError, CellValue, evaluate};
use achilles_sheet_codec::Pos;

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
    let workbook = document::workbook(input)?;
    // Before the calculation: that is the long part.
    if !workbook.sheets.iter().any(|sheet| sheet.id == *sheet_id) {
        return Err(OfficeError::Invalid);
    }
    let values = evaluate(&workbook).map_err(calc_failed)?;
    let sheet = values
        .sheets
        .into_iter()
        .find(|sheet| sheet.id == *sheet_id)
        .ok_or(OfficeError::Invalid)?;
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
