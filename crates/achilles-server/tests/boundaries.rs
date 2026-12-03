#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Crate boundaries every later wave builds on. Written before the build; do not edit to make it
//! pass. Change a rule only with the owner's approval, in its own pull request.

use std::path::Path;
use std::process::Command;

use serde_json::Value;

/// Direct dependencies a crate must never take.
const FORBIDDEN: &[(&str, &[&str])] = &[
    // Pure types: no runtime, no database, no web framework, no other Achilles crate.
    (
        "achilles-core",
        &[
            "tokio",
            "sqlx",
            "axum",
            "tower",
            "tower-http",
            "tracing-subscriber",
        ],
    ),
    // Storage does not know about HTTP.
    (
        "achilles-db",
        &["axum", "axum-core", "tower", "tower-http", "http"],
    ),
];

fn workspace_packages() -> Vec<Value> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_owned());
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../Cargo.toml");
    let output = Command::new(cargo)
        .args([
            "metadata",
            "--format-version",
            "1",
            "--no-deps",
            "--offline",
            "--manifest-path",
        ])
        .arg(manifest)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let metadata: Value = serde_json::from_slice(&output.stdout).unwrap();
    metadata["packages"].as_array().unwrap().clone()
}

fn dependency_names(package: &Value) -> Vec<String> {
    package["dependencies"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["name"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn the_three_foundation_crates_exist() {
    let names: Vec<String> = workspace_packages()
        .iter()
        .map(|p| p["name"].as_str().unwrap().to_owned())
        .collect();
    for name in ["achilles-core", "achilles-db", "achilles-server"] {
        assert!(
            names.iter().any(|n| n == name),
            "missing crate {name}: {names:?}"
        );
    }
}

#[test]
fn forbidden_dependencies_are_absent() {
    let packages = workspace_packages();
    for (crate_name, forbidden) in FORBIDDEN {
        let package = packages
            .iter()
            .find(|p| p["name"] == *crate_name)
            .unwrap_or_else(|| panic!("missing crate {crate_name}"));
        for dep in dependency_names(package) {
            assert!(
                !forbidden.contains(&dep.as_str()),
                "{crate_name} must not depend on {dep}"
            );
            if *crate_name == "achilles-core" {
                assert!(
                    !dep.starts_with("achilles-"),
                    "achilles-core must not depend on {dep}"
                );
            }
        }
    }
}

#[test]
fn core_takes_http_types_only_behind_its_axum_feature() {
    let packages = workspace_packages();
    let core = packages
        .iter()
        .find(|p| p["name"] == "achilles-core")
        .expect("achilles-core");
    for dep in core["dependencies"].as_array().unwrap() {
        if ["axum-core", "http"].contains(&dep["name"].as_str().unwrap()) {
            assert_eq!(
                dep["optional"], true,
                "{} must be optional in achilles-core",
                dep["name"]
            );
        }
    }
}

#[test]
fn nothing_depends_on_the_server() {
    for package in workspace_packages() {
        let deps = dependency_names(&package);
        assert!(
            !deps.iter().any(|d| d == "achilles-server"),
            "{} depends on achilles-server, the composition root",
            package["name"]
        );
    }
}
