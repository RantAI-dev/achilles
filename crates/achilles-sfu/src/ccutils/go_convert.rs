//! Conversions between numbers that Go and Rust do differently. Ours, not a port of a file.

/// Go's `int64(value)` on amd64, and `int(value)` there: cut towards zero, and the lowest `i64` for
/// not a number and for everything outside the range, where Rust's `as` gives 0 or the nearest limit.
pub(crate) fn go_int64(value: f64) -> i64 {
    // -2^63, exact as a float, as is its opposite
    const LOWEST: f64 = -9_223_372_036_854_775_808.0;
    if (LOWEST..-LOWEST).contains(&value) {
        #[expect(
            clippy::cast_possible_truncation,
            reason = "inside the range, so only the fraction is cut, as in Go"
        )]
        let whole = value as i64;
        whole
    } else {
        i64::MIN
    }
}

/// Go's `time.Duration.Seconds()` for a duration in nanoseconds: the whole seconds and the rest are
/// converted apart and then added, which can differ in the last bit from one division by 1e9.
pub(crate) fn duration_seconds(duration: i64) -> f64 {
    let sec = duration / 1_000_000_000;
    let nsec = duration % 1_000_000_000;
    sec as f64 + nsec as f64 / 1e9
}

#[cfg(test)]
mod tests {
    use super::{duration_seconds, go_int64};

    #[test]
    fn a_float_is_cut_towards_zero() {
        assert_eq!(go_int64(1.9), 1);
        assert_eq!(go_int64(-1.9), -1);
        assert_eq!(go_int64(-0.5), 0);
        assert_eq!(go_int64(0.0), 0);
    }

    #[test]
    fn what_does_not_fit_is_the_lowest_number() {
        for value in [
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            9_223_372_036_854_775_808.0,
            1e300,
            -9_223_372_036_854_777_856.0,
            -1e300,
        ] {
            assert_eq!(go_int64(value), i64::MIN, "{value}");
        }
    }

    #[test]
    fn the_last_floats_inside_the_range_are_exact() {
        // the largest float below 2^63 is 1024 less
        assert_eq!(
            go_int64(9_223_372_036_854_774_784.0),
            9_223_372_036_854_774_784
        );
        assert_eq!(go_int64(-9_223_372_036_854_775_808.0), i64::MIN);
    }

    #[test]
    fn seconds_have_a_sign_and_a_fraction() {
        assert_eq!(duration_seconds(0), 0.0);
        assert_eq!(duration_seconds(200_000_000), 0.2);
        assert_eq!(duration_seconds(-1_500_000_000), -1.5);
        assert_eq!(duration_seconds(1), 1e-9);
        assert_eq!(duration_seconds(i64::MIN), -9_223_372_036.854_776);
    }
}
