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

// Rust port of pkg/utils/wraparound.go of github.com/livekit/mediatransportutil
// v0.0.0-20261116220501-6af81419a977, the version LiveKit v1.14.1 (8a74bad9) uses. Changed:
// translated to Rust; differences none. The extended number is always 64 bits wide.

//! Extends the 16-bit sequence numbers and the 32-bit timestamps of a received stream to 64 bits.

use std::fmt::Debug;

// wraparound.go:23-25, number
/// A number as it is on the wire, `u16` or `u32`.
pub trait Number: Copy + Debug + Ord + Into<u64> + sealed::Sealed {
    /// `1 << (unsafe.Sizeof(t) * 8)`
    const FULL_RANGE: u64;

    #[must_use]
    fn wrapping_sub(self, other: Self) -> Self;

    /// Go's conversion `T(value)`, the low bits.
    #[must_use]
    fn cut(value: u64) -> Self;
}

mod sealed {
    pub trait Sealed {}
    impl Sealed for u16 {}
    impl Sealed for u32 {}
}

impl Number for u16 {
    const FULL_RANGE: u64 = 1 << 16;

    fn wrapping_sub(self, other: Self) -> Self {
        self.wrapping_sub(other)
    }

    #[expect(clippy::cast_possible_truncation, reason = "Go cuts to uint16 here")]
    fn cut(value: u64) -> Self {
        value as Self
    }
}

impl Number for u32 {
    const FULL_RANGE: u64 = 1 << 32;

    fn wrapping_sub(self, other: Self) -> Self {
        self.wrapping_sub(other)
    }

    #[expect(clippy::cast_possible_truncation, reason = "Go cuts to uint32 here")]
    fn cut(value: u64) -> Self {
        value as Self
    }
}

// wraparound.go:31-33
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WrapAroundParams {
    pub is_restart_allowed: bool,
}

// wraparound.go:35-44
#[derive(Debug, Clone)]
pub struct WrapAround<T> {
    params: WrapAroundParams,

    initialized: bool,
    start: T,
    highest: T,
    cycles: u64,
    extended_highest: u64,
}

/// Every field of the Go struct.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WrapAroundDebugState {
    pub is_restart_allowed: bool,
    pub full_range: u64,
    pub initialized: bool,
    pub start: u64,
    pub highest: u64,
    pub cycles: u64,
    pub extended_highest: u64,
}

// wraparound.go:76-82
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WrapAroundUpdateResult {
    /// When set, the other fields are not valid.
    pub is_unhandled: bool,
    pub is_restart: bool,
    /// Valid only with `is_restart`.
    pub pre_extended_start: u64,
    pub pre_extended_highest: u64,
    pub extended_val: u64,
}

impl<T: Number> WrapAround<T> {
    // wraparound.go:46-52, NewWrapAround
    #[must_use]
    pub fn new(params: WrapAroundParams) -> Self {
        Self {
            params,
            initialized: false,
            start: T::cut(0),
            highest: T::cut(0),
            cycles: 0,
            extended_highest: 0,
        }
    }

    // wraparound.go:68-74
    pub fn seed(&mut self, from: &Self) {
        self.initialized = from.initialized;
        self.start = from.start;
        self.highest = from.highest;
        self.cycles = from.cycles;
        self.update_extended_highest();
    }

    // wraparound.go:97-131
    pub fn update_with_order_known(&mut self, val: T, order_known: bool) -> WrapAroundUpdateResult {
        if !self.initialized {
            self.start = val;
            self.highest = val;
            self.update_extended_highest();
            self.initialized = true;
            return WrapAroundUpdateResult {
                pre_extended_highest: val.into().wrapping_sub(1),
                extended_val: val.into(),
                ..WrapAroundUpdateResult::default()
            };
        }

        if !order_known {
            let gap = val.wrapping_sub(self.highest);
            if gap > half_range() {
                // out-of-order
                return self.maybe_adjust_start(val);
            }
        }

        // in-order
        let pre_extended_highest = self.extended_highest;

        if val < self.highest {
            self.cycles = self.cycles.wrapping_add(T::FULL_RANGE);
        }
        self.highest = val;

        self.update_extended_highest();
        WrapAroundUpdateResult {
            pre_extended_highest,
            extended_val: self.extended_highest,
            ..WrapAroundUpdateResult::default()
        }
    }

    // wraparound.go:133-135
    pub fn update(&mut self, val: T) -> WrapAroundUpdateResult {
        self.update_with_order_known(val, false)
    }

    // wraparound.go:137-143
    pub fn undo_update(&mut self, result: WrapAroundUpdateResult) {
        if !self.initialized
            || result.is_unhandled
            || result.pre_extended_highest >= result.extended_val
        {
            return;
        }

        self.reset_highest(result.pre_extended_highest);
    }

