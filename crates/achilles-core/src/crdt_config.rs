//! Document socket settings (`ACHILLES_CRDT_MAX_FRAME_BYTES`), part of [`crate::config::Config`].

use crate::config::{ConfigError, parse_u64_range};

const VAR_MAX_FRAME_BYTES: &str = "ACHILLES_CRDT_MAX_FRAME_BYTES";

/// The smallest accepted frame cap: a cap below this cannot carry a useful document update.
const MAX_FRAME_BYTES_MIN: u64 = 65_536;
/// The largest accepted frame cap.
const MAX_FRAME_BYTES_MAX: u64 = 16_777_216;
const DEFAULT_MAX_FRAME_BYTES: u64 = 1_048_576;

/// Validated document socket settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CrdtSettings {
    /// The largest binary frame of a document socket, in bytes.
    pub max_frame_bytes: usize,
}

/// Parses `ACHILLES_CRDT_MAX_FRAME_BYTES`.
pub fn parse(non_empty: &impl Fn(&str) -> Option<String>) -> Result<CrdtSettings, ConfigError> {
    let raw = match non_empty(VAR_MAX_FRAME_BYTES) {
        Some(raw) => parse_u64_range(
            &raw,
            MAX_FRAME_BYTES_MIN,
            MAX_FRAME_BYTES_MAX,
            VAR_MAX_FRAME_BYTES,
        )?,
        None => DEFAULT_MAX_FRAME_BYTES,
    };
    let max_frame_bytes = usize::try_from(raw).map_err(|_| {
        ConfigError::new(
            VAR_MAX_FRAME_BYTES,
            "must be an integer within the allowed range",
        )
    })?;
    Ok(CrdtSettings { max_frame_bytes })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn load(pairs: &[(&str, &str)]) -> Result<CrdtSettings, ConfigError> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        parse(&|key: &str| map.get(key).cloned().filter(|val| !val.is_empty()))
    }

    #[test]
    fn unset_and_empty_mean_one_mebibyte() {
        assert_eq!(load(&[]).unwrap().max_frame_bytes, 1_048_576);
        assert_eq!(
            load(&[(VAR_MAX_FRAME_BYTES, "")]).unwrap().max_frame_bytes,
            1_048_576
        );
    }

    #[test]
    fn both_bounds_are_accepted() {
        assert_eq!(
            load(&[(VAR_MAX_FRAME_BYTES, "65536")])
                .unwrap()
                .max_frame_bytes,
            65_536
        );
        assert_eq!(
            load(&[(VAR_MAX_FRAME_BYTES, "16777216")])
                .unwrap()
                .max_frame_bytes,
            16_777_216
        );
    }

    #[test]
    fn one_below_and_one_above_the_bounds_are_refused() {
        for bad in ["65535", "16777217"] {
            let err = load(&[(VAR_MAX_FRAME_BYTES, bad)]).unwrap_err();
            assert_eq!(err.variable(), VAR_MAX_FRAME_BYTES, "input: {bad}");
        }
    }

    #[test]
    fn a_non_number_is_refused_and_names_the_variable() {
        for bad in ["not-a-number", "-1", "10.5"] {
            let err = load(&[(VAR_MAX_FRAME_BYTES, bad)]).unwrap_err();
            assert_eq!(err.variable(), VAR_MAX_FRAME_BYTES, "input: {bad}");
            assert!(
                !err.to_string().contains(bad),
                "the value is echoed for {bad}"
            );
        }
    }
}
