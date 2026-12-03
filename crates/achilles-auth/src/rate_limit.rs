//! In-memory fixed-window rate limiter for logins and one-time token use.
//!
//! Per process by design: a shared limiter needs W1-3's durable state. Every method takes
//! `now: Instant` so tests control the clock.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// Window length for every key.
pub const WINDOW: Duration = Duration::from_secs(15 * 60);

/// Failed logins and token uses allowed per client IP, per window.
pub const IP_LIMIT: u32 = 30;

/// Failed logins allowed per normalized email, per window.
pub const EMAIL_LIMIT: u32 = 10;

/// Keys a limiter keeps at most. When an insert would exceed this, expired entries go first, then
/// the entry with the oldest window start.
pub const MAX_KEYS: usize = 100_000;

#[derive(Clone, Copy, Debug)]
struct Entry {
    window_start: Instant,
    failures: u32,
}

/// Tracks failures per IP and per email in fixed 15 minute windows.
#[derive(Debug)]
pub struct LoginLimiter {
    entries: Mutex<HashMap<String, Entry>>,
    max_keys: usize,
}

/// Seconds until the window ends and the key may try again.
pub type RetryAfterSeconds = u64;

impl Default for LoginLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl LoginLimiter {
    #[must_use]
    pub fn new() -> Self {
        Self::with_max_keys(MAX_KEYS)
    }

