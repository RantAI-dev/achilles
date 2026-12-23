#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `docs/slides.md` and the crate say the same: the limits, the keys and the shape names.

mod support;

use std::collections::{BTreeMap, BTreeSet};

use achilles_slide_codec::keys::{
    CELL_KEYS, KeyRule, Kind, PageType, Presence, ROOTS, TRACK_KEYS, element_keys, page_keys,
};
use achilles_slide_codec::limits::*;
use achilles_slide_codec::shapes::{LINES, SHAPES, line_shape, shape};
use support::s;

fn page() -> String {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/slides.md");
    std::fs::read_to_string(path).expect("docs/slides.md")
}

/// The text of the `## title` section.
fn section(title: &str) -> String {
    let page = page();
    let (_, rest) = page
        .split_once(&format!("\n## {title}\n"))
        .unwrap_or_else(|| panic!("no section {title}"));
    rest.split("\n## ").next().unwrap().to_owned()
}

/// The cells of the table rows of a section, without the header.
fn rows(title: &str) -> Vec<Vec<String>> {
    section(title)
        .lines()
        .filter(|line| line.starts_with('|'))
        .skip(2)
        .map(|line| {
            let cells = line.trim_matches('|').split('|');
            cells.map(|cell| cell.trim().to_owned()).collect()
        })
        .collect()
}

/// The first number of a cell, with its unit.
fn number(cell: &str) -> usize {
    let digits: String = cell
        .chars()
        .skip_while(|c| !c.is_ascii_digit())
        .take_while(|c| c.is_ascii_digit() || *c == ',')
        .filter(char::is_ascii_digit)
        .collect();
    let unit = if cell.ends_with(" MiB") {
        1 << 20
    } else if cell.ends_with(" KiB") {
        1 << 10
    } else {
        1
    };
    digits.parse::<usize>().expect("a number") * unit
}

#[test]
fn the_documented_limits_equal_the_constants() {
    let documented: BTreeMap<String, usize> = rows("Limits")
        .iter()
        .map(|row| (row[0].clone(), number(&row[1])))
        .collect();
    let constants = BTreeMap::from(
        [
            ("One update", MAX_UPDATE_BYTES),
            ("Document", MAX_DOCUMENT_BYTES),
            ("Yjs blocks", MAX_BLOCKS),
            ("Slides not deleted", MAX_LIVE_SLIDES),
            ("Pages stored", MAX_PAGES),
            ("Masters stored", MAX_MASTERS),
            ("Layouts stored", MAX_LAYOUTS),
            ("Elements not deleted on a page", MAX_LIVE_PAGE_ELEMENTS),
            ("Elements stored", MAX_ELEMENTS),
            ("Rows not deleted in a table", MAX_LIVE_ROWS),
            ("Columns not deleted in a table", MAX_LIVE_COLS),
            ("Rows stored in a table", MAX_ROWS),
            ("Columns stored in a table", MAX_COLS),
            ("Cells stored in a table", MAX_TABLE_CELLS),
            ("Cells stored in a deck", MAX_DECK_CELLS),
            ("Images", MAX_IMAGES),
            ("Paragraphs in a body", MAX_BODY_PARAGRAPHS),
            ("UTF-16 units in a body", MAX_BODY_UTF16),
            ("Characters of a position", MAX_POSITION_LEN),
            ("Search text", MAX_SEARCH_TEXT_BYTES),
            ("One transaction", WRITE_MAX_TRANSACTION_BYTES),
        ]
        .map(|(what, limit)| (what.to_owned(), limit)),
    );
    assert_eq!(documented, constants);
    let prose = section("Limits").replace('\n', " ");
    assert!(prose.contains("at most half of the room"));
}

/// A documented key: whether it must stand, and whether it is fixed.
type Documented = BTreeMap<String, (Presence, bool)>;

fn backticked(cell: &str) -> Vec<String> {
    cell.split('`')
        .skip(1)
        .step_by(2)
        .map(str::to_owned)
        .collect()
}

