//! The neutral workbook: what a sheet document reads as after the reading rules. The web compares
//! its own reading with this JSON, so the shape is fixed:
//!
//! ```json
//! { "sheets": [ { "id": "s1", "name": "Sheet1", "state": "visible", "color": "#ff0000",
//!                 "frozenRows": 0, "frozenCols": 0,
//!                 "rows": ["r1", "~r2"], "cols": ["c1"],
//!                 "rowProps": { "r1": { "size": 30, "hidden": true, "style": "st1" } }, "colProps": {},
//!                 "cells": { "1:1": 2, "2:1": "text", "3:1": true, "4:1": { "f": "=1" },
//!                            "5:1": { "f": "=1", "to": "6:1" } },
//!                 "cellStyles": { "1:1": "st1" },
//!                 "merges": [ { "top": 1, "left": 1, "bottom": 2, "right": 2 } ],
//!                 "filter": { "area": { "top": 1, "left": 1, "bottom": 9, "right": 2 },
//!                             "cols": { "2": { "show": [ "a" ], "if": { "is": "notEmpty" } } } } } ],
//!   "styles": { "st1": { "bold": true } },
//!   "names": [ { "sheet": "s1", "name": "tax", "formula": "=1" } ],
//!   "locale": "en-US", "timeZone": "Asia/Jakarta" }
//! ```
//!
//! An axis lists every id once, in order; a deleted one is written `~id` (`~` is not an id
//! character). `cells`, `cellStyles` and `merges` use live 1-based positions, `rowProps` and
//! `colProps` the ids of live rows and columns. A literal text is a JSON string and a formula an
//! object. `color`, `locale`, `timeZone`, a name's `sheet` and unset style fields are left out;
//! the other keys are always written. `names` is in the code point order of the stored keys
//! (`name` or `sheetId/name`). `filter` is left out of a sheet without one. Its `area` starts at the
//! header row and ends at the last row, also when none is stored, and `cols` is by the 1-based
//! column of the sheet, each condition as stored (docs/sheets.md, "Filter").
use std::collections::BTreeMap;

use serde::{Serialize, Serializer};

use crate::filter::Filter;

/// A live 1-based position, row first. It serializes as `"row:col"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Pos {
    pub row: u32,
    pub col: u32,
}

impl Pos {
    #[must_use]
    pub const fn new(row: u32, col: u32) -> Self {
        Self { row, col }
    }
}

impl Serialize for Pos {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&format_args!("{}:{}", self.row, self.col))
    }
}

/// A rectangle of live positions, both corners included.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Area {
    pub top: u32,
    pub left: u32,
    pub bottom: u32,
    pub right: u32,
}

/// One row or column id of an axis. It serializes as `"id"`, or `"~id"` when deleted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Axis {
    pub id: String,
    pub live: bool,
}

impl Serialize for Axis {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if self.live {
            serializer.serialize_str(&self.id)
        } else {
            serializer.collect_str(&format_args!("~{}", self.id))
        }
    }
}

/// What a cell holds.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum CellContent {
    Number(f64),
    Bool(bool),
    /// Literal text, without the leading `'` of its stored form.
    Text(String),
    /// A formula as stored, starting with `=`.
    Formula {
        #[serde(rename = "f")]
        formula: String,
    },
    /// An array formula anchored at its cell. `to` equals the anchor when the array is its anchor
    /// cell only.
    Array {
        #[serde(rename = "f")]
        formula: String,
        to: Pos,
    },
}

/// The props of one row or column.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Props {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<f64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
}

/// One side of a border.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Edge {
    pub style: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

/// The borders of a style.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Border {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top: Option<Edge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right: Option<Edge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bottom: Option<Edge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left: Option<Edge>,
}

/// One entry of the style table. The empty style is the plain one.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Style {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub num_fmt: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub bold: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub italic: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub underline: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub strike: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub wrap: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fill: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub v_align: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub border: Option<Border>,
}

/// A defined name.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Name {
    /// The sheet a name is scoped to; `None` for a workbook-wide one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheet: Option<String>,
    pub name: String,
    pub formula: String,
}

/// Whether a sheet tab shows.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SheetState {
    #[default]
    Visible,
    Hidden,
}

/// One sheet of the workbook.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sheet {
    pub id: String,
    /// The name, made unique in tab order.
    pub name: String,
    pub state: SheetState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    pub frozen_rows: u32,
    pub frozen_cols: u32,
    /// Every row id once, in order, deleted ones included.
    pub rows: Vec<Axis>,
    pub cols: Vec<Axis>,
    /// By the id of a live row.
    pub row_props: BTreeMap<String, Props>,
    pub col_props: BTreeMap<String, Props>,
    pub cells: BTreeMap<Pos, CellContent>,
    /// The style id of a cell; the style is in [`Workbook::styles`].
    pub cell_styles: BTreeMap<Pos, String>,
    /// In the order of first row, then first column.
    pub merges: Vec<Area>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter: Option<Filter>,
}

/// The neutral workbook.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Workbook {
    /// In tab order.
    pub sheets: Vec<Sheet>,
    pub styles: BTreeMap<String, Style>,
    pub names: Vec<Name>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locale: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

/// What a token points at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resolved {
    /// `sheet` is an index into [`Workbook::sheets`].
    Cell { sheet: usize, at: Pos },
    /// Whole columns span rows 1 to [`crate::limits::MAX_REF_ROW`], whole rows columns 1 to
    /// [`crate::limits::MAX_REF_COL`].
    Area { sheet: usize, area: Area },
    /// `#REF!`.
    Ref,
}
