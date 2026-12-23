#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The rules read through `Plain`, so they meet other implementations than `Value`: one that can
//! carry a key twice, as the wire can, and one that counts a list or a map wrong.

mod support;

use achilles_slide_codec::color::{color, color_map, color_scheme, fonts};
use achilles_slide_codec::frame::{crop, frame, inset, slide_size};
use achilles_slide_codec::levels::levels;
use achilles_slide_codec::paint::{fill, line, link};
use achilles_slide_codec::props::{
    adjust, ends, fit, image_entry, placeholder, span_to, transition,
};
use achilles_slide_codec::text::mark;
use achilles_slide_codec::{Plain, RuleError, Shape, Value};
use support::*;

/// A value whose maps are plain slices of pairs.
#[derive(Debug, Clone)]
enum Pairs {
    Leaf(Value),
    List(Vec<Pairs>),
    Map(Vec<(String, Pairs)>),
    /// A list or a map that says it holds this many, whatever it gives.
    Counted(usize, Box<Pairs>),
}

impl<'a> Plain<'a> for &'a Pairs {
    fn shape(self) -> Shape<'a> {
        match self {
            Pairs::Leaf(value) => value.shape(),
            Pairs::List(items) => Shape::List(items.len()),
            Pairs::Map(entries) => Shape::Map(entries.len()),
            Pairs::Counted(count, inner) => match &**inner {
                Pairs::List(_) => Shape::List(*count),
                Pairs::Map(_) => Shape::Map(*count),
                other => other.shape(),
            },
        }
    }

    fn items(self) -> impl Iterator<Item = Self> {
        let items: &[Pairs] = match self {
            Pairs::List(items) => items,
            Pairs::Counted(_, inner) => match &**inner {
                Pairs::List(items) => items,
                _ => &[],
            },
            _ => &[],
        };
        items.iter()
    }

    fn entries(self) -> impl Iterator<Item = (&'a str, Self)> {
        let entries: &[(String, Pairs)] = match self {
            Pairs::Map(entries) => entries,
            Pairs::Counted(_, inner) => match &**inner {
                Pairs::Map(entries) => entries,
                _ => &[],
            },
            _ => &[],
        };
        entries.iter().map(|(key, value)| (key.as_str(), value))
    }
}

fn pairs(value: &Value) -> Pairs {
    match value {
        Value::List(items) => Pairs::List(items.iter().map(pairs).collect()),
        Value::Map(entries) => Pairs::Map(
            entries
                .iter()
                .map(|(key, value)| (key.clone(), pairs(value)))
                .collect(),
        ),
        other => Pairs::Leaf(other.clone()),
    }
}

/// Every copy of `value` in which `change` has changed one list or map, however deep.
fn changed(value: &Pairs, change: &dyn Fn(&Pairs) -> Vec<Pairs>) -> Vec<Pairs> {
    let mut made = change(value);
    match value {
        Pairs::List(items) => {
            for (at, item) in items.iter().enumerate() {
                for new in changed(item, change) {
                    let mut copy = items.clone();
                    copy[at] = new;
                    made.push(Pairs::List(copy));
                }
            }
        }
        Pairs::Map(entries) => {
            for (at, (_, item)) in entries.iter().enumerate() {
                for new in changed(item, change) {
                    let mut copy = entries.clone();
                    copy[at].1 = new;
                    made.push(Pairs::Map(copy));
                }
            }
        }
        Pairs::Leaf(_) | Pairs::Counted(..) => {}
    }
    made
}

type Rule = fn(&Pairs) -> Result<(), RuleError>;

fn red() -> Value {
    m([("c", s("#ff0000")), ("tint", n(1))])
}

fn scheme() -> Value {
    m([
        "dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5",
        "accent6", "hlink", "folHlink",
    ]
    .map(|name| (name, s("#102030"))))
}

