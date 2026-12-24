//! A document read as the neutral workbook, by the reading rules R1 to R9 (docs/sheets.md). This
//! module takes the stored parts out of yrs; achilles-sheet-codec applies the rules. An empty
//! document reads as [`crate::SEED`].

use std::collections::{BTreeMap, HashSet};
use std::fmt;

use achilles_sheet_codec::filter::read_filter;
use achilles_sheet_codec::limits::MAX_NESTED_BATCH_LEVELS;
use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};
use achilles_sheet_codec::{Border, Edge, Props, Scalar, SheetState, Style, Workbook, rules};
use yrs::updates::decoder::Decode;
use yrs::{Any, Array, ArrayRef, Doc, Map, MapRef, Out, ReadTxn, Transact, Update};

use crate::filter_source::Loaded;
use crate::schema::{MERGES, NAMES, ORDER, SETTINGS, SHEETS, STYLES};

/// A document that does not follow the sheet schema. It carries no document content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProjectError;

impl fmt::Display for ProjectError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("the document does not follow the sheet schema")
    }
}

impl std::error::Error for ProjectError {}

/// The workbook `doc` reads as.
pub fn project(doc: &Doc) -> Result<Workbook, ProjectError> {
    let txn = doc.transact();
    if txn.state_vector().is_empty() {
        let seed = achilles_crdt::new_document();
        let update = Update::decode_v1(crate::SEED).map_err(|_| ProjectError)?;
        seed.transact_mut()
            .apply_update(update)
            .map_err(|_| ProjectError)?;
        return read(&seed.transact()).map(RawWorkbook::assemble);
    }
    read(&txn).map(RawWorkbook::assemble)
}

fn read(txn: &impl ReadTxn) -> Result<RawWorkbook, ProjectError> {
    let mut workbook = RawWorkbook::default();
    if let Some(order) = txn.get_array(ORDER) {
        for item in order.iter(txn) {
            workbook.order.push(string(item)?);
        }
    }
    if let Some(sheets) = txn.get_map(SHEETS) {
        let mut seen = HashSet::new();
        for id in &workbook.order {
            if !seen.insert(id.as_str()) {
                continue;
            }
            match sheets.get(txn, id) {
                Some(Out::YMap(sheet)) => {
                    workbook.sheets.insert(id.clone(), read_sheet(txn, &sheet)?);
                }
                Some(_) => return Err(ProjectError),
                None => {}
            }
        }
    }
    if let Some(styles) = txn.get_map(STYLES) {
        for (id, value) in styles.iter(txn) {
            workbook.styles.insert(id.to_owned(), style(&any(value)?)?);
        }
    }
    if let Some(names) = txn.get_map(NAMES) {
        for (key, value) in names.iter(txn) {
            workbook.names.insert(key.to_owned(), string(value)?);
        }
    }
    if let Some(settings) = txn.get_map(SETTINGS) {
        workbook.locale = settings.get(txn, "locale").map(string).transpose()?;
        workbook.time_zone = settings.get(txn, "timeZone").map(string).transpose()?;
    }
    Ok(workbook)
}

fn read_sheet(txn: &impl ReadTxn, sheet: &MapRef) -> Result<RawSheet, ProjectError> {
    let value = |key: &str| sheet.get(txn, key).map(any).transpose();
    let text = |key: &str| sheet.get(txn, key).map(string).transpose();
    let frozen = |key: &str| match value(key)? {
        Some(value) => rules::frozen(number(&value)?).map_err(|_| ProjectError),
        None => Ok(0),
    };
    let mut merges = BTreeMap::new();
    match sheet.get(txn, MERGES) {
        Some(Out::YMap(stored)) => {
            for (first, last) in stored.iter(txn) {
                merges.insert(first.to_owned(), string(last)?);
            }
        }
        _ => return Err(ProjectError),
    }
    Ok(RawSheet {
        name: text("name")?,
        state: match text("state")? {
            Some(state) => SheetState::parse(&state).map_err(|_| ProjectError)?,
            None => SheetState::default(),
        },
        color: text("color")?,
        frozen_rows: frozen("frozenRows")?,
        frozen_cols: frozen("frozenCols")?,
        rows: list(txn, sheet, "rows", id)?,
        cols: list(txn, sheet, "cols", id)?,
        deleted_rows: list(txn, sheet, "deletedRows", id)?,
        deleted_cols: list(txn, sheet, "deletedCols", id)?,
        row_props: list(txn, sheet, "rowProps", |value| entry(value, props))?,
        col_props: list(txn, sheet, "colProps", |value| entry(value, props))?,
        cells: list(txn, sheet, "cells", |value| entry(value, cell))?,
        cell_styles: list(txn, sheet, "cellStyles", |value| {
            entry(value, |style| text_of(style).map(str::to_owned))
        })?,
        merges,
        filter: value("filter")?
            .map(|stored| read_filter(&mut Loaded::new(&stored)))
            .transpose()
            .map_err(|_| ProjectError)?,
    })
}

