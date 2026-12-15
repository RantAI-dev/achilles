//! Per-process fixed-window rate limiter for ephemeral exports.
//!
//! Per process by design: a shared limiter would need durable state. Every method takes
//! `now: Instant` so tests control the clock. This mirrors the limiter in `achilles-auth`
//! (`rate_limit.rs` there); `achilles-blobs` must not depend on `achilles-auth`, so the small
//! fixed-window logic is written out here again.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use uuid::Uuid;

/// Window length for every export key (10 minutes).
pub const EXPORT_LIMIT_WINDOW: Duration = Duration::from_secs(600);

/// Export puts allowed per `(org_id, user_id)` per window.
pub const EXPORT_PUT_LIMIT: u32 = 20;

/// Export download URLs allowed per `(org_id, user_id)` per window.
pub const EXPORT_DOWNLOAD_LIMIT: u32 = 60;

/// Keys a limiter keeps at most. A new key at the cap evicts the entry with the oldest window
/// start, which is also the first to expire.
pub const EXPORT_MAX_KEYS: usize = 100_000;

/// Seconds until the window ends and the key may try again.
pub type RetryAfterSeconds = u64;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Key {
    Put(Uuid, Uuid),
    Download(Uuid, Uuid),
}

#[derive(Clone, Copy, Debug)]
struct Entry {
    window_start: Instant,
    count: u32,
}

/// Tracks export puts and download URLs per `(org_id, user_id)` in fixed 10-minute windows.
#[derive(Debug)]
pub struct ExportLimiter {
    entries: Mutex<HashMap<Key, Entry>>,
    max_keys: usize,
    window: Duration,
    put_limit: u32,
    download_limit: u32,
}

impl Default for ExportLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl ExportLimiter {
    #[must_use]
    pub fn new() -> Self {
        Self::with_config(
            EXPORT_MAX_KEYS,
            EXPORT_LIMIT_WINDOW,
            EXPORT_PUT_LIMIT,
            EXPORT_DOWNLOAD_LIMIT,
        )
    }

