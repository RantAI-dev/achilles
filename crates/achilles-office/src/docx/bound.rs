//! How large the XML of a written document can get, so that a caller can refuse the pictures that
//! would not fit beside it before it reads one of them.

use achilles_doc_codec::PmNode;
use serde_json::Value;

/// Styles, content types and relationships of the package.
const PACKAGE_BYTES: u64 = 65_536;
/// The markup of one node or mark beside its text: a paragraph, a run, a list's `w:num`.
const NODE_BYTES: u64 = 256;
/// The markup of a drawing.
const PICTURE_BYTES: u64 = 2_048;
/// The properties and the empty paragraph of one cell.
const CELL_BYTES: u64 = 256;
/// The most columns Word takes, which the writer refuses to pass.
const MAX_COLUMNS: u64 = 63;
/// The longest an escaped byte gets, `&quot;`.
const ESCAPED: u64 = 6;
/// A tab or a newline closes a text element and opens the next around its own.
const BREAK_BYTES: u64 = 64;

/// Never less than the bytes of the parts [`super::write_docx`] makes of `doc`, pictures apart.
#[must_use]
pub fn xml_bound(doc: &PmNode) -> u64 {
    let mut total = PACKAGE_BYTES;
    let mut stack = vec![doc];
    while let Some(node) = stack.pop() {
        total = total.saturating_add(match node.kind.as_str() {
            "image" => PICTURE_BYTES,
            // A row is filled up to the width of its table, which the cells of other rows set.
            "table" => (node.content.len() as u64 + 1).saturating_mul(width(node) * CELL_BYTES),
            _ => NODE_BYTES,
        });
        if let Some(text) = &node.text {
            total = total.saturating_add(text_bytes(text));
        }
        total = total.saturating_add(values(node.attrs.values()));
        for mark in &node.marks {
            total = total.saturating_add(NODE_BYTES + values(mark.attrs.values()));
        }
        stack.extend(&node.content);
    }
    total
}

fn text_bytes(text: &str) -> u64 {
    let breaks = text
        .bytes()
        .filter(|byte| matches!(byte, b'\t' | b'\n' | b'\r'))
        .count() as u64;
    (text.len() as u64 * ESCAPED).saturating_add(breaks * BREAK_BYTES)
}

fn values<'a>(values: impl Iterator<Item = &'a Value>) -> u64 {
    values
        .filter_map(Value::as_str)
        .map(|value| value.len() as u64 * ESCAPED)
        .sum()
}

/// Never less than the columns of the grid: the widest row, and every cell that reaches down
/// into another row.
fn width(table: &PmNode) -> u64 {
    let span = |cell: &PmNode, name: &str| {
        cell.attrs
            .get(name)
            .and_then(Value::as_u64)
            .map_or(1, |value| value.clamp(1, MAX_COLUMNS))
    };
    let (mut widest, mut hanging) = (1, 0_u64);
    for row in &table.content {
        let mut own = 0_u64;
        for cell in &row.content {
            own = own.saturating_add(span(cell, "colspan"));
            if span(cell, "rowspan") > 1 {
                hanging = hanging.saturating_add(span(cell, "colspan"));
            }
        }
        widest = widest.max(own);
    }
    widest.saturating_add(hanging).min(MAX_COLUMNS)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use std::collections::BTreeMap;
    use std::io::Read;

    use serde_json::json;

    use super::*;

    /// The bytes of every part of the written package, unpacked.
    fn written(doc: &PmNode) -> u64 {
        let bytes = crate::docx::write_docx(doc, BTreeMap::new(), u64::MAX)
            .unwrap()
            .bytes;
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        (0..zip.len())
            .map(|at| {
                let mut part = Vec::new();
                zip.by_index(at).unwrap().read_to_end(&mut part).unwrap();
                part.len() as u64
            })
            .sum()
    }

    #[test]
    fn what_is_written_stays_under_the_bound() {
        let cell = |rowspan: u64, colspan: u64| {
            json!({ "type": "tableHeader", "attrs": { "rowspan": rowspan, "colspan": colspan },
                "content": [{ "type": "paragraph" }] })
        };
        let hanging = json!({ "type": "table", "content": [
            { "type": "tableRow", "content": [cell(3, 1), cell(1, 40)] },
            { "type": "tableRow", "content": [cell(1, 50)] },
            { "type": "tableRow", "content": [] },
        ] });
        let marks = json!([{ "type": "link", "attrs": { "href": "https://example.com/a?b=\"'<>&",
            "title": "\"\"\"<<<&&&" } }, { "type": "bold" }, { "type": "italic" },
            { "type": "strike" }, { "type": "underline" }]);
        let text = json!({ "type": "text", "text": "\t\n\r\"<>&".repeat(2_000), "marks": marks });
        let item = json!({ "type": "listItem", "content": [{ "type": "paragraph" }] });
        let list = json!({ "type": "orderedList", "content": [item] });
        let doc: PmNode = serde_json::from_value(json!({ "type": "doc", "content": [
            hanging,
            { "type": "paragraph", "content": [text] },
            { "type": "codeBlock", "content": [{ "type": "text", "text": "\n\t".repeat(2_000) }] },
            { "type": "blockquote", "content": [list.clone(), list] },
        ] }))
        .unwrap();

        assert!(written(&doc) <= xml_bound(&doc), "{}", written(&doc));
    }
}
