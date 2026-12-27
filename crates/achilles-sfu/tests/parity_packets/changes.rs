//! What a step changed in the dump, in the form the recorder writes it.

use serde_json::{Map, Value, json};

/// The fields of `after` that `before` does not have with the same value. Only an object is looked
/// into, everything else counts as a whole.
pub fn between(before: &Value, after: &Value) -> Value {
    let before = before.as_object().expect("a dump");
    let after = after.as_object().expect("a dump");
    let gone: Vec<&String> = before
        .keys()
        .filter(|key| !after.contains_key(*key))
        .collect();
    assert!(gone.is_empty(), "the fields {gone:?} went away");
    let mut changed = Map::new();
    for (key, value) in after {
        match before.get(key) {
            Some(old) if old == value => {}
            Some(old @ Value::Object(_)) if value.is_object() => {
                changed.insert(key.clone(), between(old, value));
            }
            _ => {
                changed.insert(key.clone(), value.clone());
            }
        }
    }
    Value::Object(changed)
}

/// Puts the changes of one step into the state before it.
pub fn merge(state: &mut Value, changes: &Value) {
    let state = state.as_object_mut().expect("a state");
    for (key, value) in changes.as_object().expect("the changes of a step") {
        match state.get_mut(key) {
            Some(old @ Value::Object(_)) if value.is_object() => merge(old, value),
            _ => {
                state.insert(key.clone(), value.clone());
            }
        }
    }
}

#[test]
fn the_changes_put_into_the_old_state_give_the_new_one() {
    let before = json!({"a": 1, "b": {"c": [1, 2], "d": null}, "e": null});
    let after = json!({"a": 1, "b": {"c": [1, 3], "d": null}, "e": {"f": 0}});
    let changed = between(&before, &after);
    assert_eq!(changed, json!({"b": {"c": [1, 3]}, "e": {"f": 0}}));
    let mut state = before.clone();
    merge(&mut state, &changed);
    assert_eq!(state, after);
    assert_eq!(between(&after, &after), json!({}));
}