/// The batches of the list under `key`, joined.
fn list<T>(
    txn: &impl ReadTxn,
    sheet: &MapRef,
    key: &str,
    read: impl Fn(Any) -> Result<T, ProjectError>,
) -> Result<Vec<T>, ProjectError> {
    let Some(Out::YArray(batches)) = sheet.get(txn, key) else {
        return Err(ProjectError);
    };
    let mut items = Vec::new();
    for batch in batches.iter(txn) {
        let Out::YArray(batch) = batch else {
            return Err(ProjectError);
        };
        join(txn, &batch, 0, &read, &mut items)?;
    }
    Ok(items)
}

/// The items of one batch, a nested batch read in place.
fn join<T>(
    txn: &impl ReadTxn,
    batch: &ArrayRef,
    level: usize,
    read: &impl Fn(Any) -> Result<T, ProjectError>,
    items: &mut Vec<T>,
) -> Result<(), ProjectError> {
    for item in batch.iter(txn) {
        match item {
            Out::YArray(nested) if level < MAX_NESTED_BATCH_LEVELS => {
                join(txn, &nested, level + 1, read, items)?;
            }
            other => items.push(read(any(other)?)?),
        }
    }
    Ok(())
}

fn any(value: Out) -> Result<Any, ProjectError> {
    match value {
        Out::Any(any) => Ok(any),
        _ => Err(ProjectError),
    }
}

fn string(value: Out) -> Result<String, ProjectError> {
    id(any(value)?)
}

fn id(value: Any) -> Result<String, ProjectError> {
    text_of(&value).map(str::to_owned)
}

fn text_of(value: &Any) -> Result<&str, ProjectError> {
    match value {
        Any::String(text) => Ok(text),
        _ => Err(ProjectError),
    }
}

fn number(value: &Any) -> Result<f64, ProjectError> {
    match value {
        Any::Number(number) => number.as_f64().ok_or(ProjectError),
        _ => Err(ProjectError),
    }
}

/// The `[key, value]` pair of an entry list.
fn entry<T>(
    value: Any,
    read: impl Fn(&Any) -> Result<T, ProjectError>,
) -> Result<(String, T), ProjectError> {
    match value {
        Any::Array(pair) => match &*pair {
            [key, value] => Ok((text_of(key)?.to_owned(), read(value)?)),
            _ => Err(ProjectError),
        },
        _ => Err(ProjectError),
    }
}

fn cell(value: &Any) -> Result<RawCell, ProjectError> {
    Ok(match value {
        Any::Bool(flag) => RawCell::Bool(*flag),
        Any::Number(_) => RawCell::Number(number(value)?),
        Any::String(text) => RawCell::Text(text.to_string()),
        Any::Map(map) => {
            let field = |key: &str| text_of(map.get(key).ok_or(ProjectError)?).map(str::to_owned);
            RawCell::Array {
                formula: field("f")?,
                to: field("to")?,
            }
        }
        _ => return Err(ProjectError),
    })
}

fn scalar(value: &Any) -> Result<Scalar<'_>, ProjectError> {
    Ok(match value {
        Any::Bool(flag) => Scalar::Bool(*flag),
        Any::Number(_) => Scalar::Number(number(value)?),
        Any::String(text) => Scalar::Text(text),
        _ => return Err(ProjectError),
    })
}

fn props(value: &Any) -> Result<Props, ProjectError> {
    let Any::Map(map) = value else {
        return Err(ProjectError);
    };
    let mut props = Props::default();
    for (key, value) in map.iter() {
        props.set(key, scalar(value)?).map_err(|_| ProjectError)?;
    }
    Ok(props)
}

fn style(value: &Any) -> Result<Style, ProjectError> {
    let Any::Map(map) = value else {
        return Err(ProjectError);
    };
    let mut style = Style::default();
    for (key, value) in map.iter() {
        if key == "border" {
            style.border = Some(border(value)?);
        } else {
            style.set(key, scalar(value)?).map_err(|_| ProjectError)?;
        }
    }
    Ok(style)
}

fn border(value: &Any) -> Result<Border, ProjectError> {
    let Any::Map(sides) = value else {
        return Err(ProjectError);
    };
    let mut border = Border::default();
    for (side, value) in sides.iter() {
        let Any::Map(edge) = value else {
            return Err(ProjectError);
        };
        let style = scalar(edge.get("style").ok_or(ProjectError)?)?;
        let color = edge.get("color").map(scalar).transpose()?;
        let edge = Edge::new(style, color).map_err(|_| ProjectError)?;
        border.set(side, edge).map_err(|_| ProjectError)?;
    }
    Ok(border)
}
