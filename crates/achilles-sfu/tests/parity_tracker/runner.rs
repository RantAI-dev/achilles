//! What the three parts share besides the harness: the readers of a case and the wake-up check.

use std::fmt::Debug;

use serde_json::Value;

use crate::common::Step;

pub fn int(value: &Value) -> i64 {
    value
        .as_i64()
        .unwrap_or_else(|| panic!("a signed number that fits: {value}"))
}

pub fn number<T: TryFrom<i64>>(value: &Value) -> T {
    T::try_from(int(value)).unwrap_or_else(|_| panic!("a number that fits: {value}"))
}

pub fn flag(value: &Value) -> bool {
    value.as_bool().expect("a boolean")
}

/// An object with exactly these keys.
pub fn keys(value: &Value, expected: &[&str]) {
    let object = value.as_object().expect("an object");
    assert!(
        object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key)),
        "unknown keys in {value}"
    );
}

pub fn unknown(step: &Step<'_>) -> ! {
    panic!(
        "unknown step {} with {} inputs",
        step.name,
        step.inputs.len()
    )
}

/// Go's goroutines wake by themselves. The port is woken by its caller, so one object is asked once
/// per step and a second one at each time it names, and both have to say the same.
pub fn woken_events<T, E: PartialEq + Debug>(
    object: &mut T,
    now: i64,
    next_wake_up: impl Fn(&T) -> Option<i64>,
    mut process: impl FnMut(&mut T, i64) -> Vec<E>,
) -> Vec<E> {
    let mut heard = Vec::new();
    while let Some(at) = next_wake_up(object).filter(|at| *at <= now) {
        heard.extend(process(object, at));
        assert!(
            next_wake_up(object).is_none_or(|next| next > at),
            "a wake-up at {at} leaves one that is not later"
        );
    }
    // what a call other than a wake-up told the listener
    heard.extend(process(object, now));
    heard
}
