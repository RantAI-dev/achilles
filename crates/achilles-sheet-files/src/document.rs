//! The workbook of a stored Sheet document.

use std::io::Read;

use achilles_office::OfficeError;
use achilles_sheet_codec::Workbook;
use achilles_sheets::project;
use yrs::updates::decoder::Decode;
use yrs::{Transact, Update};

/// Reads the whole state of a document, the bytes of its state route.
pub(crate) fn workbook(input: &mut dyn Read) -> Result<Workbook, OfficeError> {
    let mut state = Vec::new();
    input
        .read_to_end(&mut state)
        .map_err(|error| OfficeError::Internal(error.to_string()))?;
    let update = Update::decode_v1(&state).map_err(|_| OfficeError::Invalid)?;
    let doc = achilles_crdt::new_document();
    doc.transact_mut()
        .apply_update(update)
        .map_err(|_| OfficeError::Invalid)?;
    project(&doc).map_err(|_| OfficeError::Invalid)
}
