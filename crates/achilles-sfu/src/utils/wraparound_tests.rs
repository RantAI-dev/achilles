// Copyright 2023 LiveKit, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Rust port of pkg/utils/wraparound_test.go of github.com/livekit/mediatransportutil
// v0.0.0-20261116220501-6af81419a977, the version LiveKit v1.14.1 (8a74bad9) uses. Changed:
// translated to Rust; differences none.
#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::{Number, WrapAround, WrapAroundParams, WrapAroundUpdateResult};

#[track_caller]
fn assert_state<T: Number>(
    w: &WrapAround<T>,
    start: T,
    extended_start: u64,
    highest: T,
    extended_highest: u64,
) {
    assert_eq!(w.get_start(), start);
    assert_eq!(w.get_extended_start(), extended_start);
    assert_eq!(w.get_highest(), highest);
    assert_eq!(w.get_extended_highest(), extended_highest);
}

// wraparound_test.go:23-195, TestWrapAroundUint16
#[test]
fn wrap_around_uint16() {
    let mut w = WrapAround::<u16>::new(WrapAroundParams {
        is_restart_allowed: true,
    });

    // initialize
    let result = w.update(10);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: 9,
        extended_val: 10,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "initialize");
    assert_state(&w, 10, 10, 10, 10);

    // an older number without wrap around should reset start point
    let result = w.update(8);
    let expected = WrapAroundUpdateResult {
        is_restart: true,
        pre_extended_start: 10,
        pre_extended_highest: 10,
        extended_val: 8,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "reset start no wrap around");
    assert_state(&w, 8, 8, 10, 10);

    // an older number with wrap around should reset start point
    let result = w.update(u16::MAX - 5);
    let expected = WrapAroundUpdateResult {
        is_restart: true,
        pre_extended_start: (1 << 16) + 8,
        pre_extended_highest: (1 << 16) + 10,
        extended_val: (1 << 16) - 6,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "reset start wrap around");
    assert_state(&w, u16::MAX - 5, (1 << 16) - 6, 10, (1 << 16) + 10);

    // an older number with wrap around should reset start point again
    let result = w.update(u16::MAX - 11);
    let expected = WrapAroundUpdateResult {
        is_restart: true,
        pre_extended_start: (1 << 16) - 6,
        pre_extended_highest: (1 << 16) + 10,
        extended_val: (1 << 16) - 12,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "reset start again");
    assert_state(&w, u16::MAX - 11, (1 << 16) - 12, 10, (1 << 16) + 10);

    // out of order with highest, wrap back, but no restart
    let result = w.update(u16::MAX - 2);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 16) + 10,
        extended_val: (1 << 16) - 3,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "out of order - no restart");
    assert_state(&w, u16::MAX - 11, (1 << 16) - 12, 10, (1 << 16) + 10);

    // duplicate should return same as highest
    let result = w.update(10);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 16) + 10,
        extended_val: (1 << 16) + 10,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "duplicate");
    assert_state(&w, u16::MAX - 11, (1 << 16) - 12, 10, (1 << 16) + 10);

    // a significant jump in order should not reset start
    let result = w.update((1 << 15) - 10);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 16) + 10,
        extended_val: (1 << 16) + (1 << 15) - 10,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "big in-order jump");
    assert_state(
        &w,
        u16::MAX - 11,
        (1 << 16) - 12,
        (1 << 15) - 10,
        (1 << 16) + (1 << 15) - 10,
    );

    // now out-of-order should not reset start as half the range has been seen
    let result = w.update((1 << 15) - 11);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 16) + (1 << 15) - 10,
        extended_val: (1 << 16) + (1 << 15) - 11,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "out-of-order after half range");
    assert_state(
        &w,
        u16::MAX - 11,
        (1 << 16) - 12,
        (1 << 15) - 10,
        (1 << 16) + (1 << 15) - 10,
    );

    // wrap back out-of-order
    let result = w.update(u16::MAX);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 16) + (1 << 15) - 10,
        extended_val: (1 << 16) - 1,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "wrap back out-of-order after half range");
    assert_state(
        &w,
        u16::MAX - 11,
        (1 << 16) - 12,
        (1 << 15) - 10,
        (1 << 16) + (1 << 15) - 10,
    );

    // in-order, should update highest
    let result = w.update((1 << 15) + 3);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 16) + (1 << 15) - 10,
        extended_val: (1 << 16) + (1 << 15) + 3,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "in-order");
    assert_state(
        &w,
        u16::MAX - 11,
        (1 << 16) - 12,
        (1 << 15) + 3,
        (1 << 16) + (1 << 15) + 3,
    );
}

