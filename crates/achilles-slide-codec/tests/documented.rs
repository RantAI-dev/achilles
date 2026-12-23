#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `docs/slides.md` and the crate say the same: the limits, the keys, the values, the defaults and
//! the shape names.

mod support;

use std::collections::{BTreeMap, BTreeSet};

use achilles_slide_codec::color::{COLOR_MAP_KEYS, SCHEME};
use achilles_slide_codec::defaults;
use achilles_slide_codec::frame::FLIPS;
use achilles_slide_codec::ids::THEME_FONTS;
use achilles_slide_codec::keys::{
    CELL_KEYS, KINDS, KeyRule, Kind, PAGE_TYPES, PageType, Presence, ROOTS, SETTINGS_KEYS,
    TRACK_KEYS, element_keys, page_keys,
};
use achilles_slide_codec::limits::*;
use achilles_slide_codec::paint::IMAGE_MODES;
use achilles_slide_codec::props::{FIT_WORDS, LINE_ENDS, ROLES, TRANSITIONS, V_ALIGNS, fit};
use achilles_slide_codec::shapes::{LINES, SHAPES, line_shape, shape};
use achilles_slide_codec::text::{ALIGNS, LISTS, NUMBERINGS};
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

/// The tables of a section, each as the cells of its rows without the header.
fn tables(title: &str) -> Vec<Vec<Vec<String>>> {
    let section = section(title);
    let lines: Vec<&str> = section.lines().collect();
    lines
        .chunk_by(|a, b| a.starts_with('|') == b.starts_with('|'))
        .filter(|block| block[0].starts_with('|'))
        .map(|block| {
            let cells = |line: &&str| {
                let cells = line.trim_matches('|').split('|');
                cells.map(|cell| cell.trim().to_owned()).collect()
            };
            block.iter().skip(2).map(cells).collect()
        })
        .collect()
}