    // wraparound.go:145-158
    pub fn rollover(&mut self, val: T, num_cycles: i64) -> WrapAroundUpdateResult {
        if num_cycles < 0 || !self.initialized {
            return self.update(val);
        }

        let pre_extended_highest = self.extended_highest;

        self.cycles = self
            .cycles
            .wrapping_add(num_cycles.cast_unsigned().wrapping_mul(T::FULL_RANGE));
        self.highest = val;

        self.update_extended_highest();
        WrapAroundUpdateResult {
            pre_extended_highest,
            extended_val: self.extended_highest,
            ..WrapAroundUpdateResult::default()
        }
    }

    // wraparound.go:160-166
    pub fn rollback_restart(&mut self, ev: u64) {
        if is_wrap_back(self.start, T::cut(ev)) {
            self.cycles = self.cycles.wrapping_sub(T::FULL_RANGE);
            self.update_extended_highest();
        }
        self.start = T::cut(ev);
    }

    // wraparound.go:168-172
    pub fn reset_highest(&mut self, ev: u64) {
        self.highest = T::cut(ev);
        self.cycles = ev & !T::FULL_RANGE.wrapping_sub(1);
        self.update_extended_highest();
    }

    // wraparound.go:174-176
    #[must_use]
    pub fn get_start(&self) -> T {
        self.start
    }

    // wraparound.go:178-180
    #[must_use]
    pub fn get_extended_start(&self) -> u64 {
        self.start.into()
    }

    // wraparound.go:182-184
    #[must_use]
    pub fn get_highest(&self) -> T {
        self.highest
    }

    // wraparound.go:186-188
    #[must_use]
    pub fn get_extended_highest(&self) -> u64 {
        self.extended_highest
    }

    // wraparound.go:190-192
    fn update_extended_highest(&mut self) {
        self.extended_highest = get_extended(self.cycles, self.highest);
    }

    // wraparound.go:194-234
    fn maybe_adjust_start(&mut self, val: T) -> WrapAroundUpdateResult {
        // re-adjust start if necessary. The conditions are
        // 1. Not seen more than half the range yet
        // 1. wrap back compared to start and not completed a half cycle, sequences like (10, 65530) in uint16 space
        // 2. no wrap around, but out-of-order compared to start and not completed a half cycle , sequences like (10, 9), (65530, 65528) in uint16 space
        let mut result = WrapAroundUpdateResult::default();
        let mut cycles = self.cycles;
        let total_num = self
            .get_extended_highest()
            .wrapping_sub(self.get_extended_start())
            .wrapping_add(1);
        if total_num > T::FULL_RANGE >> 1 {
            if is_wrap_back(val, self.highest) {
                cycles = cycles.wrapping_sub(T::FULL_RANGE);
            }
            result.pre_extended_highest = self.extended_highest;
            result.extended_val = get_extended(cycles, val);
            return result;
        }

        if val.wrapping_sub(self.start) > half_range() {
            if self.params.is_restart_allowed {
                // out-of-order with existing start => a new start
                result.is_restart = true;
                result.pre_extended_start = if val > self.start {
                    T::FULL_RANGE.wrapping_add(self.start.into())
                } else {
                    self.start.into()
                };

                if is_wrap_back(val, self.highest) {
                    self.cycles = T::FULL_RANGE;
                    self.update_extended_highest();
                    cycles = 0;
                }
                self.start = val;
            } else {
                result.is_unhandled = true;
            }
        } else if is_wrap_back(val, self.highest) {
            cycles = cycles.wrapping_sub(T::FULL_RANGE);
        }
        result.pre_extended_highest = self.extended_highest;
        result.extended_val = get_extended(cycles, val);
        result
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> WrapAroundDebugState {
        WrapAroundDebugState {
            is_restart_allowed: self.params.is_restart_allowed,
            full_range: T::FULL_RANGE,
            initialized: self.initialized,
            start: self.start.into(),
            highest: self.highest.into(),
            cycles: self.cycles,
            extended_highest: self.extended_highest,
        }
    }
}

// `T(w.fullRange>>1)`
fn half_range<T: Number>() -> T {
    T::cut(T::FULL_RANGE >> 1)
}

// wraparound.go:236-238
fn is_wrap_back<T: Number>(earlier: T, later: T) -> bool {
    later.into() < T::FULL_RANGE >> 1 && earlier.into() >= T::FULL_RANGE >> 1
}

// wraparound.go:242-244
fn get_extended<T: Number>(cycles: u64, val: T) -> u64 {
    cycles.wrapping_add(val.into())
}

#[cfg(test)]
#[path = "wraparound_tests.rs"]
mod tests;
