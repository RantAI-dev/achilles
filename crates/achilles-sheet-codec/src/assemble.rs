//! A [`Workbook`] from its stored parts: reading rules R1 to R4, R7 and R8, with the merges and
//! arrays in [`crate::covers`] and the filter (R10) in [`crate::filter`].

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::axis::AxisIndex;
use crate::covers;
use crate::ids::split_key;
use crate::limits::MAX_SHEET_NAME_UTF16;
use crate::raw::{RawSheet, RawWorkbook};
use crate::{Axis, Name, Pos, Props, Sheet, Style, Workbook};

/// The name a sheet without one reads as.
const UNNAMED: &str = "Sheet";

impl RawWorkbook {
    /// The workbook these parts read as, by the reading rules.
    #[must_use]
    pub fn assemble(self) -> Workbook {
        let Self {
            order,
            mut sheets,
            styles,
            names,
            locale,
            time_zone,
        } = self;
        let mut unique = UniqueNames::default();
        let mut array_cells = 0;
        let mut read = Vec::new();
        for id in order {
            // Taking the sheet out makes an id that occurs twice read once.
            let Some(raw) = sheets.remove(&id) else {
                continue;
            };
            let name = unique.claim(raw.name.as_deref().unwrap_or(UNNAMED));
            read.push(sheet(id, name, raw, &styles, &mut array_cells));
        }
        let present: HashSet<&str> = read.iter().map(|sheet| sheet.id.as_str()).collect();
        let names = names
            .into_iter()
            .filter_map(|(key, formula)| {
                let (sheet, name) = match key.split_once('/') {
                    Some((sheet, name)) if present.contains(sheet) => {
                        (Some(sheet.to_owned()), name.to_owned())
                    }
                    Some(_) => return None,
                    None => (None, key),
                };
                Some(Name {
                    sheet,
                    name,
                    formula,
                })
            })
            .collect();
        Workbook {
            sheets: read,
            styles,
            names,
            locale,
            time_zone,
        }
    }
}

fn sheet(
    id: String,
    name: String,
    raw: RawSheet,
    styles: &BTreeMap<String, Style>,
    array_cells: &mut u64,
) -> Sheet {
    let rows = axis(raw.rows, &raw.deleted_rows);
    let cols = axis(raw.cols, &raw.deleted_cols);
    let row_index = AxisIndex::new(&rows);
    let col_index = AxisIndex::new(&cols);
    let position = |key: &str| {
        let (row, col) = split_key(key)?;
        Some(Pos::new(row_index.number(row)?, col_index.number(col)?))
    };

    // Collecting keeps the last entry of a key.
    let mut stored: BTreeMap<Pos, _> = raw
        .cells
        .into_iter()
        .filter_map(|(key, cell)| Some((position(&key)?, cell)))
        .collect();
    let mut cell_styles: BTreeMap<Pos, String> = raw
        .cell_styles
        .into_iter()
        .filter_map(|(key, style)| Some((position(&key)?, style)))
        .collect();
    cell_styles.retain(|_, style| styles.contains_key(style));

    let merges = covers::merges(&raw.merges, &row_index, &col_index);
    covers::drop_covered(&mut stored, &merges);
    let cells = covers::cells(stored, &merges, &row_index, &col_index, array_cells);

    let filter = raw
        .filter
        .and_then(|filter| filter.resolve(&row_index, &col_index));
    let row_props = props(raw.row_props, &row_index, styles);
    let col_props = props(raw.col_props, &col_index, styles);
    Sheet {
        id,
        name,
        state: raw.state,
        color: raw.color,
        frozen_rows: raw.frozen_rows,
        frozen_cols: raw.frozen_cols,
        rows,
        cols,
        row_props,
        col_props,
        cells,
        cell_styles,
        merges,
        filter,
    }
}

/// Every id once, where it occurs first.
fn axis(ids: Vec<String>, deleted: &[String]) -> Vec<Axis> {
    let deleted: HashSet<&str> = deleted.iter().map(String::as_str).collect();
    let mut seen = HashSet::with_capacity(ids.len());
    let first: Vec<bool> = ids.iter().map(|id| seen.insert(id.as_str())).collect();
    drop(seen);
    ids.into_iter()
        .zip(first)
        .filter(|(_, first)| *first)
        .map(|(id, _)| Axis {
            live: !deleted.contains(id.as_str()),
            id,
        })
        .collect()
}

/// The props of the live rows or columns that have any.
fn props(
    entries: Vec<(String, Props)>,
    axis: &AxisIndex<'_>,
    styles: &BTreeMap<String, Style>,
) -> BTreeMap<String, Props> {
    let mut props: BTreeMap<String, Props> = entries.into_iter().collect();
    props.retain(|id, props| {
        if props
            .style
            .as_ref()
            .is_some_and(|style| !styles.contains_key(style))
        {
            props.style = None;
        }
        axis.number(id).is_some() && *props != Props::default()
    });
    props
}

/// Sheet names made unique in tab order (R8).
#[derive(Default)]
struct UniqueNames {
    taken: HashSet<String>,
    /// The next number to try for a name seen before: the lower ones are taken for good.
    next: HashMap<String, u32>,
}

impl UniqueNames {
    fn claim(&mut self, name: &str) -> String {
        let mut claimed = name.to_owned();
        if self.taken.contains(&claimed.to_lowercase()) {
            let next = self.next.entry(name.to_owned()).or_insert(2);
            while self.taken.contains(&claimed.to_lowercase()) {
                claimed = numbered(name, *next);
                *next += 1;
            }
        }
        self.taken.insert(claimed.to_lowercase());
        claimed
    }
}

/// `name (n)`, the name cut so the whole stays within 31 UTF-16 units.
fn numbered(name: &str, n: u32) -> String {
    let suffix = format!(" ({n})");
    let room = MAX_SHEET_NAME_UTF16.saturating_sub(suffix.len());
    let mut units = 0;
    let mut head: String = name
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= room
        })
        .collect();
    head.push_str(&suffix);
    head
}
