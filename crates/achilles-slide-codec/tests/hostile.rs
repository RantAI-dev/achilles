#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Generated values and strings: no rule panics, and what a rule builds keeps its bounds.

mod support;

use std::collections::BTreeMap;

use achilles_slide_codec::color::{Color, ColorBase, color, color_map, color_scheme, fonts};
use achilles_slide_codec::frame::{crop, frame, inset, rotation, slide_size, track_size};
use achilles_slide_codec::ids::{alt, font, id, is_position, name, position, split_cell_key};
use achilles_slide_codec::keys::{
    CELL_KEYS, KeyRule, Kind, PageType, SETTINGS_KEYS, TRACK_KEYS, element_keys, page_keys,
};
use achilles_slide_codec::levels::levels;
use achilles_slide_codec::paint::{Fill, Line, Link, fill, line, link};
use achilles_slide_codec::positions::between;
use achilles_slide_codec::props::{adjust, fit, image_entry, placeholder, transition};
use achilles_slide_codec::text::{Paragraph, TextProps, mark};
use achilles_slide_codec::{Value, flag};
use support::*;

const ROUNDS: usize = 60_000;

struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, limit: usize) -> usize {
        (self.next() % limit as u64) as usize
    }

    fn pick<'a, T>(&mut self, from: &'a [T]) -> &'a T {
        &from[self.below(from.len())]
    }
}

const KEYS: &[&str] = &[
    "type", "c", "tint", "shade", "alpha", "mod", "off", "color", "angle", "stops", "image",
    "mode", "width", "dash", "href", "page", "ms", "major", "minor", "bg1", "tx1", "dk1", "lt1",
    "accent1", "size", "font", "bold", "italic", "level", "start", "align", "list", "bullet",
    "indent", "value", "x",
];

const WORDS: &[&str] = &[
    "",
    "none",
    "solid",
    "gradient",
    "image",
    "fade",
    "dash",
    "#102030",
    "#zzzzzz",
    "dk1",
    "bg1",
    "+major",
    "h",
    "top",
    "grow",
    "rect",
    "straight",
    "body",
    "title",
    "left",
    "bullet",
    "1.",
    "https://example.com",
    "javascript:x",
    "//x",
    "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90",
    "s1",
    "r1",
    "V",
    "a0",
    "é",
    "😀",
    "\n",
    "\0",
];

const NUMBERS: &[f64] = &[
    0.0,
    -0.0,
    1.0,
    -1.0,
    0.5,
    1.5,
    100.0,
    1_000.0,
    99_999.0,
    100_000.0,
    100_001.0,
    914_400.0,
    16_384.0,
    1_000_000.0,
    21_599_999.0,
    51_206_400.0,
    -51_206_400.0,
    2_147_483_648.0,
    4_294_967_296.0,
    1e300,
    -1e300,
    f64::MIN_POSITIVE,
    f64::NAN,
    f64::INFINITY,
    f64::NEG_INFINITY,
];

fn text(random: &mut Random) -> String {
    match random.below(8) {
        0 => random.pick(WORDS).repeat(random.below(400)),
        1 => (0..random.below(30))
            .map(|_| char::from_u32(random.below(0x11_0000) as u32).unwrap_or('a'))
            .collect(),
        _ => (*random.pick(WORDS)).to_owned(),
    }
}

fn tree(random: &mut Random, depth: usize) -> Value {
    match random.below(if depth < 6 { 8 } else { 5 }) {
        0 => Value::Null,
        1 => b(random.below(2) == 0),
        2 => n(*random.pick(NUMBERS)),
        3 => s(text(random)),
        4 => Value::Other,
        5 | 6 => {
            let len = if random.below(20) == 0 {
                40
            } else {
                random.below(5)
            };
            l((0..len).map(|_| tree(random, depth + 1)))
        }
        _ => Value::Map(
            (0..random.below(6))
                .map(|_| ((*random.pick(KEYS)).to_owned(), tree(random, depth + 1)))
                .collect::<BTreeMap<_, _>>(),
        ),
    }
}

fn red() -> Value {
    m([("c", s("#ff0000"))])
}

