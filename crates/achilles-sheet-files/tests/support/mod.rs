//! Shared by the import tests: run the task and read its answer back.
#![allow(dead_code, reason = "shared: each test binary uses a subset")]

pub mod hostile;
pub mod package;

use std::io::Cursor;

use achilles_office::{Dropped, ImportPayload, OfficeError};
use achilles_sheet_calc::{Value, evaluate};
use achilles_sheet_codec::{CellContent, Pos, Sheet, Style, Workbook};
use achilles_sheet_files::import_sheet;
use yrs::updates::decoder::Decode;
use yrs::{Transact, Update};

pub struct Imported {
    pub dropped: Vec<Dropped>,
    pub update: Vec<u8>,
    pub workbook: Workbook,
}

impl Imported {
    pub fn sheet(&self, name: &str) -> &Sheet {
        let found = self.workbook.sheets.iter().find(|s| s.name == name);
        found.unwrap_or_else(|| panic!("no sheet {name}"))
    }

    pub fn first(&self) -> &Sheet {
        &self.workbook.sheets[0]
    }

    /// The style of the cell, the plain one when it has none.
    pub fn style(&self, sheet: &Sheet, a1: &str) -> Style {
        self.style_at(sheet, pos(a1))
    }

    pub fn style_at(&self, sheet: &Sheet, at: Pos) -> Style {
        let id = sheet.cell_styles.get(&at);
        id.map_or_else(Style::default, |id| self.workbook.styles[id].clone())
    }

    /// The calculated value of a cell of the sheet at `index`.
    pub fn value(&self, index: usize, a1: &str) -> Value {
        let values = evaluate(&self.workbook).unwrap();
        values.sheets[index].cells[&pos(a1)].value.clone()
    }

    pub fn dropped(&self, feature: &str) -> u64 {
        let found = self.dropped.iter().find(|one| one.feature == feature);
        found.map_or(0, |one| one.count)
    }
}

pub fn pos(a1: &str) -> Pos {
    let digits = a1.find(|c: char| c.is_ascii_digit()).unwrap();
    let col = a1[..digits]
        .bytes()
        .fold(0, |col, b| col * 26 + u32::from(b - b'A' + 1));
    Pos::new(a1[digits..].parse().unwrap(), col)
}

pub fn cell<'a>(sheet: &'a Sheet, a1: &str) -> Option<&'a CellContent> {
    sheet.cells.get(&pos(a1))
}

pub fn text(value: &str) -> CellContent {
    CellContent::Text(value.to_owned())
}

pub fn number(value: f64) -> CellContent {
    CellContent::Number(value)
}

pub fn import(format: &str, bytes: &[u8]) -> Result<Imported, OfficeError> {
    let out = import_sheet(&[format.to_owned()], &mut Cursor::new(bytes))?;
    let answer = ImportPayload::decode(out).unwrap();
    let doc = achilles_crdt::new_document();
    let decoded = Update::decode_v1(&answer.payload).unwrap();
    doc.transact_mut().apply_update(decoded).unwrap();
    let workbook = achilles_sheets::project(&doc).unwrap();
    Ok(Imported {
        dropped: answer.dropped,
        update: answer.payload,
        workbook,
    })
}

pub fn fixture(name: &str) -> Imported {
    let path = format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
    let format = name.rsplit('.').next().unwrap();
    import(format, &std::fs::read(path).unwrap()).unwrap()
}

impl package::Package {
    pub fn import(&self) -> Result<Imported, OfficeError> {
        import("xlsx", &self.zip())
    }
}
