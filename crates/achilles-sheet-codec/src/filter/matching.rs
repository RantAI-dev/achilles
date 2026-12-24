//! Whether a row passes the condition of one column. The caller has the shown text of the cell and
//! its number, if it has one; a row shows when it passes every column.

use std::collections::HashSet;

use super::{Condition, DateOp, List, NumberOp, Test, TextOp};
use crate::limits::MAX_FILTER_TEXT_UTF16;

/// One condition, compiled once for many cells: the list as a set and the text operand in lower
/// case.
#[derive(Debug, Clone)]
pub struct Matcher {
    /// The texts of the list, and whether it is a `show` list.
    list: Option<(HashSet<String>, bool)>,
    test: Option<Test>,
}

impl Condition {
    #[must_use]
    pub fn matcher(&self) -> Matcher {
        let set = |texts: &[String]| texts.iter().cloned().collect();
        let list = self.list.as_ref().map(|list| match list {
            List::Hide(texts) => (set(texts), false),
            List::Show(texts) => (set(texts), true),
        });
        let test = self.test.as_ref().map(|test| match test {
            Test::Text(op, value) => Test::Text(*op, value.to_lowercase()),
            other => other.clone(),
        });
        Matcher { list, test }
    }
}

impl Matcher {
    /// `text` is what the cell shows, empty for a cell without content or under a merge.
    #[must_use]
    pub fn passes(&self, text: &str, number: Option<f64>) -> bool {
        let text = cut(text);
        let listed = self
            .list
            .as_ref()
            .is_none_or(|(texts, show)| texts.contains(text) == *show);
        listed
            && self
                .test
                .as_ref()
                .is_none_or(|test| holds(test, text, number))
    }
}

/// The first 255 UTF-16 units of `text`, never part of a character.
fn cut(text: &str) -> &str {
    let mut units = 0;
    let end = text.char_indices().find_map(|(at, c)| {
        units += c.len_utf16();
        (units > MAX_FILTER_TEXT_UTF16).then_some(at)
    });
    end.and_then(|end| text.get(..end)).unwrap_or(text)
}

fn holds(test: &Test, text: &str, number: Option<f64>) -> bool {
    match test {
        Test::Empty => text.is_empty(),
        Test::NotEmpty => !text.is_empty(),
        Test::Text(op, value) => {
            let text = text.to_lowercase();
            match op {
                TextOp::Contains => text.contains(value),
                TextOp::NotContains => !text.contains(value),
                TextOp::StartsWith => text.starts_with(value),
                TextOp::EndsWith => text.ends_with(value),
                TextOp::Is => text == *value,
            }
        }
        Test::Number(op, value) => match number {
            None => *op == NumberOp::Ne,
            Some(number) => match op {
                NumberOp::Eq => number == *value,
                NumberOp::Ne => number != *value,
                NumberOp::Gt => number > *value,
                NumberOp::Ge => number >= *value,
                NumberOp::Lt => number < *value,
                NumberOp::Le => number <= *value,
            },
        },
        Test::Between { negated, value, to } => match number {
            None => *negated,
            Some(number) => (value.min(*to)..=value.max(*to)).contains(&number) != *negated,
        },
        Test::Date(op, day) => number.is_some_and(|number| {
            // A time of day falls on its day.
            let (on, day) = (number.floor(), f64::from(*day));
            match op {
                DateOp::Is => on == day,
                DateOp::Before => on < day,
                DateOp::After => on > day,
            }
        }),
    }
}