    /// A limiter with a custom capacity, for tests of the eviction path.
    #[must_use]
    pub fn with_max_keys(max_keys: usize) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            max_keys,
        }
    }

    /// `Err(seconds)` when `ip` has used up its failures within its current window. Checking never
    /// counts as an attempt.
    pub fn check_ip(&self, ip: IpAddr, now: Instant) -> Result<(), RetryAfterSeconds> {
        self.check(&format!("ip:{ip}"), IP_LIMIT, now)
    }

    /// `Err(seconds)` when the normalized email has used up its logins within its current window.
    pub fn check_email(&self, email: &str, now: Instant) -> Result<(), RetryAfterSeconds> {
        self.check(&format!("email:{email}"), EMAIL_LIMIT, now)
    }

    /// Counts one failed attempt for `ip`.
    pub fn record_failure_ip(&self, ip: IpAddr, now: Instant) {
        self.record(&format!("ip:{ip}"), now);
    }

    /// Counts one failed attempt for the normalized email.
    pub fn record_failure_email(&self, email: &str, now: Instant) {
        self.record(&format!("email:{email}"), now);
    }

    /// Forgets one email's failures. A successful login clears its email, never the caller's IP.
    pub fn clear_email(&self, email: &str) {
        self.lock().remove(&format!("email:{email}"));
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Entry>> {
        // A panic while holding the lock must not switch rate limiting off, so poisoned locks are
        // recovered rather than dropped.
        match self.entries.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn check(&self, key: &str, limit: u32, now: Instant) -> Result<(), RetryAfterSeconds> {
        match self.lock().get(key) {
            Some(entry) if now < entry.window_start + WINDOW && entry.failures >= limit => {
                Err(retry_after(entry.window_start, now))
            }
            _ => Ok(()),
        }
    }

    fn record(&self, key: &str, now: Instant) {
        let mut entries = self.lock();
        match entries.get(key) {
            Some(entry) if now < entry.window_start + WINDOW => {
                let mut entry = *entry;
                entry.failures += 1;
                entries.insert(key.to_owned(), entry);
            }
            _ => {
                // A brand-new key may need room first.
                if !entries.contains_key(key) && entries.len() >= self.max_keys {
                    entries.retain(|_, entry| now < entry.window_start + WINDOW);
                }
                if entries.len() >= self.max_keys {
                    evict_oldest(&mut entries);
                }
                entries.insert(
                    key.to_owned(),
                    Entry {
                        window_start: now,
                        failures: 1,
                    },
                );
            }
        }
    }

    #[cfg(test)]
    fn failure_count(&self, key: &str, now: Instant) -> u32 {
        match self.lock().get(key) {
            Some(entry) if now < entry.window_start + WINDOW => entry.failures,
            _ => 0,
        }
    }
}

fn evict_oldest(entries: &mut HashMap<String, Entry>) {
    let oldest = entries.values().map(|entry| entry.window_start).min();
    if let Some(oldest) = oldest {
        entries.retain(|_, entry| entry.window_start > oldest);
    }
}

fn retry_after(window_start: Instant, now: Instant) -> RetryAfterSeconds {
    let remaining = (window_start + WINDOW).saturating_duration_since(now);
    // Whole seconds, rounded up, at least one: a caller showing it as an integer delay must never
    // show 0 for a window that has not ended.
    let secs = remaining.as_secs_f64().ceil();
    if secs < 1.0 { 1 } else { secs as u64 }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    fn addr(text: &str) -> IpAddr {
        text.parse().expect("an IP address")
    }

    #[test]
    fn ten_failed_logins_lock_one_email_for_any_ip() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let email = "ada@example.test";
        for _ in 0..EMAIL_LIMIT {
            limiter.check_email(email, start).expect("not yet blocked");
            limiter.record_failure_email(email, start);
        }
        assert!(
            limiter.check_email(email, start).is_err(),
            "blocked at the limit"
        );
        // The key is the email, so the same email from another IP is still locked.
        assert!(limiter.check_ip(addr("203.0.113.9"), start).is_ok());
    }

    #[test]
    fn thirty_failures_lock_the_ip_but_not_other_keys() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let ip = addr("203.0.113.9");
        for _ in 0..IP_LIMIT {
            limiter.record_failure_ip(ip, start);
        }
        assert!(limiter.check_ip(ip, start).is_err());
        limiter
            .check_ip(addr("203.0.113.10"), start)
            .expect("another IP is untouched");
        limiter
            .check_email("ada@example.test", start)
            .expect("emails are separate");
    }

    #[test]
    fn retry_after_counts_up_to_the_window_end() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let email = "ada@example.test";
        for _ in 0..EMAIL_LIMIT {
            limiter.record_failure_email(email, start);
        }
        let blocked = limiter
            .check_email(email, start + Duration::from_secs(600))
            .unwrap_err();
        assert_eq!(blocked, 300);
        // Half a second left still rounds up to a whole second.
        let blocked = limiter
            .check_email(email, start + Duration::from_millis(899_500))
            .unwrap_err();
        assert_eq!(blocked, 1);
    }

    #[test]
    fn the_window_closes_after_fifteen_minutes() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let email = "ada@example.test";
        for _ in 0..EMAIL_LIMIT {
            limiter.record_failure_email(email, start);
        }
        assert!(limiter.check_email(email, start).is_err());
        assert!(
            limiter
                .check_email(email, start + WINDOW - Duration::from_secs(1))
                .is_err()
        );
        limiter
            .check_email(email, start + WINDOW)
            .expect("a new window starts fresh");
    }

    #[test]
    fn a_blocked_attempt_is_not_counted() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let ip = addr("203.0.113.9");
        for _ in 0..IP_LIMIT {
            limiter.record_failure_ip(ip, start);
        }
        assert!(limiter.check_ip(ip, start).is_err());
        assert!(limiter.check_ip(ip, start).is_err());
        assert_eq!(limiter.failure_count(&format!("ip:{ip}"), start), IP_LIMIT);
    }

    #[test]
    fn a_success_clears_the_email_but_not_the_ip() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let email = "ada@example.test";
        let ip = addr("203.0.113.9");
        limiter.record_failure_email(email, start);
        limiter.record_failure_ip(ip, start);
        limiter.clear_email(email);
        limiter.check_email(email, start).expect("email cleared");
        // The IP entry survives the clear; one failure does not block yet.
        assert_eq!(limiter.failure_count(&format!("ip:{ip}"), start), 1);
        assert_eq!(limiter.failure_count(&format!("email:{email}"), start), 0);
    }

    #[test]
    fn renewing_a_key_keeps_its_window_start() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let ip = addr("203.0.113.9");
        limiter.record_failure_ip(ip, start);
        // A second failure inside the window extends the count, not the window start.
        limiter.record_failure_ip(ip, start + Duration::from_secs(60));
        assert_eq!(
            limiter.failure_count(&format!("ip:{ip}"), start + Duration::from_secs(60)),
            2
        );
        // 900 seconds after the first failure the window has closed; it was not moved.
        assert_eq!(
            limiter.failure_count(&format!("ip:{ip}"), start + WINDOW),
            0
        );
    }

    #[test]
    fn expired_entries_make_room_before_eviction() {
        let limiter = LoginLimiter::with_max_keys(2);
        let start = Instant::now();
        let expired_ip = addr("10.0.0.1");
        let fresh_ip = addr("10.0.0.2");
        let later = start + WINDOW + Duration::from_secs(1);

        limiter.record_failure_ip(expired_ip, start);
        limiter.record_failure_ip(fresh_ip, later);
        // Inserting a third key drops the expired one and keeps the fresh one.
        let newest = addr("10.0.0.3");
        limiter.record_failure_ip(newest, later);
        assert_eq!(limiter.failure_count(&format!("ip:{expired_ip}"), later), 0);
        assert_eq!(limiter.failure_count(&format!("ip:{fresh_ip}"), later), 1);
        assert_eq!(limiter.failure_count(&format!("ip:{newest}"), later), 1);
    }

    #[test]
    fn eviction_takes_the_oldest_window_first_when_nothing_is_expired() {
        let limiter = LoginLimiter::with_max_keys(2);
        let start = Instant::now();
        let first = addr("10.0.0.1");
        let second = addr("10.0.0.2");
        let third = addr("10.0.0.3");

        limiter.record_failure_ip(first, start);
        limiter.record_failure_ip(second, start + Duration::from_secs(1));
        limiter.record_failure_ip(third, start + Duration::from_secs(2));
        // The oldest window went first, even though both could still fail.
        assert_eq!(limiter.failure_count(&format!("ip:{first}"), start), 0);
        assert_eq!(limiter.failure_count(&format!("ip:{second}"), start), 1);
        assert_eq!(limiter.failure_count(&format!("ip:{third}"), start), 1);
    }
}