/// The rows of the first table of a section.
fn rows(title: &str) -> Vec<Vec<String>> {
    tables(title).swap_remove(0)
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
    for (word, page) in PAGE_TYPES
        .iter()
        .zip([PageType::Slide, PageType::Layout, PageType::Master])
    {
        let documented = documented_for("Page", word, &PAGE_TYPES);
        assert_eq!(documented, coded(page_keys(page)), "{word}");
    }
    let all = [
        Kind::Text,
        Kind::Shape,
        Kind::Line,
        Kind::Image,
        Kind::Table,
    ];
    for (word, kind) in KINDS.iter().zip(all) {
        let documented = documented_for("Element", word, &KINDS);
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

/// The keys of a table row, and what its value cell says: the words in backticks and the numbers.
type Said = (String, Vec<String>, Vec<i64>);

/// In a backticked JSON shape the words are the quoted ones, `true` and `false`, and the numbers
/// count as in the text around it.
fn said(cell: &str) -> (Vec<String>, Vec<i64>) {
    let mut words = Vec::new();
    let mut prose = String::new();
    for (at, part) in cell.split('`').enumerate() {
        if at % 2 == 0 {
            prose.push_str(part);
        } else if part.starts_with('{') {
            let mut rest = String::new();
            for (at, piece) in part.split('"').enumerate() {
                if at % 2 == 0 {
                    rest.push_str(piece);
                } else {
                    words.push(piece.to_owned());
                }
            }
            let flags = rest.split(|c: char| !c.is_ascii_alphabetic());
            let flags = flags.filter(|word| ["true", "false"].contains(word));
            words.extend(flags.map(str::to_owned));
            prose.push_str(&rest);
        } else {
            let found = part.split_whitespace();
            words.extend(found.map(|word| word.trim_matches(['[', ']', ',']).to_owned()));
        }
        prose.push(' ');
    }
    let prose = prose.replace("UTF-16", " ").replace("1/100", " ");
    let numbers = prose
        .split(|c: char| !(c.is_ascii_digit() || c == ',' || c == '-'))
        .filter_map(|word| word.trim_matches(',').replace(',', "").parse().ok())
        .collect();
    (words, numbers)
}

/// A row as the crate has it.
fn row(keys: &str, words: &[&str], numbers: &[i64]) -> Said {
    let words = words.iter().map(|&word| word.to_owned()).collect();
    (keys.to_owned(), words, numbers.to_vec())
}

fn holds(title: &str, table: &[Vec<String>], column: usize, expected: &[Said]) {
    let documented: Vec<Said> = table
        .iter()
        .map(|cells| {
            let (words, numbers) = said(&cells[column]);
            (backticked(&cells[0]).join(" "), words, numbers)
        })
        .collect();
    for (documented, expected) in documented.iter().zip(expected) {
        assert_eq!(documented, expected, "{title}");
    }
    assert_eq!(documented.len(), expected.len(), "{title}");
}

#[test]
fn the_documented_roots_and_pages_say_what_the_crate_holds() {
    let [width, height] = defaults::SLIDE_SIZE.map(|side| side.to_string());
    holds(
        "Roots",
        &rows("Roots"),
        2,
        &[
            row(
                "settings",
                &[SETTINGS_KEYS[0].name, "w", "h", &width, &height],
                &[MIN_SLIDE_SIDE, MAX_SLIDE_SIDE],
            ),
            row(
                "images",
                &[
                    "src",
                    "width",
                    "height",
                    "src",
                    "/v1/blobs/<lowercase",
                    "uuid>",
                ],
                &[1, MAX_IMAGE_SIDE_PX],
            ),
            row("pages", &[], &[]),
        ],
    );
    holds(
        "Page",
        &rows("Page"),
        2,
        &[
            row("type", &PAGE_TYPES, &[]),
            row("pos", &[], &[]),
            row("parent", &[], &[]),
            row("deleted", &["true"], &[]),
            row("hidden", &["true"], &[]),
            row("hideParent", &["true"], &[]),
            row("name", &[], &[]),
            row("bg", &[], &[]),
            row(
                "transition",
                &[&["type"][..], &TRANSITIONS, &["ms"]].concat(),
                &[MIN_TRANSITION_MS, MAX_TRANSITION_MS],
            ),
            row("colors", &[&SCHEME[..], &["#RRGGBB"]].concat(), &[]),
            row(
                "colorMap",
                &[&COLOR_MAP_KEYS[..], &["colors"]].concat(),
                &[],
            ),
            row(
                "fonts",
                &[&["major", "minor"][..], &THEME_FONTS].concat(),
                &[],
            ),
            row("titleStyle bodyStyle otherStyle", &[], &[]),
            row("notes", &[], &[]),
            row("elements", &[], &[]),
        ],
    );
}

#[test]
fn the_documented_elements_rows_and_cells_say_what_the_crate_holds() {
    let sides = ["left", "top", "right", "bottom"];
    let count = |limit: usize| i64::try_from(limit).unwrap();
    holds(
        "Element",
        &rows("Element"),
        2,
        &[
            row("kind", &KINDS, &[]),
            row(
                "ph",
                &[&["role", "index"][..], &ROLES].concat(),
                &[0, MAX_PLACEHOLDER_INDEX],
            ),
            row("pos", &[], &[]),
            row("deleted", &["true"], &[]),
            row(
                "frame",
                &["x", "y", "w", "h", "ph"],
                &[-MAX_LENGTH, MAX_LENGTH, 0, MAX_LENGTH],
            ),
            row("rot", &[], &[0, MAX_ANGLE]),
            row("flip", &FLIPS, &[]),
            row("group", &[], &[]),
            row("name alt", &["name", "alt"], &[1, count(MAX_ALT_UTF16)]),
            row("link", &[], &[]),
            row("fill", &[], &[]),
            row("stroke", &[], &[]),
            row("geom", &[defaults::LINE_GEOM, defaults::GEOM], &[]),
            row(
                "adjust",
                &[],
                &[1, count(MAX_ADJUST), i32::MIN.into(), i32::MAX.into()],
            ),
            row("ends", &[&["start", "end"][..], &LINE_ENDS].concat(), &[]),
            row("image", &["ph"], &[]),
            row("crop", &sides, &[MIN_CROP, ALL_PERMILLE, ALL_PERMILLE]),
            row("alpha", &[], &[0, ALL_PERMILLE]),
            row("inset", &sides, &[0, MAX_LENGTH]),
            row("vAlign", &V_ALIGNS, &[]),
            row(
                "fit",
                &[&FIT_WORDS[..], &["fontScale", "spaceCut"]].concat(),
                &[MIN_FIT_SCALE, ALL_PERMILLE, 0, ALL_PERMILLE],
            ),
            row("levels", &[], &[]),
            row("body", &[], &[]),
            row("headerRow", &["true"], &[]),
            row("rows cols", &[], &[]),
            row("cells", &["rowId:colId:nonce"], &[]),
        ],
    );
    holds(
        "Row and column",
        &rows("Row and column"),
        2,
        &[
            row("pos", &[], &[]),
            row("size", &[], &[1, MAX_LENGTH]),
            row("deleted", &["true"], &[]),
        ],
    );
    holds(
        "Cell",
        &rows("Cell"),
        2,
        &[
            row("body", &[], &[]),
            row("fill", &[], &[]),
            row("vAlign", &V_ALIGNS, &[]),
            row("inset", &sides, &[0, MAX_LENGTH]),
            row("spanTo", &["rowId", "colId"], &[]),
            row("borderTop borderRight borderBottom borderLeft", &[], &[]),
        ],
    );
}

#[test]
fn the_documented_text_body_says_what_the_crate_holds() {
    let count = |limit: usize| i64::try_from(limit).unwrap();
    let [attributes, marks] = &tables("Text body")[..] else {
        panic!("a table of attributes and a table of marks");
    };
    holds(
        "paragraph",
        attributes,
        1,
        &[
            row("align", &ALIGNS, &[]),
            row("level", &[], &[0, MAX_LEVEL]),
            row("list", &LISTS, &[]),
            row("bullet", &[], &[1, count(MAX_BULLET_UTF16)]),
            row("numbering", &NUMBERINGS, &[]),
            row("start", &[], &[1, MAX_LIST_START]),
            row("indent hanging", &[], &[0, MAX_LENGTH]),
            row("lineSpacing", &[], &[MIN_LINE_SPACING, MAX_LINE_SPACING]),
            row("spaceBefore spaceAfter", &[], &[0, MAX_PARAGRAPH_SPACE]),
        ],
    );
    holds(
        "mark",
        marks,
        1,
        &[
            row(
                "bold italic underline strike",
                &["off", "false", "off", "true"],
                &[],
            ),
            row("link", &[], &[]),
            row("color", &["value"], &[]),
            row("size", &["value"], &[MIN_FONT_SIZE, MAX_FONT_SIZE]),
            row("font", &["value"], &[]),
        ],
    );
}

/// The text of one reading rule, on one line.
fn reading_rule(name: &str) -> String {
    let section = section("Reading rules");
    let start = format!("{name}.** ");
    let mut rules = section.split("\n- **");
    let rule = rules.find_map(|rule| rule.strip_prefix(&start));
    let lines: Vec<_> = rule.expect(name).split_whitespace().collect();
    lines.join(" ")
}

/// A number with a comma at each thousand, as the page writes it.
fn grouped(number: u32) -> String {
    let digits = number.to_string();
    let mut written = String::new();
    for (at, digit) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            written.push(',');
        }
        written.push(digit);
    }
    written
}

