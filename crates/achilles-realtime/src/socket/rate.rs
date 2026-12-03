//! Per-socket sliding-window inbound frame rate limiter (behaviour 20).

use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// Tracks inbound frame timestamps within a sliding `window`.
pub(crate) struct RateLimiter {
    window: Duration,
    max_frames: usize,
    timestamps: VecDeque<Instant>,
}

impl RateLimiter {
    pub(crate) fn new(window: Duration, max_frames: usize) -> Self {
        Self {
            window,
            max_frames,
            timestamps: VecDeque::with_capacity(max_frames.min(128)),
        }
    }

    /// Returns `true` and records `now` if the window still has capacity, or `false` if exceeded.
    pub(crate) fn check_and_record(&mut self, now: Instant) -> bool {
        if self.max_frames == 0 {
            return false;
        }
        while let Some(&oldest) = self.timestamps.front() {
            if now.saturating_duration_since(oldest) >= self.window {
                self.timestamps.pop_front();
            } else {
                break;
            }
        }
        if self.timestamps.len() >= self.max_frames {
            return false;
        }
        self.timestamps.push_back(now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sliding_window_allows_limit_and_expires_old_frames() {
        let start = Instant::now();
        let mut limiter = RateLimiter::new(Duration::from_secs(10), 4);
        assert!(limiter.check_and_record(start));
        assert!(limiter.check_and_record(start + Duration::from_secs(2)));
        assert!(limiter.check_and_record(start + Duration::from_secs(5)));
        assert!(limiter.check_and_record(start + Duration::from_secs(5)));
        assert!(!limiter.check_and_record(start + Duration::from_secs(9)));

        // At +10 s, only the frame at `start` expired, freeing one slot.
        assert!(limiter.check_and_record(start + Duration::from_secs(10)));
        assert!(!limiter.check_and_record(start + Duration::from_secs(10)));

        // At +12 s, the +2 s frame expires as well.
        assert!(limiter.check_and_record(start + Duration::from_secs(12)));
    }

    #[test]
    fn zero_limit_rejects_every_frame() {
        let mut limiter = RateLimiter::new(Duration::from_secs(10), 0);
        assert!(!limiter.check_and_record(Instant::now()));
    }
}
