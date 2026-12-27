//! Every expected value is worked out by hand from `pkg/sfu/buffer/buffer_base.go:933-1020` and
//! `pkg/sfu/utils/rangemap.go` (LiveKit v1.14.1, `8a74bad9`).

#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::*;
use crate::utils::rangemap::RangeVal;

fn media(f: &mut PaddingFilter, sn: u64) -> Option<u64> {
    f.filter(sn, false, false, false)
}

fn padding(f: &mut PaddingFilter, sn: u64) -> Option<u64> {
    f.filter(sn, true, false, false)
}

fn late(f: &mut PaddingFilter, sn: u64) -> Option<u64> {
    f.filter(sn, false, true, false)
}

fn late_padding(f: &mut PaddingFilter, sn: u64) -> Option<u64> {
    f.filter(sn, true, true, false)
}

fn range(start: u64, end: u64, value: u64) -> RangeVal<u64> {
    RangeVal { start, end, value }
}

#[test]
fn the_example_of_the_go_comment() {
    // buffer_base.go:936-950
    let mut f = PaddingFilter::new();
    assert_eq!(media(&mut f, 40), Some(40));
    // 41 is missing
    assert_eq!(padding(&mut f, 42), None);
    assert_eq!(late(&mut f, 41), Some(41));
    assert_eq!(media(&mut f, 43), Some(42));
    assert_eq!(padding(&mut f, 44), None);
    // 43 again
    assert_eq!(f.filter(43, false, true, true), Some(42));
    assert_eq!(media(&mut f, 45), Some(43));
    // 44 again
    assert_eq!(f.filter(44, true, true, true), None);

    let state = f.debug_state();
    assert_eq!(state.counters, Counters::default());
    // The comment names [0, 42] and [43, 44]. The code keeps the excluded numbers out of both.
    assert_eq!(
        state.sn_range_map.ranges,
        [range(0, 41, 0), range(43, 43, 1), range(45, 0, 2)]
    );
}

#[test]
fn two_paddings_in_a_row_move_one_range() {
    let mut f = PaddingFilter::new();
    assert_eq!(media(&mut f, 100), Some(100));
    // 101 is missing
    assert_eq!(padding(&mut f, 102), None);
    assert_eq!(padding(&mut f, 103), None);
    assert_eq!(media(&mut f, 104), Some(102));
    assert_eq!(late(&mut f, 101), Some(101));
    assert_eq!(
        f.debug_state().sn_range_map.ranges,
        [range(0, 101, 0), range(104, 0, 2)]
    );
}

#[test]
fn late_padding_goes_on_and_excludes_nothing() {
    let mut f = PaddingFilter::new();
    assert_eq!(media(&mut f, 100), Some(100));
    assert_eq!(padding(&mut f, 101), None);
    // 102 and 103 are missing
    assert_eq!(media(&mut f, 104), Some(103));
    assert_eq!(late_padding(&mut f, 103), Some(102));
    assert_eq!(late_padding(&mut f, 102), Some(101));
    assert_eq!(media(&mut f, 105), Some(104));
    assert_eq!(
        f.debug_state().sn_range_map.ranges,
        [range(0, 100, 0), range(102, 0, 1)]
    );
}

#[test]
fn a_second_copy_of_dropped_padding_is_refused_without_being_known_as_one() {
    // buffer_base.go:970: its number is in an excluded range
    let mut f = PaddingFilter::new();
    assert_eq!(media(&mut f, 100), Some(100));
    assert_eq!(padding(&mut f, 101), None);
    assert_eq!(late_padding(&mut f, 101), None);
    assert_eq!(f.debug_state().counters.sn_adjustment, 1);
    assert_eq!(media(&mut f, 102), Some(101));
}

/// Media 100, 101 is missing, then `paddings` times a padding-only packet and a media packet.
fn with_history(paddings: u64) -> PaddingFilter {
    let mut f = PaddingFilter::new();
    assert_eq!(media(&mut f, 100), Some(100));
    for i in 0..paddings {
        assert_eq!(padding(&mut f, 102 + 2 * i), None);
        assert_eq!(media(&mut f, 103 + 2 * i), Some(102 + i));
    }
    f
}

#[test]
fn a_number_older_than_the_history_is_refused() {
    // rangemap.go keeps 100 closed ranges and the open one
    let mut f = with_history(100);
    assert_eq!(late(&mut f, 101), Some(101));
    assert_eq!(f.debug_state().counters, Counters::default());

    let mut f = with_history(101);
    assert_eq!(late(&mut f, 101), None);
    assert_eq!(late(&mut f, 103), Some(102));
    assert_eq!(
        f.debug_state().counters,
        Counters {
            exclude_range: 0,
            sn_adjustment: 1,
        }
    );
}

#[test]
fn padding_that_cannot_be_excluded_is_counted_and_dropped() {
    let mut f = PaddingFilter::new();
    assert_eq!(media(&mut f, 100), Some(100));
    assert_eq!(padding(&mut f, 105), None);
    // said to be in order though it is below 105: rangemap.go refuses the range
    assert_eq!(padding(&mut f, 103), None);
    assert_eq!(
        f.debug_state().counters,
        Counters {
            exclude_range: 1,
            sn_adjustment: 0,
        }
    );
    assert_eq!(media(&mut f, 106), Some(105));
}

#[test]
fn numbers_go_on_over_a_16_bit_wrap() {
    let mut f = PaddingFilter::new();
    assert_eq!(media(&mut f, 65_534), Some(65_534));
    assert_eq!(padding(&mut f, 65_535), None);
    assert_eq!(media(&mut f, 65_536), Some(65_535));
    assert_eq!(padding(&mut f, 65_537), None);
    assert_eq!(media(&mut f, 65_538), Some(65_536));
}

#[test]
fn numbers_at_the_limits_of_u64_wrap() {
    let max = u64::MAX;
    let mut f = PaddingFilter::new();
    assert_eq!(media(&mut f, max - 3), Some(max - 3));
    assert_eq!(padding(&mut f, max - 2), None);
    assert_eq!(media(&mut f, max - 1), Some(max - 2));
    assert_eq!(padding(&mut f, max), None);
    assert_eq!(media(&mut f, 0), Some(max - 1));
    assert_eq!(media(&mut f, 1), Some(max));
    assert_eq!(media(&mut f, 2), Some(0));
    // rangemap.go: the open range starts at 0 now, and a late number from before the wrap compares
    // as above its start, so it gets the newest offset
    assert_eq!(late(&mut f, max - 1), Some(max - 3));
    assert_eq!(f.debug_state().counters, Counters::default());
}