/// One good value per rule, to break in small ways.
fn good() -> Vec<Value> {
    vec![
        red(),
        m([("c", s("dk1")), ("tint", n(1)), ("off", n(-1))]),
        m([("type", s("solid")), ("color", red())]),
        m([
            ("type", s("gradient")),
            ("angle", n(0)),
            ("stops", l([l([n(0), red()]), l([n(100_000), red()])])),
        ]),
        m([("type", s("image")), ("image", s("i1"))]),
        m([("type", s("solid")), ("color", red()), ("width", n(1))]),
        m([("href", s("https://example.com"))]),
        m([("page", s("s1"))]),
        m([("type", s("fade")), ("ms", n(500))]),
        m([("major", s("A")), ("minor", s("B"))]),
        m([("bg1", s("dk1"))]),
        m([
            "dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5",
            "accent6", "hlink", "folHlink",
        ]
        .map(|name| (name, s("#102030")))),
        l([m([("size", n(1_800)), ("color", red()), ("bold", b(true))])]),
        m([("value", red())]),
        m([("value", n(1_800))]),
        m([("off", b(true))]),
        l([s("body"), n(1)]),
        l([
            s("/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90"),
            n(4),
            n(3),
        ]),
        nums([0.0, 0.0, 100.0, 100.0]),
        nums([914_400.0, 914_400.0]),
        nums([1_000.0, 0.0]),
        nums([1.0, 2.0, 3.0]),
        s("V"),
        s("rect"),
        s("straight"),
        s("top"),
        n(1),
        b(true),
    ]
}

fn broken(random: &mut Random, value: &Value, depth: usize) -> Value {
    if random.below(14) == 0 {
        return tree(random, depth);
    }
    match value {
        Value::Number(number) => n(match random.below(4) {
            0 => *random.pick(NUMBERS),
            1 => number + 1.0,
            2 => number - 1.0,
            _ => *number,
        }),
        Value::Text(_) if random.below(4) == 0 => s(text(random)),
        Value::List(items) => {
            let mut items: Vec<_> = items.iter().map(|i| broken(random, i, depth + 1)).collect();
            match random.below(6) {
                0 => {
                    items.pop();
                }
                1 => {
                    let last = items.last().cloned().unwrap_or(Value::Null);
                    items.extend(std::iter::repeat_n(last, random.below(20)));
                }
                _ => {}
            }
            Value::List(items)
        }
        Value::Map(entries) => {
            let mut entries: BTreeMap<_, _> = entries
                .iter()
                .map(|(k, v)| (k.clone(), broken(random, v, depth + 1)))
                .collect();
            match random.below(8) {
                0 => {
                    entries.pop_first();
                }
                1 => {
                    entries.insert((*random.pick(KEYS)).to_owned(), tree(random, depth + 1));
                }
                _ => {}
            }
            Value::Map(entries)
        }
        other => other.clone(),
    }
}

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

fn plain_text(text: &str, max: usize) {
    assert!((1..=max).contains(&units(text)), "{text:?}");
    assert!(!text.chars().any(char::is_control), "{text:?}");
}

fn check_color(color: &Color) {
    match &color.base {
        ColorBase::Rgb(rgb) => assert!(rgb.len() == 7 && rgb.starts_with('#'), "{rgb}"),
        ColorBase::Theme(name) => assert!(!name.is_empty()),
    }
    for permille in [color.tint, color.shade, color.alpha].into_iter().flatten() {
        assert!(permille <= 100_000);
    }
    assert!(color.lum_mod.is_none_or(|v| v <= 1_000_000));
    assert!(
        color
            .lum_off
            .is_none_or(|v| (-100_000..=100_000).contains(&v))
    );
}

fn check_props(props: &TextProps) {
    assert!(props.size.is_none_or(|v| (100..=400_000).contains(&v)));
    if let Some(font) = &props.font {
        plain_text(font, 64);
    }
    props.color.iter().for_each(check_color);
    assert!(props.indent.is_none_or(|v| v <= 51_206_400));
    assert!(props.hanging.is_none_or(|v| v <= 51_206_400));
    assert!(
        props
            .line_spacing
            .is_none_or(|v| (10_000..=1_000_000).contains(&v))
    );
    assert!(props.space_before.is_none_or(|v| v <= 158_400));
    assert!(props.space_after.is_none_or(|v| v <= 158_400));
    if let Some(bullet) = &props.bullet {
        plain_text(bullet, 4);
    }
}

