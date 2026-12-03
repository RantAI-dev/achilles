#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W1-0c: `achilles-server openapi` prints the OpenAPI document, and the
//! committed `apps/web/src/api/openapi.json` matches it. Written before the build; do not edit to
//! make them pass.

use std::process::{Command, Output};

use serde_json::Value;

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");
const COMMITTED: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../apps/web/src/api/openapi.json"
);

fn run(args: &[&str]) -> Output {
    // No DATABASE_URL: exporting the document must not need configuration.
    Command::new(BIN).env_clear().args(args).output().unwrap()
}

fn exported() -> (String, Value) {
    let out = run(&["openapi"]);
    assert_eq!(
        out.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let text = String::from_utf8(out.stdout).unwrap();
    let doc: Value = serde_json::from_str(&text).unwrap();
    (text, doc)
}

#[test]
fn openapi_prints_a_document_without_configuration() {
    let (text, doc) = exported();
    assert!(text.ends_with('\n'), "output ends with a newline");
    assert!(doc["openapi"].as_str().unwrap().starts_with("3."));
}

#[test]
fn documents_health_and_ready() {
    let (_, doc) = exported();
    let paths = &doc["paths"];
    assert!(paths["/health"]["get"]["responses"]["200"].is_object());
    assert!(paths["/ready"]["get"]["responses"]["200"].is_object());
    assert!(paths["/ready"]["get"]["responses"]["503"].is_object());
}

#[test]
fn documents_the_error_envelope() {
    let (_, doc) = exported();
    let schemas = &doc["components"]["schemas"];
    for name in ["ErrorEnvelope", "ErrorBody", "FieldError"] {
        assert!(schemas[name].is_object(), "schema {name} is missing");
    }
    let required: Vec<&str> = schemas["ErrorBody"]["required"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    for field in ["code", "message", "requestId"] {
        assert!(required.contains(&field), "ErrorBody.{field} is required");
    }
    // The server omits `errors` unless there are field errors.
    assert!(
        !required.contains(&"errors"),
        "ErrorBody.errors is optional"
    );
    assert!(
        schemas["ErrorEnvelope"]["required"]
            .as_array()
            .unwrap()
            .contains(&Value::from("error"))
    );
}

#[test]
fn committed_openapi_json_is_current() {
    let (text, _) = exported();
    let committed = std::fs::read_to_string(COMMITTED).unwrap_or_default();
    assert!(
        committed == text,
        "apps/web/src/api/openapi.json is out of date. Run scripts/gen-api.sh and commit the result."
    );
}

#[test]
fn extra_or_unknown_arguments_exit_2() {
    for args in [&["openapi", "extra"][..], &["bogus"][..]] {
        let out = run(args);
        assert_eq!(out.status.code(), Some(2), "args {args:?}");
        assert!(
            out.stdout.is_empty(),
            "args {args:?} print nothing to stdout"
        );
        assert!(
            !out.stderr.is_empty(),
            "args {args:?} print usage to stderr"
        );
    }
}
