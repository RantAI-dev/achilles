//! Drives an object that names its own wake-ups.

use std::fmt::Debug;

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