fn is_an_id(text: &str) -> bool {
    (1..=16).contains(&text.len())
        && text
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

/// Runs every rule over `value` and counts what each accepted.
fn run(value: &Value, accepted: &mut BTreeMap<&'static str, usize>) {
    let mut count = |rule: &'static str| *accepted.entry(rule).or_default() += 1;
    let _ = flag(value);
    if let Ok(text) = id(value) {
        assert!(is_an_id(text));
        count("id");
    }
    if let Ok(text) = position(value) {
        assert!(text.len() <= 256 && !text.ends_with('0'), "{text}");
        assert!(text.bytes().all(|c| c.is_ascii_alphanumeric()) && !text.is_empty());
        count("position");
    }
    if let Ok(text) = name(value) {
        plain_text(text, 255);
        count("name");
    }
    if let Ok(text) = alt(value) {
        assert!((1..=1024).contains(&units(text)));
        count("alt");
    }
    if let Ok(text) = font(value) {
        plain_text(text, 64);
        count("font");
    }
    if let Ok(built) = color(value) {
        check_color(&built);
        count("color");
    }
    if let Ok(built) = color_scheme(value) {
        assert!(built.iter().all(|rgb| rgb.len() == 7));
        count("colors");
    }
    if let Ok(built) = color_map(value) {
        assert!(built.len() <= 12);
        count("colorMap");
    }
    if let Ok(built) = fonts(value) {
        plain_text(&built.major, 64);
        plain_text(&built.minor, 64);
        for font in [&built.major, &built.minor] {
            assert!(!["+major", "+minor"].contains(&font.as_str()));
        }
        count("fonts");
    }
    if let Ok(built) = fill(value) {
        match built {
            Fill::None => {}
            Fill::Solid(color) => check_color(&color),
            Fill::Gradient { angle, stops } => {
                assert!(angle <= 21_599_999);
                assert!((2..=10).contains(&stops.len()));
                assert!(stops.windows(2).all(|pair| pair[0].0 <= pair[1].0));
                assert!(stops.iter().all(|stop| stop.0 <= 100_000));
                stops.iter().for_each(|stop| check_color(&stop.1));
            }
            Fill::Image { image, alpha, .. } => {
                assert!(is_an_id(&image));
                assert!(alpha.is_none_or(|v| v <= 100_000));
            }
        }
        count("fill");
    }
    if let Ok(built) = line(value) {
        if let Line::Solid { color, width, .. } = built {
            check_color(&color);
            assert!(width <= 20_116_800);
        }
        count("line");
    }
    if let Ok(built) = link(value) {
        match built {
            Link::Href(url) => assert!(url.len() <= 2048 && !url.starts_with("javascript")),
            Link::Page(page) => assert!(is_an_id(&page)),
        }
        count("link");
    }
    if let Ok([x, y, w, h]) = frame(value) {
        assert!(x.abs() <= 51_206_400 && y.abs() <= 51_206_400);
        assert!((0..=51_206_400).contains(&w) && (0..=51_206_400).contains(&h));
        count("frame");
    }
    if let Ok(turn) = rotation(value) {
        assert!(turn <= 21_599_999);
        count("rot");
    }
    if let Ok(sides) = inset(value) {
        assert!(sides.iter().all(|&v| v <= 51_206_400));
        count("inset");
    }
    if let Ok([left, top, right, bottom]) = crop(value) {
        for side in [left, top, right, bottom] {
            assert!((-1_000_000..=100_000).contains(&side));
        }
        assert!(left + right < 100_000 && top + bottom < 100_000);
        count("crop");
    }
    if let Ok(size) = slide_size(value) {
        assert!(size.iter().all(|v| (914_400..=51_206_400).contains(v)));
        count("slideSize");
    }
    if let Ok(size) = track_size(value) {
        assert!((1..=51_206_400).contains(&size));
        count("trackSize");
    }
    if placeholder(value).is_ok() {
        count("ph");
    }
    if let Ok(numbers) = adjust(value) {
        assert!((1..=8).contains(&numbers.len()));
        count("adjust");
    }
    if fit(value).is_ok() {
        count("fit");
    }
    if let Ok(entry) = image_entry(value) {
        assert!(entry.src.starts_with("/v1/blobs/") && entry.src.len() == 46);
        assert!((1..=16_384).contains(&entry.width) && (1..=16_384).contains(&entry.height));
        count("imageEntry");
    }
    if let Ok(built) = transition(value) {
        assert!(built.ms.is_none_or(|v| (100..=10_000).contains(&v)));
        count("transition");
    }
    if let Ok(built) = levels(value) {
        assert!((1..=9).contains(&built.len()));
        built.iter().for_each(check_props);
        count("levels");
    }
    for name in [
        "level",
        "start",
        "align",
        "bullet",
        "indent",
        "lineSpacing",
        "x",
    ] {
        let mut paragraph = Paragraph::default();
        if paragraph.set(name, value).is_ok() {
            assert!(paragraph.level.is_none_or(|v| v <= 8));
            assert!(paragraph.start.is_none_or(|v| (1..=32_767).contains(&v)));
            check_props(&paragraph.props);
        }
    }
    for name in ["bold", "link", "color", "size", "font", "x"] {
        if mark(name, value).is_ok_and(|built| built.is_some()) {
            count("mark");
        }
    }
    let kinds = [
        Kind::Text,
        Kind::Shape,
        Kind::Line,
        Kind::Image,
        Kind::Table,
    ];
    let pages = [PageType::Slide, PageType::Layout, PageType::Master];
    let rules = kinds
        .into_iter()
        .flat_map(element_keys)
        .chain(pages.into_iter().flat_map(page_keys))
        .chain([TRACK_KEYS, CELL_KEYS, SETTINGS_KEYS].into_iter().flatten());
    rules.for_each(|rule: &KeyRule| {
        let _ = rule.check(value);
    });
}

#[test]
fn generated_values_never_panic_and_never_pass_a_bound() {
    let mut random = Random(0x5eed);
    let good = good();
    let mut accepted = BTreeMap::new();
    for _ in 0..ROUNDS {
        let value = if random.below(5) == 0 {
            tree(&mut random, 0)
        } else {
            let base = random.pick(&good).clone();
            broken(&mut random, &base, 0)
        };
        run(&value, &mut accepted);
    }
    println!("{accepted:?}");
    // Every rule accepted something, so none of the checks above ran on nothing.
    for rule in [
        "id",
        "position",
        "name",
        "alt",
        "font",
        "color",
        "colors",
        "colorMap",
        "fonts",
        "fill",
        "line",
        "link",
        "frame",
        "rot",
        "inset",
        "crop",
        "slideSize",
        "trackSize",
        "ph",
        "adjust",
        "fit",
        "imageEntry",
        "transition",
        "levels",
        "mark",
    ] {
        assert!(accepted.get(rule).is_some_and(|&n| n > 10), "{rule}");
    }
}

#[test]
fn generated_strings_never_panic() {
    let mut random = Random(0xfeed);
    for _ in 0..ROUNDS {
        let value = text(&mut random);
        let other = text(&mut random);
        let _ = is_position(&value);
        let _ = split_cell_key(&value);
        let _ = split_cell_key(&format!("{value}:{other}:{value}"));
        let n = random.below(4);
        if let Some(made) = between(Some(&value), Some(&other), n, random.next()) {
            assert!(
                made.iter()
                    .all(|p| is_position(p) && value < *p && *p < other)
            );
        }
    }
}

#[test]
fn generated_positions_never_break_their_order() {
    let mut random = Random(0xbead);
    let digits: Vec<char> = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
        .chars()
        .collect();
    let edge = ['0', '1', 'z'];
    let make = |random: &mut Random| {
        let len = 1 + if random.below(5) == 0 {
            250 + random.below(6)
        } else {
            random.below(5)
        };
        let from: &[char] = if random.below(2) == 0 { &edge } else { &digits };
        let text: String = (0..len).map(|_| *random.pick(from)).collect();
        is_position(&text).then_some(text)
    };
    let mut made_some = 0;
    for _ in 0..ROUNDS {
        let (mut low, mut high) = (make(&mut random), make(&mut random));
        if low > high && high.is_some() {
            std::mem::swap(&mut low, &mut high);
        }
        let n = random.below(70);
        let Some(made) = between(low.as_deref(), high.as_deref(), n, random.next()) else {
            continue;
        };
        assert_eq!(made.len(), n);
        if n == 0 {
            continue;
        }
        made_some += 1;
        let mut all: Vec<&String> = low.iter().chain(&made).chain(&high).collect();
        assert!(made.iter().all(|p| is_position(p)), "{made:?}");
        let count = all.len();
        all.dedup();
        assert!(
            all.len() == count && all.is_sorted(),
            "{low:?} {made:?} {high:?}"
        );
    }
    assert!(made_some > ROUNDS / 2, "{made_some}");
}
