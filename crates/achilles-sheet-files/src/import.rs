//! A file read into the first update of a new sheet document, answered as an
//! [`ImportPayload`].

use std::io::Read;
use std::time::Duration;

use achilles_office::{ChildLimits, ImportPayload, OfficeError, OfficeFormat};

use crate::first_update::first_update;
use crate::{import_csv, import_xlsx};

/// The task name, with one argument: the format, `csv` or `xlsx`.
pub const IMPORT_SHEET: &str = "import-sheet";

/// What the child of this task may use.
pub const IMPORT_SHEET_LIMITS: ChildLimits = ChildLimits {
    // The import is a job a person waits for, not a request.
    wall: Duration::from_secs(60),
    // Room for the file, the workbook and the largest document.
    heap_bytes: 1 << 30,
    output_bytes: 32 << 20,
};

/// The file on `input` as a sheet document.
///
/// # Errors
///
/// [`OfficeError::UnsupportedMediaType`] for a file of another kind,
/// [`OfficeError::PayloadTooLarge`] for one above the limits of its format or of a sheet document,
/// and [`OfficeError::Invalid`] for one that does not read.
pub fn import_sheet(args: &[String], input: &mut dyn Read) -> Result<Vec<u8>, OfficeError> {
    let format = match args {
        [format] if format == "csv" => OfficeFormat::Csv,
        [format] if format == "xlsx" => OfficeFormat::Xlsx,
        _ => {
            return Err(OfficeError::Internal(format!(
                "{IMPORT_SHEET} takes a format"
            )));
        }
    };
    let most = format.limits().max_compressed_bytes;
    let mut file = Vec::new();
    input
        .take(most.saturating_add(1))
        .read_to_end(&mut file)
        .map_err(|error| OfficeError::Internal(format!("could not read the input: {error}")))?;
    if file.len() as u64 > most {
        return Err(OfficeError::PayloadTooLarge);
    }
    let (workbook, dropped) = match format {
        OfficeFormat::Xlsx => import_xlsx::read(file)?,
        // A CSV file holds nothing a sheet document does not.
        _ => (import_csv::read(&file)?, Vec::new()),
    };
    let answer = ImportPayload {
        dropped,
        payload: first_update(&workbook)?,
    };
    answer.encode()
}
