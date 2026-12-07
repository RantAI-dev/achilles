//! Validated IANA time zone names loaded from the committed server list.

use std::sync::LazyLock;

const TIME_ZONES_RAW: &str = include_str!("../data/time-zones.txt");

static TIME_ZONES: LazyLock<Vec<&'static str>> = LazyLock::new(|| TIME_ZONES_RAW.lines().collect());

/// Returns `true` when `tz` matches an exact, case-sensitive entry in `data/time-zones.txt`.
#[must_use]
pub fn is_valid(tz: &str) -> bool {
    TIME_ZONES.binary_search(&tz).is_ok()
}

/// Every allowlisted name, sorted, as in `data/time-zones.txt`.
#[must_use]
pub fn all() -> &'static [&'static str] {
    &TIME_ZONES
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_exact_iana_names_and_rejects_mismatches() {
        for valid in [
            "UTC",
            "Asia/Jakarta",
            "Asia/Singapore",
            "Asia/Kolkata",
            "Europe/London",
            "America/New_York",
        ] {
            assert!(is_valid(valid), "expected valid time zone: {valid}");
        }
        for invalid in [
            "",
            "asia/jakarta",
            "utc",
            "UTC ",
            " Asia/Jakarta",
            "Mars/Olympus",
            "WIB (GMT+7)",
            "GMT+7",
            "America/Coyhaique",
        ] {
            assert!(
                !is_valid(invalid),
                "expected invalid time zone: {invalid:?}"
            );
        }
    }
}