/// Reads an `On` cell. Each part between `;` names owners and flags; a part without owners says
/// its flags of every owner named before it.
fn owners(cell: &str, all: &[&str]) -> BTreeMap<String, (Presence, bool)> {
    let mut found: BTreeMap<String, (Presence, bool)> = BTreeMap::new();
    for part in cell.split(';') {
        let mut named: Vec<String> = Vec::new();
        let mut presence = None;
        let mut fixed = false;
        for word in part.split(',').flat_map(|word| word.split(" and ")) {
            match word.trim() {
                "" => {}
                "required" => presence = Some(Presence::Required),
                "required without `ph`" => presence = Some(Presence::RequiredWithoutPlaceholder),
                "then never deleted" | "and then never deleted" => {}
                "fixed" => fixed = true,
                "all" => named.extend(all.iter().map(|&o| o.to_owned())),
                word if word.starts_with("all but ") => {
                    let but = &word["all but ".len()..];
                    assert!(all.contains(&but), "{but}");
                    named.extend(all.iter().filter(|&&o| o != but).map(|&o| o.to_owned()));
                }
                owner => {
                    assert!(all.contains(&owner), "unknown owner {owner:?} in {cell:?}");
                    named.push(owner.to_owned());
                }
            }
        }
        if named.is_empty() {
            named = found.keys().cloned().collect();
        }
        for owner in named {
            let entry = found.entry(owner).or_insert((Presence::Optional, false));
            entry.0 = presence.unwrap_or(entry.0);
            entry.1 |= fixed;
        }
    }
    found
}

fn documented_for(title: &str, owner: &str, all: &[&str]) -> Documented {
    let mut keys = Documented::new();
    for row in rows(title) {
        if let Some(&rule) = owners(&row[1], all).get(owner) {
            for key in backticked(&row[0]) {
                assert!(keys.insert(key.clone(), rule).is_none(), "{key} twice");
            }
        }
    }
    keys
}

fn coded<'a>(rules: impl Iterator<Item = &'a KeyRule>) -> Documented {
    rules
        .map(|rule| (rule.name.to_owned(), (rule.presence, rule.fixed)))
        .collect()
}

#[test]
fn the_documented_keys_equal_the_key_table() {
    let pages = ["slide", "layout", "master"];
    for (word, page) in pages
        .iter()
        .zip([PageType::Slide, PageType::Layout, PageType::Master])
    {
        let documented = documented_for("Page", word, &pages);
        assert_eq!(documented, coded(page_keys(page)), "{word}");
    }
    let kinds = ["text", "shape", "line", "image", "table"];
    let all = [
        Kind::Text,
        Kind::Shape,
        Kind::Line,
        Kind::Image,
        Kind::Table,
    ];
    for (word, kind) in kinds.iter().zip(all) {
        let documented = documented_for("Element", word, &kinds);
        assert_eq!(documented, coded(element_keys(kind)), "{word}");
    }
    for (title, table) in [("Row and column", TRACK_KEYS), ("Cell", CELL_KEYS)] {
        let documented: Documented = rows(title)
            .iter()
            .flat_map(|row| {
                let presence = if row[1].starts_with("required") {
                    Presence::Required
                } else {
                    Presence::Optional
                };
                let rule = (presence, row[1].contains("fixed"));
                backticked(&row[0]).into_iter().map(move |key| (key, rule))
            })
            .collect();
        assert_eq!(documented, coded(table.iter()), "{title}");
    }
    // A required key that only a placeholder may lack says when it can be deleted.
    let without_ph: Vec<_> = rows("Element")
        .into_iter()
        .filter(|row| row[1].contains("required without `ph`"))
        .collect();
    assert_eq!(without_ph.len(), 2);
    for row in without_ph {
        assert!(
            row[2].contains("deleted only on an element with `ph`"),
            "{row:?}"
        );
    }
    let roots: Vec<_> = rows("Roots")
        .iter()
        .flat_map(|row| backticked(&row[0]))
        .collect();
    assert_eq!(roots, ROOTS);
}

#[test]
fn every_documented_shape_name_is_accepted_and_no_other() {
    let section = section("Shape names");
    let blocks: Vec<BTreeSet<&str>> = section
        .split("```")
        .skip(1)
        .step_by(2)
        .map(|block| {
            block
                .trim_start_matches("text")
                .split_whitespace()
                .collect()
        })
        .collect();
    let [shapes, lines] = &blocks[..] else {
        panic!("a block of shapes and a block of lines");
    };
    assert_eq!(shapes.len(), 177);
    assert_eq!(*shapes, SHAPES.iter().copied().collect());
    assert_eq!(*lines, LINES.iter().copied().collect());
    assert_eq!(shapes.len(), SHAPES.len());
    assert_eq!(lines.len(), LINES.len());
    for name in shapes {
        assert!(shape(&s(*name)).is_ok(), "{name}");
        assert!(line_shape(&s(*name)).is_err(), "{name}");
    }
    for name in lines {
        assert!(line_shape(&s(*name)).is_ok(), "{name}");
        assert!(shape(&s(*name)).is_err(), "{name}");
    }
}
