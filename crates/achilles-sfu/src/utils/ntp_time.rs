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

// Rust port of helpers.go:26-44 of github.com/livekit/mediatransportutil
// v0.0.0-20261116220501-6af81419a977, the version LiveKit v1.14.1 (8a74bad9) uses. Changed:
// translated to Rust; differences none. Left out: ToNtpTime and the round trip time.

//! The 64-bit NTP time of an RTCP sender report.

/// Seconds since 1900 in the upper half, the fraction of a second in the lower one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct NtpTime(pub u64);

impl NtpTime {
    // helpers.go:32-40
    /// Nanoseconds since 1900 as Go's `time.Duration`, which is negative from 2192 on.
    #[must_use]
    pub fn duration(self) -> i64 {
        let sec = (self.0 >> 32).wrapping_mul(1_000_000_000);
        let frac = (self.0 & 0xffff_ffff).wrapping_mul(1_000_000_000);
        let mut nsec = frac >> 32;
        // `uint32(frac) >= 0x80000000`
        if frac & 0xffff_ffff >= 0x8000_0000 {
            nsec = nsec.wrapping_add(1);
        }
        sec.wrapping_add(nsec).cast_signed()
    }

    // helpers.go:42-44, Time, and Go's time.Time.Sub on two of them
    /// `t.Time().Sub(other.Time())` in nanoseconds. Go adds each duration to the same epoch, and
    /// `Sub` stops at the limits of a `time.Duration`.
    #[must_use]
    pub fn since(self, other: Self) -> i64 {
        self.duration().saturating_sub(other.duration())
    }
}

#[cfg(test)]
mod tests {
    use super::NtpTime;

    #[test]
    fn a_fraction_is_rounded_to_the_nearest_nanosecond() {
        // helpers.go:32-40
        assert_eq!(NtpTime(0).duration(), 0);
        assert_eq!(NtpTime(1 << 32).duration(), 1_000_000_000);
        assert_eq!(NtpTime((1 << 32) | (1 << 31)).duration(), 1_500_000_000);
        // 1 / 2^32 s is 0.23 ns, 2 is 0.47, 3 is 0.70
        assert_eq!(NtpTime(1).duration(), 0);
        assert_eq!(NtpTime(2).duration(), 0);
        assert_eq!(NtpTime(3).duration(), 1);
        assert_eq!(NtpTime(0xffff_ffff).duration(), 1_000_000_000);
        // 1 / 1024 s is 976 562.5 ns, and a half goes up
        assert_eq!(NtpTime(0x40_0000).duration(), 976_563);
    }

    #[test]
    fn the_time_of_the_go_test_reads_back() {
        // helpers_test.go:22-48, time.Unix(1602391458, 1234)
        let ntp = NtpTime(16_369_753_560_730_047_668);
        assert_eq!(
            ntp.duration(),
            (1_602_391_458_i64 + 2_208_988_800) * 1_000_000_000 + 1234
        );
    }

    #[test]
    fn the_difference_has_a_sign_and_stops_at_the_limits() {
        let second = NtpTime(1 << 32);
        assert_eq!(second.since(NtpTime(0)), 1_000_000_000);
        assert_eq!(NtpTime(0).since(second), -1_000_000_000);
        // 2^32 - 1 s is 4_294_967_295e9, as an i64 still positive
        let last = NtpTime(0xffff_ffff << 32);
        assert_eq!(last.duration(), 4_294_967_295_000_000_000);
        assert_eq!(NtpTime(0).since(last), -4_294_967_295_000_000_000);
    }
}