// wraparound_test.go:197-330, TestWrapAroundUint16NoRestart
#[test]
fn wrap_around_uint16_no_restart() {
    let mut w = WrapAround::<u16>::new(WrapAroundParams {
        is_restart_allowed: false,
    });

    // initialize
    let result = w.update(10);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: 9,
        extended_val: 10,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "initialize");
    assert_state(&w, 10, 10, 10, 10);

    // an older number without wrap around should not reset start point
    let result = w.update(8);
    let expected = WrapAroundUpdateResult {
        is_unhandled: true,
        pre_extended_highest: 10,
        extended_val: 8,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "no reset start no wrap around");
    assert_state(&w, 10, 10, 10, 10);

    // an older number with wrap around should not reset start point
    let result = w.update(u16::MAX - 5);
    let expected = WrapAroundUpdateResult {
        is_unhandled: true,
        pre_extended_highest: 10,
        extended_val: (1 << 16) - 6,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "no reset start wrap around");
    assert_state(&w, 10, 10, 10, 10);

    // yet another older number with wrap around should not reset start point
    let result = w.update(u16::MAX - 11);
    let expected = WrapAroundUpdateResult {
        is_unhandled: true,
        pre_extended_highest: 10,
        extended_val: (1 << 16) - 12,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "no reset start again");
    assert_state(&w, 10, 10, 10, 10);

    // duplicate should return same as highest
    let result = w.update(10);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: 10,
        extended_val: 10,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "duplicate");
    assert_state(&w, 10, 10, 10, 10);

    // a significant jump in order should move highest to that
    let result = w.update((1 << 15) - 10);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: 10,
        extended_val: (1 << 15) - 10,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "big in-order jump");
    assert_state(&w, 10, 10, (1 << 15) - 10, (1 << 15) - 10);

    // in-order, should update highest
    let result = w.update((1 << 15) + 13);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 15) - 10,
        extended_val: (1 << 15) + 13,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "in-order");
    assert_state(&w, 10, 10, (1 << 15) + 13, (1 << 15) + 13);

    // now out-of-order should not reset start as half the range has been seen
    let result = w.update((1 << 15) - 11);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 15) + 13,
        extended_val: (1 << 15) - 11,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "out-of-order after half range");
    assert_state(&w, 10, 10, (1 << 15) + 13, (1 << 15) + 13);
}

