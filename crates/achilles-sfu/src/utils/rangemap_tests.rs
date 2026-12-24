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
// Rust port of pkg/sfu/utils/rangemap_test.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences none.

#![allow(clippy::unwrap_used, reason = "tests")]

use super::{RangeMap, RangeMapError, RangeVal};

#[test]
fn test_range_map_uint32() {
    let mut r = RangeMap::<u32>::new(2);

    // getting value for any key should be 0 default
    assert_eq!(r.get_value(33333), Ok(0));

    assert_eq!(
        r.ranges,
        [RangeVal {
            start: 0,
            end: 0,
            value: 0
        },]
    );

    // add an exclusion, should create a new range
    r.exclude_range(10, 11).unwrap();

    assert_eq!(
        r.ranges,
        [
            RangeVal {
                start: 0,
                end: 9,
                value: 0
            },
            RangeVal {
                start: 11,
                end: 0,
                value: 1
            },
        ]
    );

    // getting value in old range should return 0
    assert_eq!(r.get_value(6), Ok(0));

    // newer should return 1
    assert_eq!(r.get_value(11), Ok(1));

    // excluded range should return error
    assert_eq!(r.get_value(10), Err(RangeMapError::KeyExcluded));

    // out-of-order exclusion should return error
    assert_eq!(r.exclude_range(9, 10), Err(RangeMapError::ReversedOrder));

    // flipped exclusion should return error
    assert_eq!(r.exclude_range(12, 11), Err(RangeMapError::ReversedOrder));
    assert_eq!(r.exclude_range(11, 11), Err(RangeMapError::ReversedOrder));

    // add adjacent exclusion range of length = 1
    r.exclude_range(11, 12).unwrap();

    assert_eq!(
        r.ranges,
        [
            RangeVal {
                start: 0,
                end: 9,
                value: 0
            },
            RangeVal {
                start: 12,
                end: 0,
                value: 2
            },
        ]
    );

    // excluded range should return error, now is excluded because exclusion range could be extended
    assert_eq!(r.get_value(11), Err(RangeMapError::KeyExcluded));

    // getting value in old range should return 0
    assert!(r.get_value(6).is_ok());

    // newer should return 2
    assert_eq!(r.get_value(12), Ok(2));

    // add adjacent exclusion range of length = 10
    r.exclude_range(12, 22).unwrap();

    assert_eq!(
        r.ranges,
        [
            RangeVal {
                start: 0,
                end: 9,
                value: 0
            },
            RangeVal {
                start: 22,
                end: 0,
                value: 12
            },
        ]
    );

    // excluded range should return error, now is excluded because exclusion range could be extended
    assert_eq!(r.get_value(15), Err(RangeMapError::KeyExcluded));

    // newer should return 12
    assert_eq!(r.get_value(25), Ok(12));

    // add a disjoint exclusion of length = 4
    r.exclude_range(26, 30).unwrap();

    assert_eq!(
        r.ranges,
        [
            RangeVal {
                start: 0,
                end: 9,
                value: 0
            },
            RangeVal {
                start: 22,
                end: 25,
                value: 12
            },
            RangeVal {
                start: 30,
                end: 0,
                value: 16
            },
        ]
    );

    // get a value from newly closed range [22, 25]
    assert_eq!(r.get_value(23), Ok(12));

    // add a disjoint exclusion of length = 1
    r.exclude_range(50, 51).unwrap();

    // previously first range would have been pruned due to size limitations
    assert_eq!(
        r.ranges,
        [
            RangeVal {
                start: 22,
                end: 25,
                value: 12
            },
            RangeVal {
                start: 30,
                end: 49,
                value: 16
            },
            RangeVal {
                start: 51,
                end: 0,
                value: 17
            },
        ]
    );

    // excluded range should return error
    assert_eq!(r.get_value(50), Err(RangeMapError::KeyExcluded));
    assert_eq!(r.get_value(28), Err(RangeMapError::KeyExcluded));
    assert_eq!(r.get_value(17), Err(RangeMapError::KeyTooOld));

    // previously valid, but aged out key should return error
    assert_eq!(r.get_value(5), Err(RangeMapError::KeyTooOld));

    // valid range access should return values
    assert_eq!(r.get_value(24), Ok(12));

    assert_eq!(r.get_value(34), Ok(16));

    assert_eq!(r.get_value(49), Ok(16));

    assert_eq!(r.get_value(55555555), Ok(17));

    // reset
    r.clear_and_reset_value(24, 23);
    assert_eq!(
        r.ranges,
        [RangeVal {
            start: 24,
            end: 0,
            value: 23
        },]
    );

    assert_eq!(r.get_value(55555555), Ok(23));

    // decrement value and ensure that any key after start in ClearAndResetValue above returns that value
    // (as given end is higher than open range start, open range should be closed and a new range added)
    r.dec_value(34, 12);

    assert_eq!(
        r.ranges,
        [
            RangeVal {
                start: 24,
                end: 34,
                value: 23
            },
            RangeVal {
                start: 35,
                end: 0,
                value: 11
            },
        ]
    );

    assert_eq!(r.get_value(55555555), Ok(11));

    // add an exclusion and then decrement value
    r.exclude_range(40, 45).unwrap();

    assert_eq!(
        r.ranges,
        [
            RangeVal {
                start: 24,
                end: 34,
                value: 23
            },
            RangeVal {
                start: 35,
                end: 39,
                value: 11
            },
            RangeVal {
                start: 45,
                end: 0,
                value: 16
            },
        ]
    );

    // before first range access
    assert_eq!(r.get_value(5), Err(RangeMapError::KeyTooOld));

    // first range access
    assert_eq!(r.get_value(25), Ok(23));

    // second range access
    assert_eq!(r.get_value(35), Ok(11));

    // open range access
    assert_eq!(r.get_value(55555555), Ok(16));

    r.dec_value(66, 6);

    assert_eq!(
        r.ranges,
        [
            RangeVal {
                start: 35,
                end: 39,
                value: 11
            },
            RangeVal {
                start: 45,
                end: 66,
                value: 16
            },
            RangeVal {
                start: 67,
                end: 0,
                value: 10
            },
        ]
    );

    // aged out range access
    assert_eq!(r.get_value(25), Err(RangeMapError::KeyTooOld));

    // access closed range before decrementing value
    assert_eq!(r.get_value(66), Ok(16));

    // open range access
    assert_eq!(r.get_value(67), Ok(10));

    // decrement with old end and check that open range gets decremented
    r.dec_value(66, 6);

    assert_eq!(
        r.ranges,
        [
            RangeVal {
                start: 35,
                end: 39,
                value: 11
            },
            RangeVal {
                start: 45,
                end: 66,
                value: 16
            },
            RangeVal {
                start: 67,
                end: 0,
                value: 4
            },
        ]
    );

    // open range access should get decremented value
    assert_eq!(r.get_value(67), Ok(4));
}

