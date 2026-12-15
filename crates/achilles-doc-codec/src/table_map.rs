//! ProseMirror `TableMap` grid occupancy: width accounting for both
//! `colspan` and descending `rowspan`s, plus the shared repair pass used by
//! `y_to_pm` and the sanitizers.

use serde_json::Value;

use crate::{PmNode, Repairs};

pub fn pm_int(node: &PmNode, name: &str) -> Option<i64> {
    node.attrs.get(name).and_then(Value::as_i64)
}

pub fn set_int(node: &mut PmNode, name: &str, value: i64) {
    node.attrs.insert(name.to_string(), Value::from(value));
}

/// Occupancy width of a table given per-row `(colspan, rowspan)` pairs.
/// Returns a value greater than `cap` as soon as the width exceeds it.
pub fn map_width(cells_by_row: &[Vec<(i64, i64)>], cap: i64) -> i64 {
    let mut occupied_until: Vec<i64> = Vec::new();
    let mut width: i64 = 0;
    for (row_idx, cells) in cells_by_row.iter().enumerate() {
        let row = row_idx as i64;
        let mut col: i64 = 0;
        for &(colspan, rowspan) in cells {
            while col < occupied_until.len() as i64 {
                match occupied_until.get(col as usize) {
                    Some(&until) if until > row => col += 1,
                    _ => break,
                }
            }
            let cs = colspan.clamp(0, 100_000);
            let rs = rowspan.clamp(0, 100_000);
            let end = col + cs;
            if end > width {
                width = end;
            }
            if width > cap {
                return width;
            }
            let until = row + rs;
            let needed = end as usize;
            if occupied_until.len() < needed {
                occupied_until.resize(needed, 0);
            }
            if let Some(slots) = occupied_until.get_mut(col as usize..end as usize) {
                for slot in slots {
                    if *slot < until {
                        *slot = until;
                    }
                }
            }
            col = end;
        }
    }
    width
}

fn cell_span(cell: &PmNode) -> (i64, i64) {
    (
        pm_int(cell, "colspan").unwrap_or(1).clamp(1, 100_000),
        pm_int(cell, "rowspan").unwrap_or(1).clamp(1, 100_000),
    )
}

/// Repairs a converted/sanitized `table` node to `Full` table limits:
/// row count, `rowspan` clamping to remaining rows, and `TableMap`
/// occupancy width (trimming crossing cells or dropping full ones).
pub fn repair_table_pm(table: &mut PmNode, repairs: &mut Repairs, max_rows: usize, max_cols: i64) {
    if table.content.len() > max_rows {
        let excess = table.content.len() - max_rows;
        table.content.truncate(max_rows);
        repairs.truncated_table_rows += excess;
    }
    let total_rows = table.content.len() as i64;
    // Clamp rowspan to the rows remaining below each cell.
    for (row_idx, row) in table.content.iter_mut().enumerate() {
        let remaining = total_rows - row_idx as i64;
        for cell in &mut row.content {
            if !matches!(cell.kind.as_str(), "tableCell" | "tableHeader") {
                continue;
            }
            let (_, rowspan) = cell_span(cell);
            if rowspan > remaining {
                set_int(cell, "rowspan", remaining.max(1));
                repairs.repaired_attrs += 1;
            }
        }
    }
    // Trim cells whose placement crosses the occupancy width limit.
    let mut occupied_until: Vec<i64> = Vec::new();
    for (row_idx, row) in table.content.iter_mut().enumerate() {
        let row_i = row_idx as i64;
        let mut col: i64 = 0;
        let mut remove: Vec<usize> = Vec::new();
        for (cell_idx, cell) in row.content.iter_mut().enumerate() {
            if !matches!(cell.kind.as_str(), "tableCell" | "tableHeader") {
                continue;
            }
            while col < occupied_until.len() as i64 {
                match occupied_until.get(col as usize) {
                    Some(&until) if until > row_i => col += 1,
                    _ => break,
                }
            }
            let (mut colspan, rowspan) = cell_span(cell);
            let remaining_cols = max_cols - col;
            if remaining_cols <= 0 {
                remove.push(cell_idx);
                repairs.truncated_table_cols += 1;
                continue;
            }
            if colspan > remaining_cols {
                colspan = remaining_cols;
                set_int(cell, "colspan", colspan);
                if let Some(Value::Array(widths)) = cell.attrs.get_mut("colwidth") {
                    widths.truncate(colspan as usize);
                }
                repairs.truncated_table_cols += 1;
            }
            let until = row_i + rowspan;
            let needed = (col + colspan) as usize;
            if occupied_until.len() < needed {
                occupied_until.resize(needed, 0);
            }
            if let Some(slots) = occupied_until.get_mut(col as usize..(col + colspan) as usize) {
                for slot in slots {
                    if *slot < until {
                        *slot = until;
                    }
                }
            }
            col += colspan;
        }
        if !remove.is_empty() {
            let mut kept: Vec<PmNode> = Vec::with_capacity(row.content.len());
            for (idx, node) in std::mem::take(&mut row.content).into_iter().enumerate() {
                if !remove.contains(&idx) {
                    kept.push(node);
                }
            }
            row.content = kept;
        }
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::map_width;

    #[test]
    fn rowspan_occupancy_counts_descending_cells() {
        // Row 0: two cells rowspan 2 in cols 0..2. Row 1 cell must land at col 2.
        let rows = vec![vec![(1, 2), (1, 2)], vec![(1, 1)]];
        assert_eq!(map_width(&rows, 1000), 3);
        // 70 single cells exceed a 50 cap.
        let wide = vec![vec![(1, 1); 70]];
        assert!(map_width(&wide, 50) > 50);
        assert_eq!(map_width(&wide, 100), 70);
    }
}
