//! Our code, not a port. It is written after `pkg/sfu/buffer/buffer_base.go:933-1020` of LiveKit
//! v1.14.1 (`8a74bad9`, Apache-2.0): what the receive buffer there does with a packet without a
//! payload before the forwarder sees the stream. A line in a comment below is of that file.
//!
//! One filter belongs to one incoming stream.

use crate::utils::rangemap::{RangeMap, RangeMapState};

// buffer_base.go:275
const RANGES: usize = 100;

/// One count per error Go logs in these lines.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counters {
    /// buffer_base.go:953, "could not exclude range"
    pub exclude_range: u64,
    /// buffer_base.go:973, "could not get sequence number adjustment"
    pub sn_adjustment: u64,
}

impl Counters {
    pub(super) fn plus(self, other: Self) -> Self {
        Self {
            exclude_range: self.exclude_range.saturating_add(other.exclude_range),
            sn_adjustment: self.sn_adjustment.saturating_add(other.sn_adjustment),
        }
    }
}

#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaddingFilterState {
    pub sn_range_map: RangeMapState<u64>,
    pub counters: Counters,
}

/// Takes the padding-only packets of one incoming stream out of its sequence numbers.
#[derive(Debug, Clone)]
pub struct PaddingFilter {
    sn_range_map: RangeMap<u64>,
    counters: Counters,
}

impl Default for PaddingFilter {
    fn default() -> Self {
        Self::new()
    }
}

impl PaddingFilter {
    #[must_use]
    pub fn new() -> Self {
        Self {
            sn_range_map: RangeMap::new(RANGES),
            counters: Counters::default(),
        }
    }

    /// One call per received packet, in arrival order. `None`: drop the packet. Otherwise the
    /// extended sequence number the packet has from here on.
    ///
    /// `is_out_of_order` is true for a number that is not above every number received before, so
    /// also for every second copy.
    #[must_use]
    pub fn filter(
        &mut self,
        ext_sequence_number: u64,
        payload_is_empty: bool,
        is_out_of_order: bool,
        is_duplicate: bool,
    ) -> Option<u64> {
        // buffer_base.go:933
        if payload_is_empty && (!is_out_of_order || is_duplicate) {
            // buffer_base.go:935 and 951-959: in order, so every later number moves down by one
            if !is_out_of_order
                && self
                    .sn_range_map
                    .exclude_range(ext_sequence_number, ext_sequence_number.wrapping_add(1))
                    .is_err()
            {
                count(&mut self.counters.exclude_range);
            }
            // buffer_base.go:961
            return None;
        }

        // buffer_base.go:970-985
        let Ok(adjustment) = self.sn_range_map.get_value(ext_sequence_number) else {
            count(&mut self.counters.sn_adjustment);
            return None;
        };
        // buffer_base.go:987
        Some(ext_sequence_number.wrapping_sub(adjustment))
    }

    #[must_use]
    pub fn counters(&self) -> Counters {
        self.counters
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> PaddingFilterState {
        PaddingFilterState {
            sn_range_map: self.sn_range_map.debug_state(),
            counters: self.counters,
        }
    }
}

fn count(counter: &mut u64) {
    *counter = counter.saturating_add(1);
}

#[cfg(test)]
#[path = "padding_filter_tests.rs"]
mod tests;
