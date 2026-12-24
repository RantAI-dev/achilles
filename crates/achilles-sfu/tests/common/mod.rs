//! Reads the case files recorded from LiveKit's Go code (`tests/fixtures/README.md`) and compares a
//! port with them, step by step. A parity test includes this file with `mod common;`.
#![allow(
    dead_code,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests, and each test file uses only a part of this one"
)]

pub mod bwe;
pub mod cluster;
pub mod forwarder;
pub mod prober;
pub mod replay;
pub mod values;

use std::path::{Path, PathBuf};

use serde_json::Value;

/// Names a folder of case files to use instead of the committed ones.
pub const CASES_ENV: &str = "ACHILLES_SFU_CASES";

/// One `.jsonl` file: the header of line 1 and one case per line after it.
pub struct CaseFile {
    pub path: PathBuf,
    pub header: Value,
    pub cases: Vec<Value>,
}

pub struct Step<'a> {
    /// Counts from 1, as the numbers in `state` do.
    pub number: usize,
    pub name: &'a str,
    pub inputs: &'a [Value],
    /// What Go returned.
    pub outputs: &'a [Value],
}

pub fn fixtures_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

pub fn read_file(path: &Path) -> Result<CaseFile, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut lines = Vec::new();
    for (at, line) in text.lines().enumerate() {
        let value: Value = serde_json::from_str(line)
            .map_err(|e| format!("{}:{}: {e}", path.display(), at + 1))?;
        lines.push(value);
    }
    if lines.is_empty() {
        return Err(format!("{}: no header", path.display()));
    }
    let header = lines.remove(0);
    Ok(CaseFile {
        path: path.to_owned(),
        header,
        cases: lines,
    })
}

/// Every `.jsonl` file of a part, sorted by name. No file at all is an error, so a wrong folder does
/// not look like a pass.
pub fn case_files(part: &str) -> Vec<CaseFile> {
    let root = std::env::var_os(CASES_ENV).map_or_else(fixtures_dir, PathBuf::from);
    let dir = root.join(part);
    let mut paths: Vec<PathBuf> = std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("{}: {e}", dir.display()))
        .map(|entry| entry.expect("a readable folder").path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
        .collect();
    paths.sort();
    assert!(!paths.is_empty(), "no case files in {}", dir.display());
    paths
        .iter()
        .map(|path| read_file(path).unwrap_or_else(|e| panic!("{e}")))
        .collect()
}

pub fn steps(case: &Value) -> Vec<Step<'_>> {
    let list = case["steps"].as_array().expect("steps is an array");
    list.iter()
        .enumerate()
        .map(|(at, step)| {
            let step = step.as_array().expect("a step is an array");
            let arrow = step
                .iter()
                .position(|v| v == "=>")
                .expect("a step has \"=>\"");
            Step {
                number: at + 1,
                name: step[0].as_str().expect("a step starts with its name"),
                inputs: &step[1..arrow],
                outputs: &step[arrow + 1..],
            }
        })
        .collect()
}

/// The dump Go made after this step, if it made one.
pub fn state_after(case: &Value, number: usize) -> Option<&Value> {
    let list = case["state"].as_array().expect("state is an array");
    list.iter()
        .find(|entry| entry[0] == number)
        .map(|entry| &entry[1])
}

/// The last dump Go made before this step, with its step number.
fn last_state(case: &Value, number: usize) -> String {
    let list = case["state"].as_array().expect("state is an array");
    list.iter()
        .rev()
        .find(|entry| entry[0].as_u64().is_some_and(|n| n < number as u64))
        .map_or_else(
            || "none before this step".to_owned(),
            |entry| format!("after step {}: {}", entry[0], entry[1]),
        )
}

/// What to print when the port and Go differ at a step.
pub fn mismatch(case: &Value, step: &Step<'_>, what: &str, go: &Value, rust: &Value) -> String {
    format!(
        "{} step {}: {what} differs\n  input: {} {}\n  Go:    {go}\n  Rust:  {rust}\n  Go state {}",
        case["id"],
        step.number,
        step.name,
        Value::from(step.inputs.to_vec()),
        last_state(case, step.number),
    )
}

/// The text Go writes for a float in the case files, `strconv.FormatFloat(value, 'g', -1, 64)`.
pub fn go_float(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_owned();
    }
    if value.is_infinite() {
        return if value > 0.0 { "+Inf" } else { "-Inf" }.to_owned();
    }
    // Rust prints the same shortest digits, only the exponent looks different
    let text = format!("{value:e}");
    let (digits, exponent) = text.split_once('e').expect("an exponent");
    let exponent: i32 = exponent.parse().expect("a number");
    if (-4..6).contains(&exponent) {
        return format!("{value}");
    }
    let sign = if exponent < 0 { '-' } else { '+' };
    format!("{digits}e{sign}{:02}", exponent.abs())
}

/// Reads a float of a case file.
pub fn float(value: &Value) -> f64 {
    let text = value.as_str().expect("a float is a string");
    text.parse()
        .unwrap_or_else(|e| panic!("{text} is no float: {e}"))
}

/// Runs every case of a part and panics at the first difference.
///
/// `new` builds the object from `init`. `call` runs one step and returns its outputs in the order of
/// the README. `dump` returns the inner state with the same keys as the recorded one.
pub fn check_part<T>(
    part: &str,
    mut new: impl FnMut(&Value) -> T,
    mut call: impl FnMut(&mut T, &Step<'_>) -> Vec<Value>,
    mut dump: impl FnMut(&T) -> Value,
) {
    let mut cases = 0;
    let mut count = 0;
    for file in case_files(part) {
        for case in &file.cases {
            let mut object = new(&case["init"]);
            let steps = steps(case);
            for step in &steps {
                let rust = Value::from(call(&mut object, step));
                let go = Value::from(step.outputs.to_vec());
                assert!(go == rust, "{}", mismatch(case, step, "output", &go, &rust));
                if let Some(go) = state_after(case, step.number) {
                    let rust = dump(&object);
                    assert!(*go == rust, "{}", mismatch(case, step, "state", go, &rust));
                }
            }
            if let Some(step) = steps.last() {
                let (go, rust) = (&case["final"], dump(&object));
                assert!(
                    *go == rust,
                    "{}",
                    mismatch(case, step, "final state", go, &rust)
                );
            }
            cases += 1;
            count += steps.len();
        }
    }
    println!("{part}: {cases} cases, {count} steps, 0 mismatches");
}
