//! Wall-clock abstraction for ticket expiration, testable with a manual clock.

use std::time::SystemTime;

/// Source of the current wall time.
pub trait Clock: Send + Sync {
    /// Returns the current wall time.
    fn now(&self) -> SystemTime;
}

/// Production [`Clock`] backed by [`SystemTime::now`].
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> SystemTime {
        SystemTime::now()
    }
}
