//! Office import/export settings (`ACHILLES_OFFICE_MAX_CONCURRENT_JOBS`), part of
//! [`crate::config::Config`].

use crate::config::{ConfigError, parse_u64_range};

const VAR_MAX_CONCURRENT_JOBS: &str = "ACHILLES_OFFICE_MAX_CONCURRENT_JOBS";

/// The smallest accepted concurrency: zero jobs would refuse every import.
const MAX_CONCURRENT_JOBS_MIN: u64 = 1;
/// The largest accepted concurrency: parsing is CPU- and memory-heavy, so the cap is low.
const MAX_CONCURRENT_JOBS_MAX: u64 = 16;
/// Two jobs by default, sized for the 8 GB VM the server targets.
const DEFAULT_MAX_CONCURRENT_JOBS: u64 = 2;

/// Validated Office settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OfficeConfig {
    /// How many Office import/export jobs may parse at once.
    pub max_concurrent_jobs: usize,
}

/// Parses `ACHILLES_OFFICE_MAX_CONCURRENT_JOBS`.
pub fn parse(non_empty: &impl Fn(&str) -> Option<String>) -> Result<OfficeConfig, ConfigError> {
    let raw = match non_empty(VAR_MAX_CONCURRENT_JOBS) {
        Some(raw) => parse_u64_range(
            &raw,
            MAX_CONCURRENT_JOBS_MIN,
            MAX_CONCURRENT_JOBS_MAX,
            VAR_MAX_CONCURRENT_JOBS,
        )?,
        None => DEFAULT_MAX_CONCURRENT_JOBS,
    };
    let max_concurrent_jobs = usize::try_from(raw).map_err(|_| {
        ConfigError::new(
            VAR_MAX_CONCURRENT_JOBS,
            "must be an integer within the allowed range",
        )
    })?;
    Ok(OfficeConfig {
        max_concurrent_jobs,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn load(pairs: &[(&str, &str)]) -> Result<OfficeConfig, ConfigError> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        parse(&|key: &str| map.get(key).cloned().filter(|val| !val.is_empty()))
    }

    #[test]
    fn unset_and_empty_mean_two_jobs() {
        assert_eq!(load(&[]).unwrap().max_concurrent_jobs, 2);
        assert_eq!(
            load(&[(VAR_MAX_CONCURRENT_JOBS, "")])
                .unwrap()
                .max_concurrent_jobs,
            2
        );
    }

    #[test]
    fn both_bounds_are_accepted() {
        assert_eq!(
            load(&[(VAR_MAX_CONCURRENT_JOBS, "1")])
                .unwrap()
                .max_concurrent_jobs,
            1
        );
        assert_eq!(
            load(&[(VAR_MAX_CONCURRENT_JOBS, "16")])
                .unwrap()
                .max_concurrent_jobs,
            16
        );
    }

    #[test]
    fn zero_and_seventeen_are_refused() {
        for bad in ["0", "17"] {
            let err = load(&[(VAR_MAX_CONCURRENT_JOBS, bad)]).unwrap_err();
            assert_eq!(err.variable(), VAR_MAX_CONCURRENT_JOBS, "input: {bad}");
        }
    }

    #[test]
    fn a_non_number_is_refused_and_names_the_variable() {
        for bad in ["not-a-number", "-1", "2.5"] {
            let err = load(&[(VAR_MAX_CONCURRENT_JOBS, bad)]).unwrap_err();
            assert_eq!(err.variable(), VAR_MAX_CONCURRENT_JOBS, "input: {bad}");
            assert!(
                !err.to_string().contains(bad),
                "the value is echoed for {bad}"
            );
        }
    }
}
