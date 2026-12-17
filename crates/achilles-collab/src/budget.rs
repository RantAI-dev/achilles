//! The frame and byte budgets of one socket (W4-3 PR B, plan item 10): token buckets that refill
//! at a rate up to a burst. Time is the runtime's clock, so the paused test clock drives them.

use tokio::time::Instant;

/// Nanoseconds per token. Refills are kept in these units so a slow rate loses no fraction.
const NANO: u128 = 1_000_000_000;

/// A token bucket: `rate` units a second, holding at most `burst`. It starts full.
#[derive(Debug, Clone)]
pub(crate) struct Bucket {
    rate: u64,
    burst: u64,
    /// Tokens times [`NANO`].
    nano_tokens: u128,
    last: Instant,
}

impl Bucket {
    pub(crate) fn new(rate: u64, burst: u64, now: Instant) -> Self {
        Self {
            rate,
            burst,
            nano_tokens: u128::from(burst) * NANO,
            last: now,
        }
    }

    /// Takes `cost` units if the bucket holds them. A refused take takes nothing.
    pub(crate) fn take(&mut self, cost: u64, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.last).as_nanos();
        self.last = now;
        let cap = u128::from(self.burst) * NANO;
        self.nano_tokens = (self.nano_tokens + elapsed * u128::from(self.rate)).min(cap);
        let need = u128::from(cost) * NANO;
        if need > self.nano_tokens {
            return false;
        }
        self.nano_tokens -= need;
        true
    }
}

/// The budgets of one socket: frames, and bytes. A frame is admitted only when both hold it.
#[derive(Debug, Clone)]
pub(crate) struct SocketBudget {
    frames: Bucket,
    bytes: Bucket,
}

impl SocketBudget {
    pub(crate) fn new(
        frame_rate: u32,
        frame_burst: u32,
        byte_rate: u64,
        byte_burst: u64,
        now: Instant,
    ) -> Self {
        Self {
            frames: Bucket::new(u64::from(frame_rate), u64::from(frame_burst), now),
            bytes: Bucket::new(byte_rate, byte_burst, now),
        }
    }

    /// Admits one frame of `len` bytes. `false` means the socket is over budget and closes.
    pub(crate) fn admit(&mut self, len: usize, now: Instant) -> bool {
        let frame_ok = self.frames.take(1, now);
        let bytes_ok = self.bytes.take(len as u64, now);
        frame_ok && bytes_ok
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::time::Duration;

    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_bucket_starts_full_and_refuses_past_its_burst() {
        let now = Instant::now();
        let mut bucket = Bucket::new(1, 3, now);
        assert!(bucket.take(1, now));
        assert!(bucket.take(1, now));
        assert!(bucket.take(1, now));
        assert!(!bucket.take(1, now), "the burst is spent");
    }

    #[tokio::test(start_paused = true)]
    async fn a_bucket_refills_at_its_rate_and_never_past_its_burst() {
        let start = Instant::now();
        let mut bucket = Bucket::new(2, 4, start);
        assert!(bucket.take(4, start));
        assert!(!bucket.take(1, start));
        let later = start + Duration::from_millis(500);
        assert!(
            bucket.take(1, later),
            "half a second at two a second is one token"
        );
        assert!(!bucket.take(1, later));
        let much_later = later + Duration::from_secs(3600);
        assert!(bucket.take(4, much_later));
        assert!(!bucket.take(1, much_later), "the refill stops at the burst");
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_take_takes_nothing() {
        let now = Instant::now();
        let mut bucket = Bucket::new(1, 10, now);
        assert!(!bucket.take(11, now));
        assert!(
            bucket.take(10, now),
            "the refused take left the tokens alone"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_socket_budget_admits_a_frame_only_when_frames_and_bytes_both_hold() {
        let now = Instant::now();
        let mut budget = SocketBudget::new(60, 3, 1_000, 100, now);
        assert!(budget.admit(60, now));
        assert!(!budget.admit(60, now), "the byte burst is spent");
        assert!(budget.admit(0, now), "an empty frame costs no byte");
        assert!(!budget.admit(0, now), "the frame burst is spent");
    }
}
