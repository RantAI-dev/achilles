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
// Rust port of pkg/sfu/utils/rangemap.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust;
// differences: one type parameter is both key and value.

//! A table of values per range of extended numbers. The RTP munger keeps in it how far behind the
//! incoming sequence number the outgoing one is, for every stretch between two dropped packets.
//!
//! Go has one type parameter for the keys and one for the values. Here one parameter is both,
//! `u32` or `u64`: the munger uses `u64` for both and the Go tests `u32` for both.

use std::collections::VecDeque;
use std::fmt;

// rangemap.go:26-28
const MIN_RANGES: usize = 1;

// rangemap.go:30-35
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RangeMapError {
    /// `end <= start`
    ReversedOrder,
    /// `key not found`
    KeyNotFound,
    /// `key too old`
    KeyTooOld,
    /// `key excluded`
    KeyExcluded,
}

impl fmt::Display for RangeMapError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::ReversedOrder => "end <= start",
            Self::KeyNotFound => "key not found",
            Self::KeyTooOld => "key too old",
            Self::KeyExcluded => "key excluded",
        })
    }
}

impl std::error::Error for RangeMapError {}

mod sealed {
    pub trait Sealed {}
    impl Sealed for u32 {}
    impl Sealed for u64 {}
}

// rangemap.go:37-43
/// The unsigned types a key or a value can be, with the operations Go wraps.
pub trait RangeNum: sealed::Sealed + Copy + Ord + Default + fmt::Debug {
    /// `1 << (bits - 1)`: a difference below it means "ahead of".
    const HALF_RANGE: Self;
    const ONE: Self;
    #[must_use]
    fn wrapping_add(self, other: Self) -> Self;
    #[must_use]
    fn wrapping_sub(self, other: Self) -> Self;
}

macro_rules! range_num {
    ($t:ty) => {
        impl RangeNum for $t {
            const HALF_RANGE: Self = 1 << (<$t>::BITS - 1);
            const ONE: Self = 1;
            fn wrapping_add(self, other: Self) -> Self {
                <$t>::wrapping_add(self, other)
            }
            fn wrapping_sub(self, other: Self) -> Self {
                <$t>::wrapping_sub(self, other)
            }
        }
    };
}

range_num!(u32);
range_num!(u64);

// rangemap.go:47-51
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RangeVal<T> {
    pub start: T,
    /// Zero while the range is open, which only the last one is.
    pub end: T,
    pub value: T,
}

/// Every field of the Go struct, for the parity cases.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RangeMapState<T> {
    pub half_range: T,
    pub size: usize,
    pub ranges: Vec<RangeVal<T>>,
}

// rangemap.go:62-67
#[derive(Debug, Clone)]
pub struct RangeMap<T> {
    half_range: T,

    size: usize,
    // Never empty: the last one is the open range.
    ranges: VecDeque<RangeVal<T>>,
}

impl<T: RangeNum> RangeMap<T> {
    // rangemap.go:69-77
    #[must_use]
    pub fn new(size: usize) -> Self {
        let mut r = Self {
            half_range: T::HALF_RANGE,
            size: size.max(MIN_RANGES),
            ranges: VecDeque::new(),
        };
        r.init_ranges(T::default(), T::default());
        r
    }

    // rangemap.go:91-93
    pub fn clear_and_reset_value(&mut self, start: T, val: T) {
        self.init_ranges(start, val);
    }

    // rangemap.go:95-113
    pub fn dec_value(&mut self, end: T, dec: T) {
        let Some(lr) = self.ranges.back_mut() else {
            return;
        };
        if lr.start > end {
            // modify existing value if end is in open range
            lr.value = lr.value.wrapping_sub(dec);
            return;
        }

        // close open range
        lr.end = end;

        // start a new open one with decremented value
        let value = lr.value.wrapping_sub(dec);
        self.ranges.push_back(RangeVal {
            start: end.wrapping_add(T::ONE),
            end: T::default(),
            value,
        });
        self.prune();
    }

    // rangemap.go:115-123
    fn init_ranges(&mut self, start: T, val: T) {
        self.ranges.clear();
        self.ranges.push_back(RangeVal {
            start,
            end: T::default(),
            value: val,
        });
    }

    // rangemap.go:125-157
    pub fn exclude_range(
        &mut self,
        start_inclusive: T,
        end_exclusive: T,
    ) -> Result<(), RangeMapError> {
        if end_exclusive == start_inclusive
            || end_exclusive.wrapping_sub(start_inclusive) > self.half_range
        {
            return Err(RangeMapError::ReversedOrder);
        }

        let Some(lr) = self.ranges.back_mut() else {
            return Ok(());
        };
        if lr.start > start_inclusive {
            // start of open range is after start of exclusion range, cannot close the open range
            return Err(RangeMapError::ReversedOrder);
        }

        let new_value = lr
            .value
            .wrapping_add(end_exclusive.wrapping_sub(start_inclusive));

        // if start of exclusion range matches start of open range, move the open range
        if lr.start == start_inclusive {
            lr.start = end_exclusive;
            lr.value = new_value;
            return Ok(());
        }

        // close previous range
        lr.end = start_inclusive.wrapping_sub(T::ONE);

        // start new open one after given exclusion range
        self.ranges.push_back(RangeVal {
            start: end_exclusive,
            end: T::default(),
            value: new_value,
        });

        self.prune();
        Ok(())
    }

    // rangemap.go:159-194
    pub fn get_value(&self, key: T) -> Result<T, RangeMapError> {
        if let (Some(first), Some(last)) = (self.ranges.front(), self.ranges.back()) {
            if key >= last.start {
                // in the open range
                return Ok(last.value);
            }

            if key < first.start {
                // too old
                return Err(RangeMapError::KeyTooOld);
            }
        }

        // Newest first. `rv_prev` is the range before `rv`, and the open range was checked above.
        let older = self.ranges.iter().rev().skip(1).map(Some).chain([None]);
        for (idx, (rv, rv_prev)) in self.ranges.iter().rev().zip(older).enumerate() {
            if idx != 0
                && key.wrapping_sub(rv.start) < self.half_range
                && rv.end.wrapping_sub(key) < self.half_range
            {
                return Ok(rv.value);
            }

            if let Some(rv_prev) = rv_prev {
                let before_diff = key.wrapping_sub(rv_prev.end);
                let after_diff = rv.start.wrapping_sub(key);
                if before_diff > T::default()
                    && before_diff < self.half_range
                    && after_diff > T::default()
                    && after_diff < self.half_range
                {
                    // in excluded range
                    return Err(RangeMapError::KeyExcluded);
                }
            }
        }

        Err(RangeMapError::KeyNotFound)
    }

    // rangemap.go:196-200
    fn prune(&mut self) {
        // +1 to accommodate the open range
        let excess = self
            .ranges
            .len()
            .saturating_sub(self.size.saturating_add(1));
        self.ranges.drain(..excess);
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> RangeMapState<T> {
        RangeMapState {
            half_range: self.half_range,
            size: self.size,
            ranges: self.ranges.iter().copied().collect(),
        }
    }
}

#[cfg(test)]
#[path = "rangemap_tests.rs"]
mod tests;
