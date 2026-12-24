//! Replays every case of a part and reports each case that differs, with the fields that do.

use std::fmt::{Debug, Write as _};
use std::panic::{AssertUnwindSafe, catch_unwind};

use serde_json::{Value, json};

use crate::common::{Step, case_files, mismatch, state_after, steps};

/// Every field that differs, by its path, so a field one side does not have is named.
fn differences(go: &Value, rust: &Value, at: &str, found: &mut Vec<String>) {
    match (go, rust) {
        (Value::Object(go), Value::Object(rust)) => {
            for (key, value) in go {
                let path = format!("{at}.{key}");
                match rust.get(key) {
                    Some(other) => differences(value, other, &path, found),
                    None => found.push(format!("field {path} of the Go dump is missing in Rust")),
                }
            }
            for key in rust.keys().filter(|key| !go.contains_key(*key)) {
                found.push(format!("field {at}.{key} is not in the Go dump"));
            }
        }
        (Value::Array(go), Value::Array(rust)) if go.len() == rust.len() => {
            for (index, (value, other)) in go.iter().zip(rust).enumerate() {
                differences(value, other, &format!("{at}[{index}]"), found);
            }
        }
        _ if go != rust => found.push(format!("{at}: expected {go}, got {rust}")),
        _ => {}
    }
}

fn compare(
    case: &Value,
    step: &Step<'_>,
    what: &str,
    go: &Value,
    rust: &Value,
) -> Result<(), String> {
    if go == rust {
        return Ok(());
    }
    let mut found = Vec::new();
    differences(go, rust, "", &mut found);
    Err(format!(
        "{}\n  {}",
        mismatch(case, step, what, go, rust),
        found.join("\n  ")
    ))
}

/// A panic of the port or of the replay is the failure of one case, not the end of the run.
fn guarded<T>(run: impl FnOnce() -> T) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(run)).map_err(|cause| {
        let text = cause
            .downcast_ref::<&str>()
            .map(|text| (*text).to_owned())
            .or_else(|| cause.downcast_ref::<String>().cloned());
        format!("panic: {}", text.unwrap_or_default())
    })
}

/// One case up to its first difference.
fn replay<T>(
    case: &Value,
    new: &impl Fn(&Value) -> T,
    call: &impl Fn(&mut T, &Step<'_>) -> Vec<Value>,
    dump: &impl Fn(&mut T) -> Value,
) -> Result<(), String> {
    let id = &case["id"];
    let mut object =
        guarded(|| new(&case["init"])).map_err(|e| format!("{id} init {}: {e}", case["init"]))?;
    let steps = steps(case);
    let mut dumps = 0;
    for step in &steps {
        let go = Value::from(step.outputs.to_vec());
        let rust = guarded(|| Value::from(call(&mut object, step)))
            .map_err(|e| mismatch(case, step, "replay", &go, &json!(e)))?;
        compare(case, step, "output", &go, &rust)?;
        if let Some(go) = state_after(case, step.number) {
            dumps += 1;
            let rust = guarded(|| dump(&mut object))
                .map_err(|e| mismatch(case, step, "state", go, &json!(e)))?;
            compare(case, step, "state", go, &rust)?;
        }
    }
    let recorded = case["state"].as_array().expect("state is an array").len();
    if dumps != recorded {
        return Err(format!("{id}: {dumps} of {recorded} state dumps compared"));
    }
    let last = steps.last().ok_or_else(|| format!("{id}: no steps"))?;
    let go = &case["final"];
    let rust = guarded(|| dump(&mut object))
        .map_err(|e| mismatch(case, last, "final state", go, &json!(e)))?;
    compare(case, last, "final state", go, &rust)
}

/// A part with no case file fails in [`case_files`].
pub fn run_part<T>(
    part: &str,
    new: impl Fn(&Value) -> T,
    call: impl Fn(&mut T, &Step<'_>) -> Vec<Value>,
    dump: impl Fn(&mut T) -> Value,
) {
    let (mut passed, mut total) = (0, 0);
    let mut report = String::new();
    for file in case_files(part) {
        let profile = file.path.file_stem().unwrap().to_string_lossy();
        assert!(
            file.header["part"] == part && file.header["cases"] == file.cases.len(),
            "{}: header {} does not fit the file",
            file.path.display(),
            file.header
        );
        let mut good = 0;
        let mut failures = String::new();
        for case in &file.cases {
            let result = guarded(|| replay(case, &new, &call, &dump))
                .map_err(|e| format!("{}: {e}", case["id"]))
                .and_then(|result| result);
            match result {
                Ok(()) => good += 1,
                Err(text) => writeln!(failures, "{text}").unwrap(),
            }
        }
        writeln!(
            report,
            "parity {part}/{profile}: {good} of {} cases\n{failures}",
            file.cases.len()
        )
        .unwrap();
        passed += good;
        total += file.cases.len();
    }
    println!("{report}parity {part}: {passed} of {total} cases");
    assert!(total > 0, "parity {part}: no cases");
    assert!(passed == total, "parity {part}: {passed} of {total} cases");
}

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