#[test]
fn the_documented_defaults_equal_the_constants() {
    assert_eq!(FIT_WORDS[0], "none");
    assert_eq!(fit(&s(FIT_WORDS[0])), Ok(defaults::FIT));
    assert!(IMAGE_MODES.contains(&defaults::IMAGE_MODE));
    let [left, top, right, bottom] = defaults::INSET;
    let [start, end] = defaults::ENDS;
    let absent = reading_rule("R12");
    for said in [
        format!("`rot` {},", defaults::ROTATION),
        format!("`vAlign` `{}`,", defaults::V_ALIGN),
        format!("`inset` `[{left}, {top}, {right}, {bottom}]` (a cell too),"),
        format!("`fit` `{}`,", FIT_WORDS[0]),
        format!("`ends` `[\"{start}\", \"{end}\"]`,"),
        format!("`alpha` {},", grouped(defaults::ALPHA)),
        format!("`mode` `{}`,", defaults::IMAGE_MODE),
        format!("`ms` {},", defaults::TRANSITION_MS),
        format!("no `transition` {}.", defaults::TRANSITION),
        format!("else a solid `{}`.", defaults::BACKGROUND),
    ] {
        assert!(absent.contains(&said), "R12 lacks {said:?}");
    }
    for (rule, said) in [
        ("R5", format!("the size is {}.", defaults::NOTES_FONT_SIZE)),
        ("R9", format!("drawn as `{}` and kept.", defaults::GEOM)),
        (
            "R10",
            format!("Above {} letters", grouped(defaults::MAX_LETTERED_NUMBER)),
        ),
    ] {
        assert!(reading_rule(rule).contains(&said), "{rule} lacks {said:?}");
    }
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
