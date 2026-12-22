#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, reason = "tests")]
//! `ACHILLES_OFFICE_MAX_CONCURRENT_JOBS` parses like the other numeric settings: the test calls
//! `office_config::parse` with the same environment filter `Config` uses (an empty value is
//! unset), so the bounds, the default, and the error naming are checked on the entry point the
//! boot config calls.

use std::collections::HashMap;

use achilles_core::office_config::{OfficeConfig, parse};

const VAR: &str = "ACHILLES_OFFICE_MAX_CONCURRENT_JOBS";

/// Parses the given variables the way `Config::from_lookup` filters them: an empty value is unset.
fn load(pairs: &[(&str, &str)]) -> Result<OfficeConfig, achilles_core::config::ConfigError> {
    let map: HashMap<String, String> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    parse(&|key: &str| map.get(key).cloned().filter(|val| !val.is_empty()))
}

#[test]
fn unset_and_empty_mean_two_jobs() {
    assert_eq!(load(&[]).unwrap().max_concurrent_jobs, 2);
    assert_eq!(load(&[(VAR, "")]).unwrap().max_concurrent_jobs, 2);
}

#[test]
fn the_lower_bound_of_one_job_is_accepted() {
    assert_eq!(load(&[(VAR, "1")]).unwrap().max_concurrent_jobs, 1);
}

#[test]
fn the_upper_bound_of_sixteen_jobs_is_accepted() {
    assert_eq!(load(&[(VAR, "16")]).unwrap().max_concurrent_jobs, 16);
}

#[test]
fn zero_is_refused_and_the_error_names_the_variable() {
    let err = load(&[(VAR, "0")]).unwrap_err();
    assert_eq!(err.variable(), VAR);
}

#[test]
fn one_over_the_upper_bound_is_refused_and_the_error_names_the_variable() {
    let err = load(&[(VAR, "17")]).unwrap_err();
    assert_eq!(err.variable(), VAR);
}

#[test]
fn a_non_number_is_refused_and_the_error_names_the_variable() {
    for bad in ["not-a-number", "-1", "2.5"] {
        let err = load(&[(VAR, bad)]).unwrap_err();
        assert_eq!(err.variable(), VAR, "input: {bad}");
        assert!(
            !err.to_string().contains(bad),
            "the value is echoed for {bad}"
        );
    }
}