    /// A limiter with custom bounds, for tests of the eviction and window paths.
    #[must_use]
    pub fn with_config(
        max_keys: usize,
        window: Duration,
        put_limit: u32,
        download_limit: u32,
    ) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            max_keys: max_keys.max(1),
            window,
            put_limit,
            download_limit,
        }
    }

    /// Counts one export put for `(org_id, user_id)`. `Err(retry_after_seconds)` when the key
    /// has used up its puts in the current window; a blocked attempt is not counted.
    pub fn try_put(
        &self,
        org_id: Uuid,
        user_id: Uuid,
        now: Instant,
    ) -> Result<(), RetryAfterSeconds> {
        self.try_count(Key::Put(org_id, user_id), self.put_limit, now)
    }

    /// Counts one export download URL for `(org_id, user_id)`, with the download limit.
    pub fn try_download(
        &self,
        org_id: Uuid,
        user_id: Uuid,
        now: Instant,
    ) -> Result<(), RetryAfterSeconds> {
        self.try_count(Key::Download(org_id, user_id), self.download_limit, now)
    }

    fn try_count(&self, key: Key, limit: u32, now: Instant) -> Result<(), RetryAfterSeconds> {
        let mut entries = self.lock();
        if let Some(entry) = entries.get(&key)
            && now < entry.window_start + self.window
        {
            if entry.count >= limit {
                return Err(retry_after(entry.window_start, self.window, now));
            }
            if let Some(entry) = entries.get_mut(&key) {
                entry.count += 1;
            }
            return Ok(());
        }
        self.start_window(&mut entries, key, now);
        Ok(())
    }

    fn start_window(&self, entries: &mut HashMap<Key, Entry>, key: Key, now: Instant) {
        if !entries.contains_key(&key) {
            while entries.len() >= self.max_keys {
                let Some(oldest) = entries
                    .iter()
                    .min_by_key(|(_, entry)| entry.window_start)
                    .map(|(key, _)| *key)
                else {
                    break;
                };
                entries.remove(&oldest);
            }
        }
        entries.insert(
            key,
            Entry {
                window_start: now,
                count: 1,
            },
        );
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<Key, Entry>> {
        // A panic while holding the lock must not switch rate limiting off, so poisoned locks are
        // recovered rather than dropped.
        match self.entries.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

fn retry_after(window_start: Instant, window: Duration, now: Instant) -> RetryAfterSeconds {
    let remaining = (window_start + window).saturating_duration_since(now);
    // Whole seconds, rounded up, at least one: a caller showing it as an integer delay must never
    // show 0 for a window that has not ended.
    let secs = remaining.as_secs();
    let rounded = if remaining.subsec_nanos() > 0 {
        secs.saturating_add(1)
    } else {
        secs
    };
    rounded.max(1)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    fn org(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }

    fn user(n: u128) -> Uuid {
        Uuid::from_u128(1_000_000 + n)
    }

    #[test]
    fn exactly_the_put_limit_passes_and_the_next_is_blocked() {
        let limiter = ExportLimiter::new();
        let start = Instant::now();
        for _ in 0..EXPORT_PUT_LIMIT {
            limiter
                .try_put(org(1), user(1), start)
                .expect("not yet blocked");
        }
        let retry = limiter.try_put(org(1), user(1), start).unwrap_err();
        assert_eq!(retry, EXPORT_LIMIT_WINDOW.as_secs());

        let limiter = ExportLimiter::new();
        for _ in 0..EXPORT_DOWNLOAD_LIMIT {
            limiter
                .try_download(org(1), user(1), start)
                .expect("not yet blocked");
        }
        assert!(limiter.try_download(org(1), user(1), start).is_err());
    }

    #[test]
    fn keys_are_isolated_per_org_user_and_kind() {
        let limiter = ExportLimiter::with_config(100, Duration::from_secs(600), 2, 1);
        let start = Instant::now();
        limiter.try_put(org(1), user(1), start).unwrap();
        limiter.try_put(org(1), user(1), start).unwrap();
        assert!(limiter.try_put(org(1), user(1), start).is_err());
        // Another user in the same org, and the same user in another org, are untouched.
        limiter.try_put(org(1), user(2), start).unwrap();
        limiter.try_put(org(2), user(1), start).unwrap();
        // Puts and downloads count separately.
        limiter.try_download(org(1), user(1), start).unwrap();
        assert!(limiter.try_download(org(1), user(1), start).is_err());
    }

    #[test]
    fn the_window_resets_at_its_boundary() {
        let limiter = ExportLimiter::with_config(100, Duration::from_secs(600), 1, 1);
        let start = Instant::now();
        limiter.try_put(org(1), user(1), start).unwrap();
        assert!(
            limiter
                .try_put(org(1), user(1), start + Duration::from_secs(599))
                .is_err()
        );
        limiter
            .try_put(org(1), user(1), start + Duration::from_secs(600))
            .expect("a new window starts fresh at the boundary");
    }

    #[test]
    fn retry_after_counts_up_to_the_window_end() {
        let limiter = ExportLimiter::with_config(100, Duration::from_secs(600), 1, 1);
        let start = Instant::now();
        limiter.try_put(org(1), user(1), start).unwrap();
        assert_eq!(
            limiter
                .try_put(org(1), user(1), start + Duration::from_secs(150))
                .unwrap_err(),
            450
        );
        // Half a second left still rounds up to a whole second.
        assert_eq!(
            limiter
                .try_put(org(1), user(1), start + Duration::from_millis(599_500))
                .unwrap_err(),
            1
        );
    }

    #[test]
    fn a_blocked_attempt_is_not_counted_and_does_not_extend_the_window() {
        let limiter = ExportLimiter::with_config(100, Duration::from_secs(600), 1, 1);
        let start = Instant::now();
        limiter.try_put(org(1), user(1), start).unwrap();
        assert!(
            limiter
                .try_put(org(1), user(1), start + Duration::from_secs(500))
                .is_err()
        );
        // The blocked attempt at +500s did not restart the window that began at `start`.
        limiter
            .try_put(org(1), user(1), start + Duration::from_secs(600))
            .expect("the original window still ends at +600s");
    }

    #[test]
    fn a_new_key_at_the_cap_evicts_the_oldest_window() {
        let limiter = ExportLimiter::with_config(2, Duration::from_secs(600), 1, 1);
        let start = Instant::now();
        limiter.try_put(org(1), user(1), start).unwrap();
        limiter
            .try_put(org(2), user(2), start + Duration::from_secs(10))
            .unwrap();
        // A third key evicts org1/user1, whose window started first.
        limiter
            .try_put(org(3), user(3), start + Duration::from_secs(20))
            .unwrap();
        assert_eq!(limiter.lock().len(), 2);
        // The evicted key starts a fresh window instead of staying blocked.
        limiter
            .try_put(org(1), user(1), start + Duration::from_secs(30))
            .expect("evicted key is forgotten");
        // org3/user3 survived: its window (started at +20s) still blocks at +30s.
        assert!(
            limiter
                .try_put(org(3), user(3), start + Duration::from_secs(30))
                .is_err()
        );
    }
}
