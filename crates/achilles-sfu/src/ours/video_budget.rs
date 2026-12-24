//! Our code, not a port. LiveKit's allocator shares the whole estimate between the video tracks and
//! does not count sound at all (listed difference D-13).

/// What a REMB leaves for video, in bits per second: its bitrate less a constant reserve for every
/// subscribed sound track, never below 0. A negative reserve counts as 0. The engine calls it before
/// [`crate::streamallocator::StreamAllocator::on_remb`].
#[must_use]
pub fn video_budget(remb_bitrate: i64, sound_tracks: u32, reserve_per_sound_track: i64) -> i64 {
    remb_bitrate
        .saturating_sub(
            reserve_per_sound_track
                .max(0)
                .saturating_mul(i64::from(sound_tracks)),
        )
        .max(0)
}

#[cfg(test)]
mod tests {
    use super::video_budget;

    #[test]
    fn every_sound_track_takes_its_reserve() {
        assert_eq!(video_budget(1_000_000, 0, 40_000), 1_000_000);
        assert_eq!(video_budget(1_000_000, 1, 40_000), 960_000);
        assert_eq!(video_budget(1_000_000, 3, 40_000), 880_000);
        assert_eq!(video_budget(1_000_000, 3, -40_000), 1_000_000);
    }

    #[test]
    fn the_budget_is_never_below_zero() {
        assert_eq!(video_budget(80_000, 2, 40_000), 0);
        assert_eq!(video_budget(79_999, 2, 40_000), 0);
        assert_eq!(video_budget(0, 1, 40_000), 0);
        assert_eq!(video_budget(-1, 0, 40_000), 0);
    }

    #[test]
    fn large_values_stop_at_the_limits() {
        assert_eq!(video_budget(i64::MAX, 0, i64::MAX), i64::MAX);
        assert_eq!(video_budget(i64::MAX, 1, i64::MAX), 0);
        // a product that wrapped would be small or negative, and leave too much
        assert_eq!(video_budget(i64::MAX, u32::MAX, i64::MAX), 0);
        assert_eq!(video_budget(1_000_000, u32::MAX, 1 << 32), 0);
        assert_eq!(video_budget(i64::MIN, u32::MAX, i64::MAX), 0);
    }
}
