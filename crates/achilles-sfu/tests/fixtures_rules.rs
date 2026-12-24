//! Rules for the recorded case files: small enough for the repository, and each file complete.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

mod common;

use std::path::{Path, PathBuf};

const MAX_BYTES: u64 = 2_500_000;
const LIVEKIT: &str = "8a74bad9688b94282ffb8f511a1f6645738886d1";

fn files_below(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).expect("a readable folder") {
        let path = entry.expect("a readable entry").path();
        if path.is_dir() {
            found.extend(files_below(&path));
        } else {
            found.push(path);
        }
    }
    found.sort();
    found
}

/// What is wrong with a file, or nothing.
fn fault(path: &Path) -> Result<(), String> {
    let file = common::read_file(path)?;
    let part = path.parent().and_then(Path::file_name).unwrap();
    let profile = path.file_stem().unwrap();
    let header = &file.header;
    let text = |key: &str| header[key].as_str().unwrap_or_default();
    let is_hex =
        |s: &str| !s.is_empty() && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    let checks = [
        ("format", header["format"] == 1),
        ("part", part == text("part")),
        ("profile", profile == text("profile")),
        ("livekit", text("livekit") == LIVEKIT),
        ("go", !text("go").is_empty()),
        ("oracle", is_hex(text("oracle"))),
        // cases recorded outside a generator have no seed
        (
            "seed",
            (header["seed"].is_null() && profile == "recorded")
                || (text("seed").len() == 16 && is_hex(text("seed"))),
        ),
        ("cases", header["cases"] == file.cases.len()),
    ];
    if let Some((key, _)) = checks.iter().find(|(_, right)| !right) {
        return Err(format!("{}: wrong \"{key}\" in {header}", path.display()));
    }
    for (at, case) in file.cases.iter().enumerate() {
        let id = format!("{}/{}/{at:06}", text("part"), text("profile"));
        if case["id"] != id.as_str() || !case["steps"].is_array() {
            return Err(format!(
                "{}: line {} is not case {id}",
                path.display(),
                at + 2
            ));
        }
    }
    Ok(())
}

#[test]
fn the_case_files_stay_small() {
    let bytes: u64 = files_below(&common::fixtures_dir())
        .iter()
        .map(|path| path.metadata().expect("a file").len())
        .sum();
    assert!(
        bytes <= MAX_BYTES,
        "tests/fixtures holds {bytes} bytes, the limit is {MAX_BYTES}"
    );
}

#[test]
fn every_case_file_has_a_valid_header_and_all_its_cases() {
    let mut files = files_below(&common::fixtures_dir());
    files.retain(|path| path.extension().is_some_and(|ext| ext == "jsonl"));
    assert!(!files.is_empty(), "no case files");
    let faults: Vec<String> = files.iter().filter_map(|path| fault(path).err()).collect();
    assert!(faults.is_empty(), "{}", faults.join("\n"));
}

#[test]
fn a_broken_case_file_is_noticed() {
    let dir = std::env::temp_dir().join(format!("achilles-sfu-rules-{}", std::process::id()));
    let path = dir.join("rangemap/steady.jsonl");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let header = |cases: usize, seed: &str| {
        format!(
            r#"{{"format":1,"part":"rangemap","profile":"steady","livekit":"{LIVEKIT}","go":"1.26.9","oracle":"0a","seed":"{seed}","cases":{cases}}}"#
        )
    };
    let case = r#"{"id":"rangemap/steady/000000","init":{},"steps":[],"state":[],"final":{}}"#;
    let seed = "0000000000000001";
    let verdict = |text: String| {
        std::fs::write(&path, text).unwrap();
        fault(&path)
    };

    let good = verdict(format!("{}\n{case}\n", header(1, seed)));
    let wrong_count = verdict(format!("{}\n{case}\n", header(2, seed)));
    let wrong_seed = verdict(format!("{}\n{case}\n", header(1, "x")));
    let no_header = verdict(format!("{case}\n"));
    let empty = verdict(String::new());
    std::fs::remove_dir_all(&dir).unwrap();

    assert_eq!(good, Ok(()));
    assert!(wrong_count.unwrap_err().contains("\"cases\""));
    assert!(wrong_seed.unwrap_err().contains("\"seed\""));
    assert!(no_header.unwrap_err().contains("\"format\""));
    assert!(empty.unwrap_err().contains("no header"));
}

#[test]
fn a_float_has_the_text_go_writes() {
    let known = [
        (0.0, "0"),
        (-0.6, "-0.6"),
        (0.0001, "0.0001"),
        (0.00001, "1e-05"),
        (999_999.0, "999999"),
        (1_000_000.0, "1e+06"),
        (-1_234_567.5, "-1.2345675e+06"),
        (1e100, "1e+100"),
        (f64::NAN, "NaN"),
        (f64::INFINITY, "+Inf"),
        (f64::NEG_INFINITY, "-Inf"),
    ];
    for (value, text) in known {
        assert_eq!(common::go_float(value), text);
        let read = common::float(&text.into());
        assert!(read == value || (read.is_nan() && value.is_nan()), "{text}");
    }
    // and with the floats Go recorded
    let mut recorded = 0;
    for file in common::case_files("trenddetector") {
        for case in &file.cases {
            for step in common::steps(case) {
                if step.name == "kendalls_tau" {
                    let read = common::float(&step.outputs[0]);
                    assert_eq!(step.outputs[0], common::go_float(read).as_str());
                    recorded += 1;
                }
            }
        }
    }
    assert!(recorded > 0, "no recorded float");
}
