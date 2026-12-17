#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, reason = "tests")]
//! Behaviour 1 of the W4-2c plan: `ACHILLES_WORKSPACE_ORG_QUOTA_BYTES` parses like the recording
//! quota. The test calls `workspace_config::parse` with the same environment filter `Config` uses
//! (an empty value is unset), so the bounds and the error naming are checked on the entry point the
//! boot config calls. Written by slice A's test author before the build; do not edit to make a test pass.

use std::collections::HashMap;

use achilles_core::workspace_config::{WorkspaceConfig, parse};

const VAR: &str = "ACHILLES_WORKSPACE_ORG_QUOTA_BYTES";
const DEFAULT_ORG_QUOTA_BYTES: u64 = 53_687_091_200;

/// Parses the given variables the way `Config::from_lookup` filters them: an empty value is unset.
fn load(pairs: &[(&str, &str)]) -> Result<WorkspaceConfig, achilles_core::config::ConfigError> {
    let map: HashMap<String, String> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    parse(&|key: &str| map.get(key).cloned().filter(|val| !val.is_empty()))
}

#[test]
fn unset_and_empty_mean_fifty_gibibytes() {
    assert_eq!(load(&[]).unwrap().org_quota_bytes, DEFAULT_ORG_QUOTA_BYTES);
    assert_eq!(
        load(&[(VAR, "")]).unwrap().org_quota_bytes,
        DEFAULT_ORG_QUOTA_BYTES
    );
}

#[test]
fn the_lower_bound_of_one_byte_is_accepted() {
    assert_eq!(load(&[(VAR, "1")]).unwrap().org_quota_bytes, 1);
}

#[test]
fn the_upper_bound_of_ten_tebibytes_is_accepted() {
    assert_eq!(
        load(&[(VAR, "10995116277760")]).unwrap().org_quota_bytes,
        10_995_116_277_760
    );
}

#[test]
fn zero_is_refused_and_the_error_names_the_variable() {
    let err = load(&[(VAR, "0")]).unwrap_err();
    assert_eq!(err.variable(), VAR);
}

#[test]
fn one_byte_over_the_upper_bound_is_refused_and_the_error_names_the_variable() {
    let err = load(&[(VAR, "10995116277761")]).unwrap_err();
    assert_eq!(err.variable(), VAR);
}

#[test]
fn a_non_number_is_refused_and_the_error_names_the_variable() {
    for bad in ["not-a-number", "-1", "10.5"] {
        let err = load(&[(VAR, bad)]).unwrap_err();
        assert_eq!(err.variable(), VAR, "input: {bad}");
        assert!(
            !err.to_string().contains(bad),
            "the value is echoed for {bad}"
        );
    }
}
