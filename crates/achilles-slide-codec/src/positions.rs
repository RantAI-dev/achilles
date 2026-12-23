//! New positions between two others, by writing rule W5. A position is the fraction `0.d1d2d3...`
//! in base 62, whose digits are in byte order, so the order of the strings is the order of the
//! numbers as long as no position ends in `0`.

use crate::ids::is_position;
use crate::limits::{MAX_ELEMENTS, MAX_POSITION_LEN, POSITION_CHOICES, POSITION_OPEN_STEPS};

const DIGITS: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE: i64 = 62;
/// Counting stops here: far more choices than are ever asked for.
const CAP: i64 = 1 << 40;

/// `n` positions, in order, between `before` and `after`; an end that is `None` is open. `random`
/// is the caller's random number.
///
/// No new thing is an empty list, whatever the neighbours are. Otherwise it gives nothing when no
/// position of 256 characters is left between the two (equal neighbours have none), when a
/// neighbour is not a position, and when `n` is more than any list can hold.
#[must_use]
pub fn between(
    before: Option<&str>,
    after: Option<&str>,
    n: usize,
    random: u64,
) -> Option<Vec<String>> {
    if n == 0 {
        return Some(Vec::new());
    }
    let valid = |end: Option<&str>| end.is_none_or(is_position);
    let ordered = before.zip(after).is_none_or(|(low, high)| low < high);
    if n > MAX_ELEMENTS || !valid(before) || !valid(after) || !ordered {
        return None;
    }
    // One new thing takes a slot. Several share the part of the gap after one slot, at as many more
    // digits as it takes to tell them apart.
    let n = n as u64;
    let extra = if n == 1 {
        0
    } else {
        (n + 1).ilog(62) as usize + 1
    };
    let open = before.is_some() != after.is_some();
    for len in 1..=MAX_POSITION_LEN - extra {
        let gap = Gap::new(before, after, len, n > 1);
        if gap.choices < POSITION_CHOICES {
            continue;
        }
        let window = if open {
            gap.choices.min(POSITION_OPEN_STEPS)
        } else {
            gap.choices
        };
        let step = 1 + random % window;
        let slot = if before.is_none() && after.is_some() {
            take(gap.top, step)
        } else {
            add(gap.low, step)
        };
        if n == 1 {
            return Some(vec![written(&slot)]);
        }
        let width = 62_u64.pow(extra as u32);
        return Some(
            (1..=n)
                .map(|index| {
                    let mut digits = slot.clone();
                    digits.extend(fraction(index * width / (n + 1), extra));
                    written(&digits)
                })
                .collect(),
        );
    }
    // A tight gap: everything that is left of it, at the longest length.
    let gap = Gap::new(before, after, MAX_POSITION_LEN, false);
    if gap.choices < n {
        return None;
    }
    if n == 1 {
        let step = 1 + random % gap.choices;
        return Some(vec![written(&add(gap.low, step))]);
    }
    let width = (gap.choices + 1) / (n + 1);
    Some(
        (1..=n)
            .map(|index| written(&add(gap.low.clone(), index * width)))
            .collect(),
    )
}

/// The gap between two ends, counted in steps of `len` digits. A number here is its whole part (0,
/// or 1 for the open top) followed by `len` digits.
struct Gap {
    /// The lower end, cut off to `len` digits.
    low: Vec<u8>,
    /// The first number that is not below the upper end: every choice is between `low` and it.
    top: Vec<u8>,
    /// How many numbers lie between them, no more than [`CAP`].
    choices: u64,
}

impl Gap {
    /// With `slots`, `top` is rounded down instead, so that the whole part after each choice still
    /// lies below the upper end.
    fn new(before: Option<&str>, after: Option<&str>, len: usize, slots: bool) -> Self {
        let digits = |end: &str| -> Vec<u8> {
            let mut number = vec![0];
            number.extend(end.bytes().map(digit).take(len));
            number.resize(len + 1, 0);
            number
        };
        let low = before.map_or_else(|| vec![0; len + 1], digits);
        let mut top = after.map_or_else(
            || {
                let mut one = vec![0; len + 1];
                if let Some(whole) = one.first_mut() {
                    *whole = 1;
                }
                one
            },
            digits,
        );
        if !slots && after.is_some_and(|end| end.len() > len) {
            top = add(top, 1);
        }
        let apart = top.iter().zip(&low).fold(0, |sum: i64, (&high, &low)| {
            (sum * BASE + i64::from(high) - i64::from(low)).min(CAP)
        });
        let choices = u64::try_from(apart - 1).unwrap_or(0);
        Self { low, top, choices }
    }
}

fn digit(byte: u8) -> u8 {
    let at = DIGITS.iter().position(|&d| d == byte);
    at.unwrap_or(0) as u8
}

/// `number` plus `steps` of its last digit.
fn add(mut number: Vec<u8>, steps: u64) -> Vec<u8> {
    let mut carry = steps;
    for digit in number.iter_mut().rev() {
        let sum = u64::from(*digit) + carry % 62;
        *digit = (sum % 62) as u8;
        carry = carry / 62 + sum / 62;
    }
    number
}

/// `number` minus `steps` of its last digit; `number` is larger.
fn take(mut number: Vec<u8>, steps: u64) -> Vec<u8> {
    let mut borrow = steps;
    for digit in number.iter_mut().rev() {
        let part = borrow % 62;
        let short = u64::from(*digit) < part;
        *digit = (u64::from(*digit) + if short { 62 } else { 0 } - part) as u8;
        borrow = borrow / 62 + u64::from(short);
    }
    number
}

/// The `len` digits of `value`.
fn fraction(value: u64, len: usize) -> Vec<u8> {
    add(vec![0; len], value)
}

/// The position of a number below 1: its digits without the whole part and the zeros at the end.
fn written(number: &[u8]) -> String {
    let digits = number.get(1..).unwrap_or_default();
    let end = digits.iter().rposition(|&d| d != 0).map_or(0, |at| at + 1);
    let digits = digits.iter().take(end);
    digits
        .filter_map(|&d| DIGITS.get(usize::from(d)).map(|&byte| char::from(byte)))
        .collect()
}