/// Every rule that reads a map or a list, with a good value that uses its keys.
fn rules() -> Vec<(&'static str, Rule, Value)> {
    let solid = || m([("type", s("solid")), ("color", red())]);
    let gradient = m([
        ("type", s("gradient")),
        ("angle", n(0)),
        (
            "stops",
            l([l([n(0), red()]), l([n(1), red()]), l([n(2), red()])]),
        ),
    ]);
    let picture = m([
        ("type", s("image")),
        ("image", s("i1")),
        ("mode", s("tile")),
        ("alpha", n(1)),
    ]);
    let level = m([("size", n(100)), ("bold", b(true)), ("color", red())]);
    let src = "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
    let valued = |value: Value| m([("value", value)]);
    vec![
        ("color", |v| color(v).map(drop), red()),
        ("colors", |v| color_scheme(v).map(drop), scheme()),
        (
            "colorMap",
            |v| color_map(v).map(drop),
            m([("bg1", s("dk1"))]),
        ),
        (
            "fonts",
            |v| fonts(v).map(drop),
            m([("major", s("A")), ("minor", s("B"))]),
        ),
        ("solid fill", |v| fill(v).map(drop), solid()),
        ("gradient fill", |v| fill(v).map(drop), gradient),
        ("image fill", |v| fill(v).map(drop), picture),
        ("line", |v| line(v).map(drop), with(&solid(), "width", n(1))),
        (
            "link to a URL",
            |v| link(v).map(drop),
            m([("href", s("#a"))]),
        ),
        (
            "link to a page",
            |v| link(v).map(drop),
            m([("page", s("s1"))]),
        ),
        (
            "transition",
            |v| transition(v).map(drop),
            m([("type", s("fade")), ("ms", n(100))]),
        ),
        ("levels", |v| levels(v).map(drop), l([level.clone(), level])),
        (
            "bold mark",
            |v| mark("bold", v).map(drop),
            m([("off", b(true))]),
        ),
        ("color mark", |v| mark("color", v).map(drop), valued(red())),
        ("size mark", |v| mark("size", v).map(drop), valued(n(100))),
        ("font mark", |v| mark("font", v).map(drop), valued(s("A"))),
        (
            "link mark",
            |v| mark("link", v).map(drop),
            m([("page", s("s1"))]),
        ),
        ("adjust", |v| adjust(v).map(drop), nums([1.0, 2.0, 3.0])),
        ("ends", |v| ends(v).map(drop), l([s("none"), s("arrow")])),
        (
            "placeholder",
            |v| placeholder(v).map(drop),
            l([s("body"), n(1)]),
        ),
        ("frame", |v| frame(v).map(drop), nums([0.0; 4])),
        ("inset", |v| inset(v).map(drop), nums([0.0; 4])),
        ("crop", |v| crop(v).map(drop), nums([0.0; 4])),
        (
            "slide size",
            |v| slide_size(v).map(drop),
            nums([914_400.0; 2]),
        ),
        ("fit", |v| fit(v).map(drop), nums([1_000.0, 0.0])),
        (
            "image entry",
            |v| image_entry(v).map(drop),
            l([s(src), n(1), n(1)]),
        ),
        ("spanTo", |v| span_to(v).map(drop), l([s("r1"), s("c1")])),
    ]
}

/// The values of `change` that some rule takes, after its good value passed.
fn taken(change: &dyn Fn(&Pairs) -> Vec<Pairs>) -> Vec<String> {
    let mut taken = Vec::new();
    for (name, rule, good) in rules() {
        let good = pairs(&good);
        assert_eq!(rule(&good), Ok(()), "{name}");
        for bad in changed(&good, change) {
            if rule(&bad) != Err(RuleError::Invalid) {
                taken.push(format!("{name}: {bad:?}"));
            }
        }
    }
    taken
}

#[test]
fn a_key_twice_is_refused_by_every_rule_that_reads_a_map() {
    let twice = |value: &Pairs| match value {
        Pairs::Map(entries) => (0..entries.len())
            .map(|at| {
                let mut copy = entries.clone();
                copy.push(entries[at].clone());
                Pairs::Map(copy)
            })
            .collect(),
        _ => Vec::new(),
    };
    let taken = taken(&twice);
    assert!(taken.is_empty(), "{}", taken.join("\n"));
}

/// The same list or map, saying that it holds `by` more or fewer than it gives.
fn miscounted(by: isize) -> impl Fn(&Pairs) -> Vec<Pairs> {
    move |value| {
        let len = match value {
            Pairs::List(items) => items.len(),
            Pairs::Map(entries) => entries.len(),
            _ => return Vec::new(),
        };
        let count = len.checked_add_signed(by);
        count
            .map(|count| Pairs::Counted(count, Box::new(value.clone())))
            .into_iter()
            .collect()
    }
}

#[test]
fn more_than_was_counted_is_refused_and_not_cut_off() {
    let taken = taken(&miscounted(-1));
    assert!(taken.is_empty(), "{}", taken.join("\n"));
}

#[test]
fn fewer_than_was_counted_is_refused() {
    let taken = taken(&miscounted(1));
    assert!(taken.is_empty(), "{}", taken.join("\n"));
}
