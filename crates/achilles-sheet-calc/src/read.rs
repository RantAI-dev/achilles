//! The values of a calculated model, with their texts.

use std::collections::BTreeMap;

use achilles_sheet_codec::{Axis, Pos, Sheet, Workbook};
use ironcalc_base::Model;
use ironcalc_base::cell::CellValue as EngineValue;
use ironcalc_base::locale::get_locale;
use ironcalc_base::number_format::format_number;
use ironcalc_base::types::CellType;

use crate::general::{is_general, shown_number};
use crate::{CellValue, SheetValues, Value, Values};

/// The errors a spreadsheet shows, and the one for a cycle. The engine has others for what it
/// cannot parse or does not have.
const ERRORS: [&str; 10] = [
    "#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#N/A", "#NUM!", "#SPILL!", "#CALC!",
    "#CIRC!",
];

pub(crate) fn read(workbook: &Workbook, model: &Model<'_>) -> Result<Values, String> {
    let mut sheets: Vec<SheetValues> = workbook
        .sheets
        .iter()
        .map(|sheet| SheetValues {
            id: sheet.id.clone(),
            cells: BTreeMap::new(),
        })
        .collect();
    let formats: Vec<Formats<'_>> = workbook.sheets.iter().map(Formats::new).collect();
    let locale = locale(workbook.locale.as_deref());
    for found in model.get_all_cells() {
        let (engine, row, column) = (found.index, found.row, found.column);
        let index = usize::try_from(engine).map_err(|error| error.to_string())?;
        let (Ok(at_row), Ok(at_col)) = (u32::try_from(row), u32::try_from(column)) else {
            continue;
        };
        let at = Pos::new(at_row, at_col);
        let value = match model.get_cell_value_by_index(engine, row, column)? {
            EngineValue::None => continue,
            EngineValue::Boolean(flag) => Value::Bool(flag),
            EngineValue::Number(number) if number.is_finite() => Value::Number(number),
            EngineValue::Number(_) => error("#NUM!"),
            EngineValue::String(text) => {
                if model.get_cell_type(engine, row, column)? == CellType::ErrorValue {
                    error(&text)
                } else {
                    Value::Text(text)
                }
            }
        };
        let text = match &value {
            Value::Number(number) => {
                let format = formats
                    .get(index)
                    .map_or("general", |sheet| sheet.of(workbook, at));
                if is_general(format) {
                    shown_number(*number, workbook.locale.as_deref())
                } else {
                    format_number(*number, format, locale).text
                }
            }
            Value::Bool(flag) => if *flag { "TRUE" } else { "FALSE" }.to_owned(),
            Value::Text(text) => text.clone(),
            Value::Error { error } => error.clone(),
        };
        if let Some(sheet) = sheets.get_mut(index) {
            sheet.cells.insert(at, CellValue { value, text });
        }
    }
    Ok(Values { sheets })
}

fn error(engine: &str) -> Value {
    let shown = if ERRORS.contains(&engine) {
        engine
    } else {
        "#NAME?"
    };
    Value::Error {
        error: shown.to_owned(),
    }
}

/// The locale the engine formats a number in: the workbook's, its language's, or English.
fn locale(asked: Option<&str>) -> &str {
    let asked = asked.unwrap_or("en");
    let language = asked.split(['-', '_']).next().unwrap_or(asked);
    [asked, language]
        .into_iter()
        .find(|id| get_locale(id).is_ok())
        .unwrap_or("en")
}

/// Where the number format of a cell of one sheet comes from.
pub(crate) struct Formats<'a> {
    sheet: &'a Sheet,
    rows: Vec<&'a str>,
    cols: Vec<&'a str>,
}

impl<'a> Formats<'a> {
    pub(crate) fn new(sheet: &'a Sheet) -> Self {
        let live = |axis: &'a [Axis]| {
            axis.iter()
                .filter(|one| one.live)
                .map(|one| one.id.as_str())
                .collect()
        };
        Self {
            sheet,
            rows: live(&sheet.rows),
            cols: live(&sheet.cols),
        }
    }

    /// The format of the cell's own style, else of its row's, else of its column's.
    pub(crate) fn of<'w>(&self, workbook: &'w Workbook, at: Pos) -> &'w str {
        let of_axis = |ids: &[&str], number: u32, props: &'a BTreeMap<_, _>| {
            let id = *ids.get(usize::try_from(number).ok()?.checked_sub(1)?)?;
            let props: &achilles_sheet_codec::Props = props.get(id)?;
            props.style.as_ref()
        };
        self.sheet
            .cell_styles
            .get(&at)
            .or_else(|| of_axis(&self.rows, at.row, &self.sheet.row_props))
            .or_else(|| of_axis(&self.cols, at.col, &self.sheet.col_props))
            .and_then(|id| workbook.styles.get(id)?.num_fmt.as_deref())
            .unwrap_or("general")
    }
}