// The two below are ours, for branches the Go test does not reach.

#[test]
fn a_size_of_zero_keeps_one_closed_range() {
    // rangemap.go:72
    let mut r = RangeMap::<u32>::new(0);
    r.exclude_range(10, 11).unwrap();
    r.exclude_range(20, 21).unwrap();
    assert_eq!(
        r.ranges,
        [
            RangeVal {
                start: 11,
                end: 19,
                value: 1
            },
            RangeVal {
                start: 21,
                end: 0,
                value: 2
            },
        ]
    );
}

#[test]
fn a_gap_of_half_the_numbers_leaves_a_key_in_no_range() {
    const HALF: u32 = 1 << 31;
    let mut r = RangeMap::<u32>::new(2);
    // rangemap.go:126, a gap of half the numbers is still in order, one more is not
    assert_eq!(
        r.exclude_range(10, 11 + HALF),
        Err(RangeMapError::ReversedOrder)
    );
    r.exclude_range(10, 10 + HALF).unwrap();
    // rangemap.go:180-193: half the numbers past the closed range is neither excluded nor found
    assert_eq!(r.get_value(8 + HALF), Err(RangeMapError::KeyExcluded));
    assert_eq!(r.get_value(9 + HALF), Err(RangeMapError::KeyNotFound));
}
