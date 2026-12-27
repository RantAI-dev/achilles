//! How much a client may send per second, in messages and in bytes.

use tokio::time::Instant;

use super::limits::ShellLimits;

/// A budget that fills up at a steady rate until it is full.
struct Budget {
    per_second: f64,
    full: f64,
    left: f64,
}

impl Budget {
    fn new(per_second: u32, full: u32) -> Self {
        Self {
            per_second: f64::from(per_second),
            full: f64::from(full),
            left: f64::from(full),
        }
    }

    fn refill(&mut self, seconds: f64) {
        self.left = self.per_second.mul_add(seconds, self.left).min(self.full);
    }
}

pub(crate) struct Pace {
    messages: Budget,
    bytes: Budget,
    last: Instant,
}

impl Pace {
    pub(crate) fn new(limits: &ShellLimits) -> Self {
        Self {
            messages: Budget::new(limits.messages_per_second, limits.message_burst),
            bytes: Budget::new(limits.bytes_per_second, limits.byte_burst),
            last: Instant::now(),
        }
    }

    /// Counts a message of `size` bytes. `false` when the client sends too much.
    pub(crate) fn takes(&mut self, size: usize) -> bool {
        let now = Instant::now();
        let seconds = now.duration_since(self.last).as_secs_f64();
        self.last = now;
        self.messages.refill(seconds);
        self.bytes.refill(seconds);
        // No message is near the 4 GiB where this would be wrong.
        let size = u32::try_from(size).unwrap_or(u32::MAX);
        self.messages.left -= 1.0;
        self.bytes.left -= f64::from(size);
        self.messages.left >= 0.0 && self.bytes.left >= 0.0
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn pace() -> Pace {
        Pace::new(&ShellLimits {
            messages_per_second: 10,
            message_burst: 50,
            bytes_per_second: 1000,
            byte_burst: 5000,
            ..Default::default()
        })
    }

    #[tokio::test(start_paused = true)]
    async fn a_burst_passes_and_then_the_steady_rate_counts() {
        let mut pace = pace();
        assert!((0..50).all(|_| pace.takes(1)));
        assert!(!pace.takes(1));

        let mut pace = self::pace();
        assert!((0..50).all(|_| pace.takes(1)));
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(101)).await;
            assert!(pace.takes(1));
        }
        // An hour of silence is worth no more than one burst.
        tokio::time::sleep(Duration::from_secs(3600)).await;
        assert!((0..50).all(|_| pace.takes(1)));
        assert!(!pace.takes(1));
    }

    #[tokio::test(start_paused = true)]
    async fn bytes_have_a_rate_too() {
        let mut pace = pace();
        assert!(pace.takes(5000));
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(pace.takes(1900));
        assert!(!pace.takes(1000));
    }
}
