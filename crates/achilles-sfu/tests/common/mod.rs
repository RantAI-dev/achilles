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

use serde_json::{Value, json};

/// Names a folder of case files to use instead of the committed ones.
pub const CASES_ENV: &str = "ACHILLES_SFU_CASES";

/// The recorder dumps the state after every 16th step.
pub const DUMP_EVERY: usize = 16;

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
/// The panic comes after the last case; the report before it names the first difference of each one
/// that has one.
///
/// `files` names every profile of the part with its number of cases. The committed folder holds
/// exactly these, and the folder named by [`CASES_ENV`] at least these.
///
/// `new` builds the object from `init`. `call` runs one step and returns its outputs in the order of
/// the README. `dump` returns the inner state with the same keys as the recorded one.
pub fn run_part<T>(
    part: &str,
    files: &[(&str, usize)],
    new: impl Fn(&Value) -> T,
    call: impl Fn(&mut T, &Step<'_>) -> Vec<Value>,
    dump: impl Fn(&T) -> Value,
) {
    use std::fmt::Write as _;

    let other = std::env::var_os(CASES_ENV);
    let committed = other.is_none();
    let dir = other.map_or_else(fixtures_dir, PathBuf::from).join(part);
    // A folder that can not be read holds nothing, so every file of the list is reported.
    let mut names: Vec<String> = std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .map(|entry| entry.expect("a readable folder").file_name())
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| committed || name.ends_with(".jsonl"))
        .chain(files.iter().map(|(profile, _)| format!("{profile}.jsonl")))
        .collect();
    names.sort();
    names.dedup();

    let mut wrong = Vec::new();
    let (mut passed, mut total) = (0, 0);
    let mut report = String::new();
    for name in &names {
        let profile = name.strip_suffix(".jsonl");
        let listed = files.iter().find(|(listed, _)| profile == Some(*listed));
        let path = dir.join(name);
        let file = read_file(&path);
        let found = file.as_ref().map_or(0, |file| file.cases.len());
        let fits = match listed {
            Some(&(_, expected)) if committed => found == expected,
            Some(&(_, expected)) => found >= expected,
            None => !committed,
        };
        if !fits {
            wrong.push(format!(
                "parity {part}: {name}: {} cases expected, {found} found in {}",
                listed.map_or(0, |&(_, expected)| expected),
                dir.display()
            ));
        }
        if let Err(error) = &file
            && path.exists()
        {
            wrong.push(error.clone());
        }
        let (Some(profile), Ok(file)) = (profile, file) else {
            continue;
        };
        if file.header["part"] != part
            || file.header["profile"] != profile
            || file.header["cases"] != file.cases.len()
        {
            wrong.push(format!(
                "{}: header {} does not fit the file",
                path.display(),
                file.header
            ));
        }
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
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    assert!(total > 0, "parity {part}: no cases");
    assert!(passed == total, "parity {part}: {passed} of {total} cases");
}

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
        _ if go != rust => found.push(format!("{at}: Go {go}, Rust {rust}")),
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
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(run)).map_err(|cause| {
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
    dump: &impl Fn(&T) -> Value,
) -> Result<(), String> {
    let id = &case["id"];
    keys(case, &["id", "init", "steps", "state", "final"]);
    let steps = steps(case);
    // A dump at a step the replay never reaches, or one that is not there, would go uncompared.
    // A part without inner state has neither a dump nor a final state.
    let dumped: Vec<Option<u64>> = list(&case["state"])
        .iter()
        .map(|entry| entry[0].as_u64())
        .collect();
    let expected: Vec<Option<u64>> = (1..=steps.len() / DUMP_EVERY)
        .map(|nth| u64::try_from(nth * DUMP_EVERY).ok())
        .collect();
    let stateless = dumped.is_empty() && case["final"] == json!({});
    if !stateless && dumped != expected {
        return Err(format!(
            "{id}: dumps at the steps {dumped:?}, expected at {expected:?}"
        ));
    }
    let mut object =
        guarded(|| new(&case["init"])).map_err(|e| format!("{id} init {}: {e}", case["init"]))?;
    for step in &steps {
        let go = Value::from(step.outputs.to_vec());
        // After `invalid` (Go panicked) the port must not have changed.
        let before = (step.outputs.first() == Some(&json!("invalid"))).then(|| dump(&object));
        let rust = guarded(|| Value::from(call(&mut object, step)))
            .map_err(|e| mismatch(case, step, "replay", &go, &json!(e)))?;
        compare(case, step, "output", &go, &rust)?;
        if let Some(before) = before {
            compare(case, step, "state after invalid", &before, &dump(&object))?;
        }
        if let Some(go) = state_after(case, step.number) {
            let rust = guarded(|| dump(&object))
                .map_err(|e| mismatch(case, step, "state", go, &json!(e)))?;
            compare(case, step, "state", go, &rust)?;
        }
    }
    let last = steps.last().ok_or_else(|| format!("{id}: no steps"))?;
    let go = &case["final"];
    let rust = guarded(|| dump(&object))
        .map_err(|e| mismatch(case, last, "final state", go, &json!(e)))?;
    compare(case, last, "final state", go, &rust)
}

/// An object with exactly these keys.
fn keys(value: &Value, expected: &[&str]) {
    let object = value.as_object().expect("an object");
    assert!(
        object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key)),
        "unknown keys in {value}"
    );
}

fn list(value: &Value) -> &[Value] {
    value
        .as_array()
        .unwrap_or_else(|| panic!("{value} is no list"))
}
