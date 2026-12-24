//! `CalcBook` and `CalcSheet` of the web's `calc/types.ts` as they cross as JSON, and the
//! [`RawWorkbook`] they are. A value that breaks its rule in the codec is left out.

use std::collections::BTreeMap;

use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};
use achilles_sheet_codec::{Border, Edge, Props, Scalar, SheetState, Style, rules};
use serde::Deserialize;
use serde_json::Value;

/// A stored cell.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum Cell {
    Bool(bool),
    Number(f64),
    Text(String),
    Array { f: String, to: String },
}

impl Cell {
    /// The cell as the reading rules take it, or `None` for text a document does not hold.
    #[must_use]
    pub fn raw(self) -> Option<RawCell> {
        Some(match self {
            Self::Bool(flag) => RawCell::Bool(flag),
            Self::Number(number) => RawCell::Number(number),
            Self::Text(text) => {
                rules::cell_text(&text).ok()?;
                RawCell::Text(text)
            }
            Self::Array { f, to } => {
                rules::cell_text(&f).ok()?;
                RawCell::Array { formula: f, to }
            }
        })
    }
}

/// A `CalcSheet`; its cells are left out where only the structure crosses.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sheet {
    name: Option<String>,
    state: String,
    frozen_rows: f64,
    frozen_cols: f64,
    rows: Vec<String>,
    cols: Vec<String>,
    deleted_rows: Vec<String>,
    deleted_cols: Vec<String>,
    row_props: Vec<(String, Value)>,
    col_props: Vec<(String, Value)>,
    merges: Vec<(String, String)>,
    #[serde(default)]
    pub cells: Vec<(String, Cell)>,
    #[serde(default)]
    pub cell_styles: Vec<(String, String)>,
}

impl Sheet {
    /// Everything of the sheet but its cells and their styles.
    #[must_use]
    pub fn structure(self) -> RawSheet {
        let props = |entries: Vec<(String, Value)>| {
            entries
                .into_iter()
                .map(|(id, fields)| (id, props(&fields)))
                .collect()
        };
        RawSheet {
            name: self.name.filter(|name| rules::sheet_name(name).is_ok()),
            state: SheetState::parse(&self.state).unwrap_or_default(),
            color: None,
            frozen_rows: rules::frozen(self.frozen_rows).unwrap_or_default(),
            frozen_cols: rules::frozen(self.frozen_cols).unwrap_or_default(),
            rows: self.rows,
            cols: self.cols,
            deleted_rows: self.deleted_rows,
            deleted_cols: self.deleted_cols,
            row_props: props(self.row_props),
            col_props: props(self.col_props),
            cells: Vec::new(),
            cell_styles: Vec::new(),
            merges: self.merges.into_iter().collect(),
            // Nothing that runs as WebAssembly reads the filter yet.
            filter: None,
        }
    }
}

/// A `CalcBook`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    order: Vec<String>,
    styles: Vec<(String, Value)>,
    names: Vec<(String, String)>,
    locale: Option<String>,
    time_zone: Option<String>,
}

impl Book {
    /// The workbook of these sheets, by sheet id.
    #[must_use]
    pub fn raw(self, sheets: BTreeMap<String, RawSheet>) -> RawWorkbook {
        let setting = |value: Option<String>| value.filter(|one| rules::setting(one).is_ok());
        RawWorkbook {
            order: self.order,
            sheets,
            styles: self
                .styles
                .into_iter()
                .map(|(id, fields)| (id, style(&fields)))
                .collect(),
            names: self
                .names
                .into_iter()
                .filter(|(key, formula)| {
                    rules::name_key(key).is_ok() && rules::cell_text(formula).is_ok()
                })
                .collect(),
            locale: setting(self.locale),
            time_zone: setting(self.time_zone),
        }
    }
}

fn scalar(value: &Value) -> Option<Scalar<'_>> {
    match value {
        Value::Bool(flag) => Some(Scalar::Bool(*flag)),
        Value::Number(number) => number.as_f64().map(Scalar::Number),
        Value::String(text) => Some(Scalar::Text(text)),
        _ => None,
    }
}

fn entries(value: &Value) -> impl Iterator<Item = (&String, &Value)> {
    value.as_object().into_iter().flatten()
}

fn props(fields: &Value) -> Props {
    let mut props = Props::default();
    for (key, value) in entries(fields) {
        if let Some(value) = scalar(value) {
            // A field that breaks its rule is not set.
            let _ = props.set(key, value);
        }
    }
    props
}

fn style(fields: &Value) -> Style {
    let mut style = Style::default();
    for (key, value) in entries(fields) {
        if key == "border" {
            style.border = Some(border(value));
        } else if let Some(value) = scalar(value) {
            let _ = style.set(key, value);
        }
    }
    style
}

fn border(sides: &Value) -> Border {
    let mut border = Border::default();
    for (side, edge) in entries(sides) {
        let Some(kind) = edge.get("style").and_then(scalar) else {
            continue;
        };
        if let Ok(edge) = Edge::new(kind, edge.get("color").and_then(scalar)) {
            let _ = border.set(side, edge);
        }
    }
    border
}
