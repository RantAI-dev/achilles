//! An XLSX file as a new workbook.

use achilles_office::{Dropped, OfficeError};
use achilles_sheet_codec::raw::RawWorkbook;

use crate::left_out::LeftOut;
use crate::{xlsx_cells, xlsx_package};

/// The importer and the formula parser recurse with what they read.
const STACK_BYTES: usize = 256 << 20;

pub(crate) fn read(file: Vec<u8>) -> Result<(RawWorkbook, Vec<Dropped>), OfficeError> {
    std::thread::Builder::new()
        .stack_size(STACK_BYTES)
        .spawn(move || convert(&file))
        .map_err(|error| OfficeError::Internal(format!("no thread for the import: {error}")))?
        .join()
        // The importer panics on some files that are not what they say.
        .unwrap_or(Err(OfficeError::Invalid))
}

fn convert(file: &[u8]) -> Result<(RawWorkbook, Vec<Dropped>), OfficeError> {
    let mut dropped = LeftOut::default();
    let prepared = xlsx_package::prepare(file, &mut dropped)?;
    let book = ironcalc::import::load_from_xlsx_bytes(&prepared.package, "import", "en", "UTC")
        .map_err(|_| OfficeError::Invalid)?;
    drop(prepared.package);
    let workbook = xlsx_cells::workbook(&book, prepared.date1904, prepared.lookups, &mut dropped)?;
    Ok((workbook, dropped.into_list()))
}