// wraparound_test.go:332-403, TestWrapAroundUint16RollbackRestartAndResetHighest
#[test]
fn wrap_around_uint16_rollback_restart_and_reset_highest() {
    let mut w = WrapAround::<u16>::new(WrapAroundParams {
        is_restart_allowed: true,
    });

    // initialize
    w.update(23);
    assert_state(&w, 23, 23, 23, 23);

    // an in-order update
    w.update(25);
    assert_state(&w, 23, 23, 25, 25);

    // force restart without wrap
    let res = w.update(12);
    let expected = WrapAroundUpdateResult {
        is_restart: true,
        pre_extended_start: 23,
        pre_extended_highest: 25,
        extended_val: 12,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(res, expected);
    assert_state(&w, 12, 12, 25, 25);

    // roll back restart
    w.rollback_restart(res.pre_extended_start);
    assert_state(&w, 23, 23, 25, 25);

    // force restart with wrap
    let res = w.update(65_533);
    let expected = WrapAroundUpdateResult {
        is_restart: true,
        pre_extended_start: (1 << 16) + 23,
        pre_extended_highest: (1 << 16) + 25,
        extended_val: 65_533,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(res, expected);
    assert_state(&w, 65_533, 65_533, 25, 65_536 + 25);

    // roll back restart
    w.rollback_restart(res.pre_extended_start);
    assert_state(&w, 23, 23, 25, 25);

    // reset highest
    w.reset_highest(0x1234);
    assert_state(&w, 23, 23, 0x1234, 0x1234);

    w.reset_highest(0x7f_1234);
    assert_state(&w, 23, 23, 0x1234, 0x7f_1234);
}

// wraparound_test.go:405-449, TestWrapAroundUint16WrapAroundRestartDuplicate
#[test]
fn wrap_around_uint16_wrap_around_restart_duplicate() {
    let mut w = WrapAround::<u16>::new(WrapAroundParams {
        is_restart_allowed: true,
    });

    // initialize
    w.update(65_534);
    assert_state(&w, 65_534, 65_534, 65_534, 65_534);

    // an in-order update with a roll over
    w.update(32);
    assert_state(&w, 65_534, 65_534, 32, 65_568);

    // duplicate of start, twice
    for _ in 0..2 {
        let expected = WrapAroundUpdateResult {
            pre_extended_highest: 65_568,
            extended_val: 65_534,
            ..WrapAroundUpdateResult::default()
        };
        assert_eq!(w.update(65_534), expected);
        assert_state(&w, 65_534, 65_534, 32, 65_568);
    }
}

// wraparound_test.go:451-535, TestWrapAroundUint16Rollover
#[test]
fn wrap_around_uint16_rollover() {
    let mut w = WrapAround::<u16>::new(WrapAroundParams {
        is_restart_allowed: false,
    });

    // initialize - should initialize irrespective of numCycles
    let result = w.rollover(10, 10);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: 9,
        extended_val: 10,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "initialize");
    assert_state(&w, 10, 10, 10, 10);

    // negative cycles - should just do an update
    let result = w.rollover(8, -1);
    let expected = WrapAroundUpdateResult {
        is_unhandled: true,
        pre_extended_highest: 10,
        extended_val: 8,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "zero");
    assert_state(&w, 10, 10, 10, 10);

    // one cycle
    let result = w.rollover(u16::MAX - 5, 1);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: 10,
        extended_val: (1 << 16) - 6 + (1 << 16),
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "one cycle");
    assert_state(&w, 10, 10, u16::MAX - 5, (1 << 16) - 6 + (1 << 16));

    // two cycles
    let result = w.rollover(u16::MAX - 6, 2);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 16) - 6 + (1 << 16),
        extended_val: (1 << 16) - 7 + 3 * (1 << 16),
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "two cycles");
    assert_state(&w, 10, 10, u16::MAX - 6, (1 << 16) - 7 + 3 * (1 << 16));
}

