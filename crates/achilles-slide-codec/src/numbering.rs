//! R10: the number of a numbered paragraph and the sign it reads as.

use crate::limits::MAX_LEVEL_STYLES;

/// Above this, letters and Roman numbers are written as digits.
const LAST_WRITTEN: u32 = 3_999;

/// A paragraph that a later one of its level can go on from.
#[derive(Debug, Clone, Copy)]
struct Before<'a> {
    numbered: bool,
    numbering: &'a str,
    start: u16,
    number: u32,
}

/// Walks the paragraphs of one body in order. Per level it keeps the last paragraph that no
/// paragraph of a lower level has come after, so one step looks at nine places and never back.
#[derive(Debug, Default)]
pub struct Numbering<'a> {
    before: [Option<Before<'a>>; MAX_LEVEL_STYLES],
}

impl<'a> Numbering<'a> {
    /// Takes the next paragraph, and gives its number when its `list` is `number`.
    pub fn take(
        &mut self,
        level: u8,
        list: &str,
        numbering: &'a str,
        start: Option<u16>,
    ) -> Option<u32> {
        let level = usize::from(level).min(MAX_LEVEL_STYLES - 1);
        let numbered = list == "number";
        let start = start.unwrap_or(1);
        for deeper in self.before.iter_mut().skip(level + 1) {
            *deeper = None;
        }
        let place = self.before.get_mut(level)?;
        let goes_on = place.filter(|before| {
            before.numbered && before.numbering == numbering && before.start == start
        });
        let number = goes_on.map_or(u32::from(start), |before| before.number.saturating_add(1));
        *place = Some(Before {
            numbered,
            numbering,
            start,
            number,
        });
        numbered.then_some(number)
    }
}

/// `number` as `numbering` writes it: `1.`, `1)`, `a.`, `a)`, `A.`, `A)`, `i.` or `I.`.
#[must_use]
pub fn sign(number: u32, numbering: &str) -> String {
    let mut marks = numbering.chars();
    let style = marks.next().unwrap_or('1');
    let end = marks.next().unwrap_or('.');
    let written = (1..=LAST_WRITTEN).contains(&number);
    let mut sign = match style {
        'a' | 'A' if written => letters(number),
        'i' | 'I' if written => roman(number),
        _ => number.to_string(),
    };
    if style.is_ascii_uppercase() {
        sign.make_ascii_uppercase();
    }
    sign.push(end);
    sign
}

/// a to z, then aa to zz, then three letters, and so on.
fn letters(number: u32) -> String {
    let at = number - 1;
    let letter = char::from(b'a' + (at % 26) as u8);
    std::iter::repeat_n(letter, (at / 26 + 1) as usize).collect()
}

fn roman(mut number: u32) -> String {
    const PARTS: [(u32, &str); 13] = [
        (1_000, "m"),
        (900, "cm"),
        (500, "d"),
        (400, "cd"),
        (100, "c"),
        (90, "xc"),
        (50, "l"),
        (40, "xl"),
        (10, "x"),
        (9, "ix"),
        (5, "v"),
        (4, "iv"),
        (1, "i"),
    ];
    let mut roman = String::new();
    for (value, part) in PARTS {
        while number >= value {
            roman.push_str(part);
            number -= value;
        }
    }
    roman
}
