//! Which cells pass the condition of one column of a filter. The rule that reads a condition and
//! the one that matches are those of achilles-sheet-codec.

use std::vec::IntoIter;

use achilles_sheet_codec::filter::{Condition, Item, Source, read_filter};
use serde_json::Value;

/// The next thing a reader of a stored filter meets.
enum Token<'a> {
    Item(Item<'a>),
    Key(&'a str),
}

struct Tokens<'a>(IntoIter<Token<'a>>);

impl<'a> Source<'a> for Tokens<'a> {
    fn item(&mut self) -> Option<Item<'a>> {
        match self.0.next()? {
            Token::Item(item) => Some(item),
            Token::Key(_) => None,
        }
    }

    fn key(&mut self) -> Option<&'a str> {
        match self.0.next()? {
            Token::Key(key) => Some(key),
            Token::Item(_) => None,
        }
    }
}

fn walk<'a>(value: &'a Value, out: &mut Vec<Token<'a>>) {
    let item = match value {
        Value::Number(number) => number.as_f64().map_or(Item::Other, Item::Number),
        Value::String(text) => Item::Text(text),
        Value::Array(items) => Item::List(items.len() as u64),
        Value::Object(entries) => Item::Map(entries.len() as u64),
        Value::Null | Value::Bool(_) => Item::Other,
    };
    out.push(Token::Item(item));
    match value {
        Value::Array(items) => items.iter().for_each(|one| walk(one, out)),
        Value::Object(entries) => {
            for (key, one) in entries {
                out.push(Token::Key(key));
                walk(one, out);
            }
        }
        _ => {}
    }
}

/// The codec reads a condition as part of a filter, so this one is read as that of a filter of one
/// column.
fn condition(value: &Value) -> Option<Condition> {
    let mut tokens = vec![Token::Item(Item::Map(4))];
    for key in ["top", "left", "right"] {
        tokens.extend([Token::Key(key), Token::Item(Item::Text("a"))]);
    }
    tokens.extend([
        Token::Key("cols"),
        Token::Item(Item::Map(1)),
        Token::Key("a"),
    ]);
    walk(value, &mut tokens);
    let filter = read_filter(&mut Tokens(tokens.into_iter())).ok()?;
    filter.cols.into_values().next()
}

/// One character for each cell, in order: `1` when it passes, else `0`. `None` for a condition that
/// breaks a rule of a filter, and for input of another shape.
pub fn passing(condition_json: &str, cells: &str) -> Option<String> {
    let matcher = condition(&serde_json::from_str(condition_json).ok()?)?.matcher();
    let cells: Vec<(String, Option<f64>)> = serde_json::from_str(cells).ok()?;
    Some(
        cells
            .iter()
            .map(|(text, number)| {
                if matcher.passes(text, *number) {
                    '1'
                } else {
                    '0'
                }
            })
            .collect(),
    )
}
