//! A deck written as a .pptx and read back, compared as whole decks. [`DIFFERENCES`] is all that
//! may differ.

use std::collections::HashMap;

use achilles_office::ooxml::part_name::PartName;
use achilles_slide_codec::deck::{
    Cell, Content, Deck, Element, Page, Paragraph, Source, Sourced, Table,
};
use achilles_slide_codec::paint::{Fill, Link};
use achilles_slide_codec::theme::ColorMap;

use crate::read_support;
use crate::support::{Package, deck, every_feature, pictures, written};

/// What reading back cannot give as it was written: the reason, and the change that makes the deck
/// as written into the deck as it comes back. The second deck is what came back, for the one thing
/// that cannot be told from the first.
type Difference = (&'static str, fn(&mut Deck, &Deck));

const DIFFERENCES: &[Difference] = &[
    (
        "the import makes the `images` entries, not the reader",
        |deck, _| {
            deck.images.clear();
        },
    ),
    (
        "a picture without a file is left out",
        without_missing_pictures,
    ),
    ("a group holds only neighbours in a .pptx", |deck, _| {
        each_element(deck, |element| {
            if element.group.as_deref() == Some("apart") {
                element.group = None;
            }
        });
    }),
    (
        "a shape the writer does not know is a rectangle",
        |deck, _| {
            each_element(deck, |element| {
                if element.geom.value == "shapeFromTheFuture" {
                    element.geom.value = "rect".to_owned();
                    element.adjust = Sourced::new(None, Source::Default);
                }
            });
        },
    ),
    ("an address is written as a URI", |deck, _| {
        each_link(deck, |link| {
            if let Link::Href(url) = link {
                *url = url
                    .trim()
                    .replace(' ', "%20")
                    .replace('<', "%3C")
                    .replace('>', "%3E");
            }
        });
    }),
    ("an object of a .pptx has a name, so one is made up", names),
    (
        "a list of styles is written with all nine levels",
        |deck, _| {
            for master in &mut deck.masters {
                let lists = [
                    &mut master.title_style,
                    &mut master.body_style,
                    &mut master.other_style,
                ];
                for list in lists {
                    if let Some(last) = list.last().cloned() {
                        list.resize(9, last);
                    }
                }
            }
        },
    ),
    (
        "a colour map is written whole, over the one below it",
        whole_color_maps,
    ),
    ("a `cover` that cuts nothing is a `stretch`", |deck, _| {
        // The one picture of the slide's own shape, as a background of a slide.
        for slide in &mut deck.slides {
            if let Fill::Image { image, mode, .. } = &mut slide.page.bg.value
                && image == "wide"
            {
                *mode = Some("stretch");
            }
        }
    }),
    (
        "every crossing of a table is written, so each is stored",
        |deck, _| {
            each_element(deck, |element| {
                if let Content::Table(table) = &mut element.content {
                    every_cell(table);
                }
            });
        },
    ),
];

#[test]
fn write_then_read_gives_the_same_deck() {
    let mut without_slides = every_feature();
    without_slides.slides.clear();
    for (at, deck) in [every_feature(), without_slides].into_iter().enumerate() {
        let file = written(&deck);
        let (read, back) = read_support::read(&file.bytes);
        assert!(read.dropped.is_empty(), "{:?}", read.dropped);
        assert_eq!(back.skipped, 0);
        let back = renamed(original_pictures(back, &deck, &read.pictures, &file.bytes));

        let mut expected = deck;
        for (reason, change) in DIFFERENCES {
            let before = expected.clone();
            change(&mut expected, &back);
            // An entry that changes nothing in the full deck says something no longer true.
            assert!(at > 0 || before != expected, "no difference: {reason}");
        }
        same(&back, &renamed(expected));
    }
}

/// PowerPoint cannot group a table, so the writer takes such a group apart.
#[test]
fn a_group_with_a_table_comes_back_taken_apart() {
    let parts = serde_json::json!({"pages": {"s": {"type": "slide", "pos": "V", "elements": {
        "a": {"kind": "table", "pos": "A", "group": "g", "frame": [0, 0, 100, 100],
            "cols": {"c1": {"pos": "A", "size": 100}}, "rows": {"r1": {"pos": "A", "size": 100}}},
        "b": {"kind": "shape", "pos": "B", "group": "g", "geom": "rect",
            "frame": [200, 0, 100, 100]},
    }}}});
    let file = written(&deck(&parts));
    let (read, back) = read_support::read(&file.bytes);

    assert!(read.dropped.is_empty(), "{:?}", read.dropped);
    let elements = &back.slides[0].page.elements;
    let kept: Vec<_> = elements
        .iter()
        .map(|e| (matches!(e.content, Content::Table(_)), &e.group))
        .collect();
    assert_eq!(kept, [(true, &None), (false, &None)]);
}

/// A .pptx has one `defaultTextStyle`, which the writer fills from the first master and which
/// PowerPoint, and so the reader, takes over every master's `otherStyle`. The second master
/// keeps only what the first does not set.
#[test]
fn a_second_master_takes_the_text_defaults_of_the_first() {
    let master = |pos: &str, style: serde_json::Value| serde_json::json!({"type": "master", "pos": pos, "otherStyle": [style], "elements": {}});
    let parts = serde_json::json!({"pages": {
        "m1": master("A", serde_json::json!({"size": 1600})),
        "m2": master("B", serde_json::json!({"size": 1200, "bold": true})),
    }});
    let (_, back) = read_support::read(&written(&deck(&parts)).bytes);

    let second = &back.masters[1].other_style[0];
    assert_eq!((second.size, second.bold), (Some(1_600), Some(true)));
}

/// Fails with the first lines in which the two differ.
fn same(back: &Deck, expected: &Deck) {
    if back == expected {
        return;
    }
    let (expected, back) = (format!("{expected:#?}"), format!("{back:#?}"));
    let lines = expected.lines().zip(back.lines());
    let at = lines.take_while(|(a, b)| a == b).count();
    let around = |text: &str| {
        let shown = at.saturating_sub(20)..at + 10;
        let lines = text.lines().enumerate();
        let lines = lines.filter(|(number, _)| shown.contains(number));
        lines.map(|(_, line)| line).collect::<Vec<_>>().join("\n")
    };
    panic!(
        "expected:\n{}\n\nread back:\n{}",
        around(&expected),
        around(&back)
    );
}

fn each_page(deck: &mut Deck) -> impl Iterator<Item = &mut Page> {
    let masters = deck.masters.iter_mut().map(|master| &mut master.page);
    let layouts = deck.layouts.iter_mut().map(|layout| &mut layout.page);
    let slides = deck.slides.iter_mut().map(|slide| &mut slide.page);
    masters.chain(layouts).chain(slides)
}

fn each_element(deck: &mut Deck, mut visit: impl FnMut(&mut Element)) {
    each_page(deck)
        .flat_map(|page| &mut page.elements)
        .for_each(&mut visit);
}

/// Every fill of a page, of its elements and of their cells.
fn each_fill(deck: &mut Deck, mut visit: impl FnMut(&mut Sourced<Fill>)) {
    for page in each_page(deck) {
        visit(&mut page.bg);
        for element in &mut page.elements {
            visit(&mut element.fill);
            if let Content::Table(table) = &mut element.content {
                visit(&mut table.blank.fill);
                for cell in &mut table.cells {
                    visit(&mut cell.look.fill);
                }
            }
        }
    }
}

fn each_body(deck: &mut Deck, mut visit: impl FnMut(&mut Vec<Paragraph>)) {
    each_element(deck, |element| match &mut element.content {
        Content::Text(body) | Content::Shape(body) => visit(body),
        Content::Table(table) => {
            visit(&mut table.blank.body);
            table.cells.iter_mut().for_each(|c| visit(&mut c.look.body));
        }
        Content::Line { .. } | Content::Image(_) => {}
    });
    deck.slides
        .iter_mut()
        .for_each(|slide| visit(&mut slide.notes));
}

fn each_link(deck: &mut Deck, mut visit: impl FnMut(&mut Link)) {
    each_element(deck, |element| {
        element.link.iter_mut().for_each(&mut visit);
    });
    each_body(deck, |body| {
        let runs = body.iter_mut().flat_map(|paragraph| &mut paragraph.runs);
        runs.filter_map(|run| run.link.as_mut())
            .for_each(&mut visit);
    });
}

/// Ids say which thing is meant and nothing else, so both decks get theirs from the place.
fn renamed(mut deck: Deck) -> Deck {
    let mut pages = HashMap::new();
    for (at, page) in each_page(&mut deck).enumerate() {
        let id = format!("page{at}");
        pages.insert(std::mem::replace(&mut page.id, id.clone()), id);
        let groups: Vec<_> = page.elements.iter().map(|e| e.group.clone()).collect();
        for (at, element) in page.elements.iter_mut().enumerate() {
            element.id = format!("element{at}");
            if element.group.is_some() {
                let first = groups.iter().position(|group| *group == element.group);
                element.group = first.map(|first| format!("group{first}"));
            }
            if let Content::Table(table) = &mut element.content {
                let rows = table.rows.iter_mut().enumerate();
                rows.for_each(|(at, row)| row.id = format!("row{at}"));
                let cols = table.cols.iter_mut().enumerate();
                cols.for_each(|(at, col)| col.id = format!("col{at}"));
            }
        }
    }
    each_link(&mut deck, |link| {
        if let Link::Page(page) = link {
            *page = pages.get(page).cloned().unwrap_or_else(|| page.clone());
        }
    });
    deck
}

/// Gives each picture of `back` the id that the picture with the same bytes has in `deck`, and
/// holds the reader to its sides.
fn original_pictures(
    mut back: Deck,
    deck: &Deck,
    read: &[achilles_slide_files::ReadPicture],
    file: &[u8],
) -> Deck {
    let package = Package::open(file);
    let mut names = HashMap::new();
    for picture in read {
        let part = PartName::new(&format!("/{}", picture.part)).unwrap();
        let bytes = package.reader.part(&part).unwrap();
        let files = pictures();
        let (name, _) = files.iter().find(|(_, file)| file.bytes == bytes).unwrap();
        let entry = deck.images.get(name).unwrap();
        assert_eq!(
            (picture.width, picture.height),
            (entry.width, entry.height),
            "{name}"
        );
        names.insert(picture.id.clone(), name.clone());
    }
    let named = |id: &mut String| *id = names.get(id).expect("a picture that was read").clone();
    each_fill(&mut back, |fill| {
        if let Fill::Image { image, .. } = &mut fill.value {
            named(image);
        }
    });
    each_element(&mut back, |element| {
        if let Content::Image(picture) = &mut element.content {
            picture.image.iter_mut().for_each(named);
        }
    });
    back
}

fn without_missing_pictures(deck: &mut Deck, _: &Deck) {
    let files = pictures();
    for page in each_page(deck) {
        page.elements.retain(|element| {
            let image = match &element.content {
                Content::Image(picture) => picture.image.as_ref(),
                _ => None,
            };
            image.is_none_or(|image| files.contains_key(image))
        });
    }
    each_fill(deck, |fill| {
        if matches!(&fill.value, Fill::Image { image, .. } if !files.contains_key(image)) {
            *fill = Sourced::new(Fill::None, Source::Default);
        }
    });
}

/// The names the writer makes up, each a word for the kind and a number. Any other name in such a
/// place fails the comparison.
fn names(deck: &mut Deck, back: &Deck) {
    let words = [
        "Placeholder",
        "Shape",
        "TextBox",
        "Connector",
        "Picture",
        "Table",
    ];
    let made_up = |name: &str| {
        name.split_once(' ')
            .is_some_and(|(word, number)| words.contains(&word) && number.parse::<u32>().is_ok())
    };
    let mut back = back.clone();
    let read: Vec<_> = each_page(&mut back)
        .flat_map(|page| &page.elements)
        .map(|element| element.name.clone())
        .collect();
    let mut read = read.into_iter();
    each_element(deck, |element| {
        let name = read.next().flatten();
        if element.name.is_none() {
            element.name = name.filter(|name| made_up(name));
        }
    });
}

fn whole_color_maps(deck: &mut Deck, _: &Deck) {
    const USUAL: [(&str, &str); 12] = [
        ("bg1", "lt1"),
        ("tx1", "dk1"),
        ("bg2", "lt2"),
        ("tx2", "dk2"),
        ("accent1", "accent1"),
        ("accent2", "accent2"),
        ("accent3", "accent3"),
        ("accent4", "accent4"),
        ("accent5", "accent5"),
        ("accent6", "accent6"),
        ("hlink", "hlink"),
        ("folHlink", "folHlink"),
    ];
    // What a page with this map of its own stands for, over `below`.
    let over = |own: &mut ColorMap, below: &ColorMap| -> ColorMap {
        if own.is_empty() {
            return below.clone();
        }
        let value = |key| own.iter().chain(below).find(|(k, _)| *k == key).copied();
        *own = USUAL.iter().filter_map(|(key, _)| value(*key)).collect();
        own.clone()
    };
    let usual = USUAL.to_vec();
    let masters: Vec<_> = deck
        .masters
        .iter_mut()
        .map(|master| over(&mut master.page.color_map, &usual))
        .collect();
    let of_master = |at: Option<usize>| at.and_then(|at| masters.get(at)).unwrap_or(&usual);
    let layouts: Vec<_> = deck
        .layouts
        .iter_mut()
        .map(|layout| over(&mut layout.page.color_map, of_master(layout.master)))
        .collect();
    for slide in &mut deck.slides {
        let below = slide.layout.and_then(|at| layouts.get(at));
        let below = below.unwrap_or_else(|| of_master(slide.master));
        over(&mut slide.page.color_map, below);
    }
}

fn every_cell(table: &mut Table) {
    for row in 0..table.rows.len() {
        for col in 0..table.cols.len() {
            if table.cells.iter().any(|c| (c.row, c.col) == (row, col)) {
                continue;
            }
            let covered = table.merges.iter().any(|merge| {
                (merge.row..merge.row + merge.rows).contains(&row)
                    && (merge.col..merge.col + merge.cols).contains(&col)
                    && (merge.row, merge.col) != (row, col)
            });
            table.cells.push(Cell {
                row,
                col,
                covered,
                look: table.blank.clone(),
            });
        }
    }
    table.cells.sort_by_key(|cell| (cell.row, cell.col));
}
