//! `word/numbering.xml`: the marker of each list paragraph and the number Word would show on it.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::docx::read::styles::Styles;
use crate::docx::read::xml::Xml;
use crate::error::OfficeError;

/// The most abstract lists and the most instances of them.
const MAX_LISTS: usize = 20_000;
/// The levels Word has.
pub(super) const LEVELS: usize = 9;
/// The longest chain of `w:numStyleLink` that is followed.
const MAX_LINKS: usize = 8;
const MAX_START: i64 = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Marker {
    Bullet,
    /// A box that is ticked or not.
    Task(bool),
    /// The `type` of an `orderedList`.
    Ordered(Option<&'static str>),
}

#[derive(Clone, Debug)]
struct Level {
    start: i64,
    marker: Marker,
    /// Its label is one this editor cannot show: another number format, or several numbers.
    unkept: bool,
    /// `w:lvlRestart`: 0 never restarts, `n` only below the first `n` levels.
    restart: Option<i64>,
    /// Where its text starts, in twentieths of a point.
    indent: Option<i64>,
    style: Option<String>,
}

impl Level {
    fn missing() -> Self {
        Self {
            start: 1,
            marker: Marker::Bullet,
            unkept: false,
            restart: None,
            indent: None,
            style: None,
        }
    }

    fn read(level: &Xml) -> Self {
        let format = level.val("numFmt").unwrap_or("decimal");
        let text = level.val("lvlText").unwrap_or_default();
        let picture = level.child("lvlPicBulletId").is_some();
        let (marker, unknown) = match format {
            "bullet" | "none" => (bullet_of(text), false),
            _ if picture => (Marker::Bullet, false),
            "decimal" => (Marker::Ordered(None), false),
            "lowerLetter" => (Marker::Ordered(Some("a")), false),
            "upperLetter" => (Marker::Ordered(Some("A")), false),
            "lowerRoman" => (Marker::Ordered(Some("i")), false),
            "upperRoman" => (Marker::Ordered(Some("I")), false),
            _ => (Marker::Ordered(None), true),
        };
        let ordered = matches!(marker, Marker::Ordered(_));
        let indent = level.child("pPr").and_then(|of| of.child("ind"));
        Self {
            start: level.val_int("start").unwrap_or(1).clamp(0, MAX_START),
            marker,
            unkept: unknown || ordered && text.matches('%').count() > 1,
            restart: level.val_int("lvlRestart"),
            indent: indent.and_then(|ind| ind.int("left").or_else(|| ind.int("start"))),
            style: level.val("pStyle").map(str::to_owned),
        }
    }
}

fn bullet_of(text: &str) -> Marker {
    match text {
        "\u{2610}" => Marker::Task(false),
        "\u{2611}" | "\u{2612}" => Marker::Task(true),
        _ => Marker::Bullet,
    }
}

#[derive(Default)]
struct Abstract {
    levels: BTreeMap<usize, Level>,
    /// The numbering style whose list this one is.
    style_link: Option<String>,
}

struct Instance {
    list: i64,
    starts: BTreeMap<usize, i64>,
    levels: BTreeMap<usize, Level>,
}

/// One paragraph of a list.
#[derive(Clone, Copy, Debug)]
pub(super) struct Item {
    /// The `w:numId`.
    pub instance: i64,
    pub level: usize,
    pub marker: Marker,
    pub number: i64,
    pub indent: i64,
    pub unkept: bool,
}

#[derive(Default)]
pub(super) struct Numbering {
    abstracts: HashMap<i64, Abstract>,
    instances: HashMap<i64, Instance>,
    /// The abstract list whose levels another takes through a numbering style.
    links: HashMap<i64, i64>,
    /// The last number of each level, shared by the instances of one abstract list.
    counters: HashMap<i64, [Option<i64>; LEVELS]>,
    /// The instance levels whose own start has been used.
    started: HashSet<(i64, usize)>,
}

fn level_of(element: &Xml) -> Option<usize> {
    let level = usize::try_from(element.int("ilvl")?).ok()?;
    (level < LEVELS).then_some(level)
}

impl Numbering {
    pub(super) fn read(root: &Xml, styles: &mut Styles) -> Result<Self, OfficeError> {
        let mut numbering = Self::default();
        for list in root.all("abstractNum") {
            if numbering.abstracts.len() >= MAX_LISTS {
                return Err(OfficeError::PayloadTooLarge);
            }
            let Some(id) = list.int("abstractNumId") else {
                continue;
            };
            let levels = list
                .all("lvl")
                .filter_map(|level| Some((level_of(level)?, Level::read(level))))
                .collect();
            let style_link = list.val("numStyleLink").map(str::to_owned);
            numbering
                .abstracts
                .insert(id, Abstract { levels, style_link });
        }
        for instance in root.all("num") {
            if numbering.instances.len() >= MAX_LISTS {
                return Err(OfficeError::PayloadTooLarge);
            }
            let (Some(id), Some(list)) = (instance.int("numId"), instance.val_int("abstractNumId"))
            else {
                continue;
            };
            let mut starts = BTreeMap::new();
            let mut levels = BTreeMap::new();
            for change in instance.all("lvlOverride") {
                let Some(level) = level_of(change) else {
                    continue;
                };
                if let Some(start) = change.val_int("startOverride") {
                    starts.insert(level, start.clamp(0, MAX_START));
                }
                if let Some(own) = change.child("lvl") {
                    levels.insert(level, Level::read(own));
                }
            }
            numbering.instances.insert(
                id,
                Instance {
                    list,
                    starts,
                    levels,
                },
            );
        }
        numbering.follow_links(styles);
        Ok(numbering)
    }

    /// Finds the list behind each `w:numStyleLink`, giving up on a cycle.
    fn follow_links(&mut self, styles: &mut Styles) {
        let linked: Vec<i64> = self
            .abstracts
            .iter()
            .filter(|(_, list)| list.style_link.is_some())
            .map(|(id, _)| *id)
            .collect();
        for id in linked {
            let mut at = id;
            for _ in 0..MAX_LINKS {
                let Some(style) = self
                    .abstracts
                    .get(&at)
                    .and_then(|list| list.style_link.as_deref())
                else {
                    break;
                };
                let next = styles.get(style).paragraph.num_id;
                let Some(next) = next.and_then(|num| self.instances.get(&num)) else {
                    break;
                };
                at = next.list;
            }
            if at != id {
                self.links.insert(id, at);
            }
        }
    }

    fn level<'a>(&'a self, instance: &'a Instance, list: i64, level: usize) -> Option<&'a Level> {
        let own = instance.levels.get(&level);
        own.or_else(|| self.abstracts.get(&list)?.levels.get(&level))
    }

    /// The level of the list `num` that is tied to the paragraph style `style`.
    pub(super) fn level_of_style(&self, num: i64, style: &str) -> Option<usize> {
        let instance = self.instances.get(&num)?;
        let list = *self.links.get(&instance.list).unwrap_or(&instance.list);
        let levels = &self.abstracts.get(&list)?.levels;
        let tied = levels
            .iter()
            .find(|(_, level)| level.style.as_deref() == Some(style));
        tied.map(|(at, _)| *at)
    }

    /// Counts one paragraph of the list `num` at `level`. `None` for a list that is not there.
    pub(super) fn next(&mut self, num: i64, level: usize) -> Option<Item> {
        let level = level.min(LEVELS - 1);
        let instance = self.instances.get(&num)?;
        let list = *self.links.get(&instance.list).unwrap_or(&instance.list);
        let definition = self
            .level(instance, list, level)
            .cloned()
            .unwrap_or_else(Level::missing);
        // The levels below that begin again after this one.
        let restarted: Vec<usize> = (level + 1..LEVELS)
            .filter(|deeper| {
                match self
                    .level(instance, list, *deeper)
                    .and_then(|of| of.restart)
                {
                    Some(0) => false,
                    Some(above) => i64::try_from(level).is_ok_and(|level| level < above),
                    None => true,
                }
            })
            .collect();
        let start = instance.starts.get(&level).copied();
        let first_use = start.is_some() && self.started.insert((num, level));
        let counters = self.counters.entry(list).or_default();
        for deeper in restarted {
            if let Some(counter) = counters.get_mut(deeper) {
                *counter = None;
            }
        }
        let counter = counters.get_mut(level)?;
        let number = match (start, *counter) {
            (Some(start), _) if first_use => start,
            (_, Some(last)) => last.saturating_add(1),
            (start, None) => start.unwrap_or(definition.start),
        };
        *counter = Some(number);
        let steps = i64::try_from(level).map_or(1, |level| level + 1);
        Some(Item {
            instance: num,
            level,
            marker: definition.marker,
            number,
            indent: definition.indent.unwrap_or(720 * steps),
            unkept: definition.unkept,
        })
    }
}