// wraparound_test.go:537-679, TestWrapAroundUint32
#[test]
fn wrap_around_uint32() {
    let mut w = WrapAround::<u32>::new(WrapAroundParams {
        is_restart_allowed: true,
    });

    // initialize
    let result = w.update(10);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: 9,
        extended_val: 10,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "initialize");
    assert_state(&w, 10, 10, 10, 10);

    // an older number without wrap around should reset start point
    let result = w.update(8);
    let expected = WrapAroundUpdateResult {
        is_restart: true,
        pre_extended_start: 10,
        pre_extended_highest: 10,
        extended_val: 8,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "reset start no wrap around");
    assert_state(&w, 8, 8, 10, 10);

    // an older number with wrap around should reset start point
    let result = w.update(u32::MAX - 5);
    let expected = WrapAroundUpdateResult {
        is_restart: true,
        pre_extended_start: (1 << 32) + 8,
        pre_extended_highest: (1 << 32) + 10,
        extended_val: (1 << 32) - 6,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "reset start wrap around");
    assert_state(&w, u32::MAX - 5, (1 << 32) - 6, 10, (1 << 32) + 10);

    // an older number with wrap around should reset start point again
    let result = w.update(u32::MAX - 11);
    let expected = WrapAroundUpdateResult {
        is_restart: true,
        pre_extended_start: (1 << 32) - 6,
        pre_extended_highest: (1 << 32) + 10,
        extended_val: (1 << 32) - 12,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "reset start again");
    assert_state(&w, u32::MAX - 11, (1 << 32) - 12, 10, (1 << 32) + 10);

    // duplicate should return same as highest
    let result = w.update(10);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 32) + 10,
        extended_val: (1 << 32) + 10,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "duplicate");
    assert_state(&w, u32::MAX - 11, (1 << 32) - 12, 10, (1 << 32) + 10);

    // a significant jump in order should not reset start
    let result = w.update(1 << 31);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 32) + 10,
        extended_val: (1 << 32) + (1 << 31),
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "big in-order jump");
    assert_state(
        &w,
        u32::MAX - 11,
        (1 << 32) - 12,
        1 << 31,
        (1 << 32) + (1 << 31),
    );

    // now out-of-order should not reset start as half the range has been seen
    let result = w.update((1 << 31) - 1);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 32) + (1 << 31),
        extended_val: (1 << 32) + (1 << 31) - 1,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "out-of-order after half range");
    assert_state(
        &w,
        u32::MAX - 11,
        (1 << 32) - 12,
        1 << 31,
        (1 << 32) + (1 << 31),
    );

    // in-order, should update highest
    let result = w.update((1 << 31) + 3);
    let expected = WrapAroundUpdateResult {
        pre_extended_highest: (1 << 32) + (1 << 31),
        extended_val: (1 << 32) + (1 << 31) + 3,
        ..WrapAroundUpdateResult::default()
    };
    assert_eq!(result, expected, "in-order");
    assert_state(
        &w,
        u32::MAX - 11,
        (1 << 32) - 12,
        (1 << 31) + 3,
        (1 << 32) + (1 << 31) + 3,
    );
}

#[test]
fn an_undone_update_leaves_the_highest_as_it_was() {
    // wraparound.go:137-143
    let mut w = WrapAround::<u16>::new(WrapAroundParams::default());
    w.update(65_535);
    let before = w.debug_state();
    let result = w.update(3);
    assert_eq!(result.extended_val, 65_539);
    w.undo_update(result);
    assert_eq!(w.debug_state(), before);

    // an older number moved nothing, so there is nothing to undo
    w.update(3);
    let after = w.debug_state();
    let late = w.update(65_535);
    w.undo_update(late);
    assert_eq!(w.debug_state(), after);
}

#[test]
fn a_known_order_takes_a_far_number_as_newer() {
    // wraparound.go:110-116
    let mut w = WrapAround::<u16>::new(WrapAroundParams::default());
    w.update(10);
    assert_eq!(w.update_with_order_known(5, true).extended_val, 65_541);

    let mut other = WrapAround::<u16>::new(WrapAroundParams::default());
    other.seed(&w);
    assert_eq!(other.debug_state(), w.debug_state());
}

#[test]
fn half_the_range_ahead_is_still_newer() {
    // wraparound.go:112, `gap > T(w.fullRange>>1)`
    let mut w = WrapAround::<u32>::new(WrapAroundParams::default());
    w.update(0);
    assert_eq!(w.update(1 << 31).extended_val, 1 << 31);
    let mut w = WrapAround::<u32>::new(WrapAroundParams::default());
    w.update(0);
    assert!(w.update((1 << 31) + 1).is_unhandled);
    // wraparound.go:99, the number before the first one is below zero
    let mut w = WrapAround::<u32>::new(WrapAroundParams::default());
    assert_eq!(w.update(0).pre_extended_highest, u64::MAX);
}
