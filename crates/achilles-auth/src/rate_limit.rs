//! In-memory fixed-window rate limiter for logins and one-time token use.
//!
//! Per process by design: a shared limiter needs W1-3's durable state. Every method takes
//! `now: Instant` so tests control the clock.

mod buckets;

use std::net::IpAddr;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use uuid::Uuid;

use buckets::Buckets;

/// Window length for every key.
pub const WINDOW: Duration = Duration::from_secs(15 * 60);

/// Failed logins and token uses allowed per client IP, per window.
pub const IP_LIMIT: u32 = 30;

/// Failed logins allowed per normalized email, per window.
pub const EMAIL_LIMIT: u32 = 10;

/// Invite resends allowed per target user id, per window.
pub const INVITE_RESEND_LIMIT: u32 = 3;

/// Keys a limiter keeps at most. A new key at the cap evicts the entry with the oldest window
/// start, which is also the first to expire.
pub const MAX_KEYS: usize = 100_000;

/// `sha256` digest length, the fixed size of an email key.
const EMAIL_KEY_BYTES: usize = 32;

/// The rate-limit key of one normalized email: `sha256(email)`, so a request body cannot choose a
/// key's size and every key costs the same bounded memory.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct EmailKey([u8; EMAIL_KEY_BYTES]);

impl EmailKey {
    /// The key of one normalized address.
    #[must_use]
    pub fn of(normalized_email: &str) -> Self {
        Self(Sha256::digest(normalized_email.as_bytes()).into())
    }
}

/// One limiter bucket: a client IP, an email digest, or an invite resend target user.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Key {
    Ip(IpAddr),
    Email(EmailKey),
    InviteResend(Uuid),
}

/// Tracks failures per IP and per email digest in fixed 15 minute windows.
#[derive(Debug)]
pub struct LoginLimiter {
    entries: Mutex<Buckets<Key>>,
    max_keys: usize,
}

/// Seconds until the window ends and the key may try again.
pub type RetryAfterSeconds = u64;

/// Proof of one counted attempt: the windows its IP and optional email failures were counted in.
/// A refund returns the attempt only to those same windows, so it never lands in a later window
/// or in an entry that was evicted and recreated.
#[derive(Clone, Copy, Debug)]
pub struct Attempt {
    ip_window: Instant,
    email_window: Option<Instant>,
}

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
            entries: Mutex::new(Buckets::new()),
            max_keys,
        }
    }

    /// One sign-in attempt for `ip` and `normalized_email`, checked and counted under one lock, so
    /// concurrent attempts cannot slip past the limit between a check and its count. `Err(seconds)`
    /// when either key is blocked, and a blocked attempt is not counted; otherwise the attempt
    /// counts as one failure for both keys until a success refunds it.
    pub fn attempt_login(
        &self,
        ip: IpAddr,
        email: &EmailKey,
        now: Instant,
    ) -> Result<Attempt, RetryAfterSeconds> {
        let ip_key = Key::Ip(ip);
        let email_key = Key::Email(*email);
        let mut entries = self.lock();
        if let Some(seconds) = blocked(&entries, &ip_key, IP_LIMIT, now) {
            return Err(seconds);
        }
        if let Some(seconds) = blocked(&entries, &email_key, EMAIL_LIMIT, now) {
            return Err(seconds);
        }
        let ip_window = count(&mut entries, ip_key, now, self.max_keys);
        let email_window = count(&mut entries, email_key, now, self.max_keys);
        Ok(Attempt {
            ip_window,
            email_window: Some(email_window),
        })
    }

    /// One one-time-token use (invite acceptance, reset confirmation) for `ip`, checked and counted
    /// under one lock like `attempt_login`. A success is refunded by `token_use_succeeded`.
    pub fn attempt_token_use(
        &self,
        ip: IpAddr,
        now: Instant,
    ) -> Result<Attempt, RetryAfterSeconds> {
        let ip_key = Key::Ip(ip);
        let mut entries = self.lock();
        if let Some(seconds) = blocked(&entries, &ip_key, IP_LIMIT, now) {
            return Err(seconds);
        }
        let ip_window = count(&mut entries, ip_key, now, self.max_keys);
        Ok(Attempt {
            ip_window,
            email_window: None,
        })
    }

    /// One invite resend for `user_id`, checked and counted under one lock. Blocked attempts are
    /// not counted; counted attempts are never refunded.
    pub fn attempt_invite_resend(
        &self,
        user_id: Uuid,
        now: Instant,
    ) -> Result<(), RetryAfterSeconds> {
        let key = Key::InviteResend(user_id);
        let mut entries = self.lock();
        if let Some(seconds) = blocked(&entries, &key, INVITE_RESEND_LIMIT, now) {
            return Err(seconds);
        }
        count(&mut entries, key, now, self.max_keys);
        Ok(())
    }

    /// A successful sign-in: forgets one email's failures and gives back the one IP attempt the
    /// login took. The IP keeps the failures of its other attempts.
    pub fn login_succeeded(&self, ip: IpAddr, email: &EmailKey, attempt: Attempt) {
        let mut entries = self.lock();
        entries.remove(&Key::Email(*email));
        give_back(&mut entries, Key::Ip(ip), attempt.ip_window);
    }

    /// Refunds a login attempt that could not be judged because the database was busy: decrements
    /// both the IP and email counters by one in their recorded windows without wiping earlier
    /// email failures.
    pub fn login_not_judged(&self, ip: IpAddr, email: &EmailKey, attempt: Attempt) {
        let mut entries = self.lock();
        give_back(&mut entries, Key::Ip(ip), attempt.ip_window);
        if let Some(email_window) = attempt.email_window {
            give_back(&mut entries, Key::Email(*email), email_window);
        }
    }

    /// A successful token use gives back the one IP attempt it took.
    pub fn token_use_succeeded(&self, ip: IpAddr, attempt: Attempt) {
        let mut entries = self.lock();
        give_back(&mut entries, Key::Ip(ip), attempt.ip_window);
    }

    fn lock(&self) -> MutexGuard<'_, Buckets<Key>> {
        // A panic while holding the lock must not switch rate limiting off, so poisoned locks are
        // recovered rather than dropped.
        match self.entries.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    #[cfg(test)]
    fn failure_count(&self, key: Key, now: Instant) -> u32 {
        match self.lock().get(&key) {
            Some(entry) if now < entry.window_start + WINDOW => entry.failures,
            _ => 0,
        }
    }
}

/// `Some(seconds)` when `key` has used up its failures within its current window.
fn blocked(
    entries: &Buckets<Key>,
    key: &Key,
    limit: u32,
    now: Instant,
) -> Option<RetryAfterSeconds> {
    match entries.get(key) {
        Some(entry) if now < entry.window_start + WINDOW && entry.failures >= limit => {
            Some(retry_after(entry.window_start, now))
        }
        _ => None,
    }
}

/// Counts one failure for `key`, in its current window or a fresh one, and returns the start of
/// the window the failure was counted in.
fn count(entries: &mut Buckets<Key>, key: Key, now: Instant, max_keys: usize) -> Instant {
    match entries.get(&key) {
        Some(entry) if now < entry.window_start + WINDOW => {
            entries.set_failures(&key, entry.failures + 1);
            entry.window_start
        }
        _ => {
            entries.start_window(key, now, max_keys);
            now
        }
    }
}

/// Gives back one attempt for `key` in `window`: decrements, never below zero, and a key left at
/// zero is dropped so a refunded limiter holds no residue.
fn give_back(entries: &mut Buckets<Key>, key: Key, window: Instant) {
    let Some(entry) = entries.get(&key) else {
        return;
    };
    if entry.window_start != window {
        return;
    }
    let remaining = entry.failures.saturating_sub(1);
    if remaining == 0 {
        entries.remove(&key);
    } else {
        entries.set_failures(&key, remaining);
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
    use std::sync::Arc;

    use super::*;

    fn addr(text: &str) -> IpAddr {
        text.parse().expect("an IP address")
    }

    #[test]
    fn an_attempt_lets_exactly_the_limit_through_and_blocks_the_next() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let email = EmailKey::of("ada@example.test");
        let other = EmailKey::of("grace@example.test");
        for i in 0..EMAIL_LIMIT {
            limiter
                .attempt_login(addr(&format!("203.0.113.{i}")), &email, start)
                .expect("not yet blocked");
        }
        assert!(
            limiter
                .attempt_login(addr("203.0.113.99"), &email, start)
                .is_err(),
            "blocked at the limit"
        );
        // The block is on the email key: another email passes even from the same IP.
        limiter
            .attempt_login(addr("203.0.113.99"), &other, start)
            .expect("another email is untouched");

        let limiter = LoginLimiter::new();
        for _ in 0..IP_LIMIT {
            limiter
                .attempt_token_use(addr("203.0.113.9"), start)
                .expect("not yet blocked");
        }
        assert!(
            limiter
                .attempt_token_use(addr("203.0.113.9"), start)
                .is_err(),
            "the ip blocks at the limit"
        );
        limiter
            .attempt_token_use(addr("203.0.113.10"), start)
            .expect("another IP is untouched");
    }

    #[tokio::test]
    async fn concurrent_attempts_never_exceed_the_limit() {
        let limiter = Arc::new(LoginLimiter::new());
        let start = Instant::now();
        let email = EmailKey::of("ada@example.test");
        let mut handles = Vec::new();
        for _ in 0..60 {
            let limiter = Arc::clone(&limiter);
            handles.push(tokio::spawn(async move {
                // The caller's next step sits behind an await, as the database lookup does.
                let allowed = limiter
                    .attempt_login(addr("203.0.113.9"), &email, start)
                    .is_ok();
                tokio::task::yield_now().await;
                allowed
            }));
        }
        let mut passed = 0;
        for handle in handles {
            if handle.await.unwrap() {
                passed += 1;
            }
        }
        assert_eq!(
            passed, EMAIL_LIMIT,
            "the limit is the ceiling even under a race"
        );
    }

    #[test]
    fn thirty_login_failures_lock_the_ip_but_not_other_keys() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let ip = addr("203.0.113.9");
        for i in 0..IP_LIMIT {
            let email = EmailKey::of(&format!("user-{i}@example.test"));
            limiter
                .attempt_login(ip, &email, start)
                .expect("not yet blocked");
        }
        let email = EmailKey::of("ada@example.test");
        assert!(
            limiter.attempt_login(ip, &email, start).is_err(),
            "the ip is blocked at the limit"
        );
        limiter
            .attempt_login(addr("203.0.113.10"), &email, start)
            .expect("another IP is untouched");
    }

    #[test]
    fn retry_after_counts_up_to_the_window_end() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let email = EmailKey::of("ada@example.test");
        let ip = addr("203.0.113.9");
        for _ in 0..EMAIL_LIMIT {
            limiter
                .attempt_login(ip, &email, start)
                .expect("not yet blocked");
        }
        let blocked = limiter
            .attempt_login(ip, &email, start + Duration::from_secs(600))
            .unwrap_err();
        assert_eq!(blocked, 300);
        // Half a second left still rounds up to a whole second.
        let blocked = limiter
            .attempt_login(ip, &email, start + Duration::from_millis(899_500))
            .unwrap_err();
        assert_eq!(blocked, 1);
    }

    #[test]
    fn the_window_closes_after_fifteen_minutes() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let email = EmailKey::of("ada@example.test");
        let ip = addr("203.0.113.9");
        for _ in 0..EMAIL_LIMIT {
            limiter
                .attempt_login(ip, &email, start)
                .expect("not yet blocked");
        }
        assert!(limiter.attempt_login(ip, &email, start).is_err());
        assert!(
            limiter
                .attempt_login(ip, &email, start + WINDOW - Duration::from_secs(1))
                .is_err()
        );
        limiter
            .attempt_login(ip, &email, start + WINDOW)
            .expect("a new window starts fresh");
    }

    #[test]
    fn email_keys_are_fixed_size_digests() {
        assert_eq!(std::mem::size_of::<EmailKey>(), 32);
        // A two-megabyte address keys the same bucket as its digest, never the text itself.
        let huge = format!("{}@x.test", "a".repeat(2 * 1024 * 1024));
        assert_eq!(EmailKey::of(&huge), EmailKey::of(&huge));
        let different = format!("{}@x.test", "b".repeat(2 * 1024 * 1024));
        assert_ne!(EmailKey::of(&huge), EmailKey::of(&different));

        // And the limiter treats such an address exactly like any other email.
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let ip = addr("203.0.113.9");
        let huge_key = EmailKey::of(&huge);
        for _ in 0..EMAIL_LIMIT {
            limiter
                .attempt_login(ip, &huge_key, start)
                .expect("not yet blocked");
        }
        assert!(limiter.attempt_login(ip, &huge_key, start).is_err());
    }

    #[test]
    fn a_blocked_attempt_is_not_counted() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let ip = addr("203.0.113.9");
        for _ in 0..IP_LIMIT {
            limiter
                .attempt_token_use(ip, start)
                .expect("not yet blocked");
        }
        assert!(limiter.attempt_token_use(ip, start).is_err());
        assert!(limiter.attempt_token_use(ip, start).is_err());
        assert_eq!(limiter.failure_count(Key::Ip(ip), start), IP_LIMIT);
    }

    #[test]
    fn a_success_clears_the_email_and_gives_back_one_ip_attempt() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let email = EmailKey::of("ada@example.test");
        let ip = addr("203.0.113.9");
        limiter.attempt_login(ip, &email, start).expect("counted");
        let attempt = limiter.attempt_login(ip, &email, start).expect("counted");
        limiter.login_succeeded(ip, &email, attempt);
        assert_eq!(
            limiter.failure_count(Key::Email(email), start),
            0,
            "the email entry is gone"
        );
        assert_eq!(
            limiter.failure_count(Key::Ip(ip), start),
            1,
            "two attempts counted, one refunded"
        );
        limiter
            .attempt_login(ip, &email, start)
            .expect("the email may sign in again");
    }

    #[test]
    fn a_successful_token_use_gives_back_its_ip_attempt() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let ip = addr("203.0.113.9");
        let attempt = limiter.attempt_token_use(ip, start).expect("counted");
        limiter.token_use_succeeded(ip, attempt);
        assert_eq!(limiter.failure_count(Key::Ip(ip), start), 0);
        limiter
            .attempt_token_use(ip, start)
            .expect("the ip may try again");
    }

    #[test]
    fn a_refund_never_lands_in_a_later_window() {
        // Logins started at the end of one window succeed after the next window has begun; their
        // refunds must not erase failures counted in the new window.
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let ip = addr("203.0.113.11");
        let own = EmailKey::of("attacker@example.test");
        let early: Vec<Attempt> = (0..10)
            .map(|_| limiter.attempt_login(ip, &own, start).expect("counted"))
            .collect();
        let next = start + WINDOW + Duration::from_secs(1);
        for i in 0..IP_LIMIT {
            let victim = EmailKey::of(&format!("victim{i}@example.test"));
            limiter.attempt_login(ip, &victim, next).expect("counted");
        }
        for attempt in early {
            limiter.login_succeeded(ip, &own, attempt);
        }
        assert_eq!(limiter.failure_count(Key::Ip(ip), next), IP_LIMIT);
        let one_more = EmailKey::of("victim-extra@example.test");
        assert!(limiter.attempt_login(ip, &one_more, next).is_err());
    }

    #[test]
    fn renewing_a_key_keeps_its_window_start() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let ip = addr("203.0.113.9");
        limiter.attempt_token_use(ip, start).expect("counted");
        // A second failure inside the window extends the count, not the window start.
        limiter
            .attempt_token_use(ip, start + Duration::from_secs(60))
            .expect("counted");
        assert_eq!(
            limiter.failure_count(Key::Ip(ip), start + Duration::from_secs(60)),
            2
        );
        // 900 seconds after the first failure the window has closed; it was not moved.
        assert_eq!(limiter.failure_count(Key::Ip(ip), start + WINDOW), 0);
    }

    #[test]
    fn expired_entries_make_room_before_eviction() {
        let limiter = LoginLimiter::with_max_keys(2);
        let start = Instant::now();
        let expired_ip = addr("10.0.0.1");
        let fresh_ip = addr("10.0.0.2");
        let later = start + WINDOW + Duration::from_secs(1);

        limiter
            .attempt_token_use(expired_ip, start)
            .expect("counted");
        limiter.attempt_token_use(fresh_ip, later).expect("counted");
        // Inserting a third key drops the expired one and keeps the fresh one.
        let newest = addr("10.0.0.3");
        limiter.attempt_token_use(newest, later).expect("counted");
        assert_eq!(limiter.failure_count(Key::Ip(expired_ip), later), 0);
        assert_eq!(limiter.failure_count(Key::Ip(fresh_ip), later), 1);
        assert_eq!(limiter.failure_count(Key::Ip(newest), later), 1);
    }

    #[test]
    fn renewing_an_expired_key_at_the_cap_removes_no_other_bucket() {
        let limiter = LoginLimiter::with_max_keys(2);
        let start = Instant::now();
        let (renewed, other) = (addr("10.0.0.1"), addr("10.0.0.2"));
        limiter.attempt_token_use(renewed, start).expect("counted");
        limiter.attempt_token_use(other, start).expect("counted");
        // The renewed key already has a slot, so it needs no room and evicts nothing.
        limiter
            .attempt_token_use(renewed, start + WINDOW)
            .expect("counted");
        assert!(limiter.lock().get(&Key::Ip(other)).is_some());
    }

    #[test]
    fn a_new_key_at_the_cap_costs_no_full_scan() {
        // Before the window-start index, each new key at the cap scanned every bucket three times,
        // so this loop took seconds; with the index it takes milliseconds.
        const KEYS: u32 = 20_000;
        let limiter = LoginLimiter::with_max_keys(KEYS as usize);
        let start = Instant::now();
        let ip = |i: u32| IpAddr::V4(std::net::Ipv4Addr::from(0x0a00_0000 + i));
        // Distinct window starts, all inside one window, so every new key evicts exactly one.
        let at = |i: u32| start + Duration::from_millis(u64::from(i));
        for i in 0..KEYS {
            limiter.attempt_token_use(ip(i), at(i)).expect("counted");
        }
        let timer = Instant::now();
        for i in KEYS..2 * KEYS {
            limiter.attempt_token_use(ip(i), at(i)).expect("counted");
        }
        assert!(
            timer.elapsed() < Duration::from_secs(2),
            "{:?}",
            timer.elapsed()
        );
        let end = at(2 * KEYS);
        assert_eq!(
            limiter.failure_count(Key::Ip(ip(KEYS - 1)), end),
            0,
            "oldest evicted"
        );
        assert_eq!(
            limiter.failure_count(Key::Ip(ip(KEYS)), end),
            1,
            "newer kept"
        );
    }

    #[test]
    fn eviction_takes_the_oldest_window_first_when_nothing_is_expired() {
        let limiter = LoginLimiter::with_max_keys(2);
        let start = Instant::now();
        let first = addr("10.0.0.1");
        let second = addr("10.0.0.2");
        let third = addr("10.0.0.3");

        limiter.attempt_token_use(first, start).expect("counted");
        limiter
            .attempt_token_use(second, start + Duration::from_secs(1))
            .expect("counted");
        limiter
            .attempt_token_use(third, start + Duration::from_secs(2))
            .expect("counted");
        // The oldest window went first, even though both could still fail.
        assert_eq!(limiter.failure_count(Key::Ip(first), start), 0);
        assert_eq!(limiter.failure_count(Key::Ip(second), start), 1);
        assert_eq!(limiter.failure_count(Key::Ip(third), start), 1);
    }

    #[test]
    fn invite_resend_allows_three_per_window_per_user_then_blocks_until_window_end() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let target = Uuid::now_v7();
        let other = Uuid::now_v7();

        for _ in 0..INVITE_RESEND_LIMIT {
            limiter
                .attempt_invite_resend(target, start)
                .expect("within limit");
        }

        let retry_after = limiter
            .attempt_invite_resend(target, start + Duration::from_secs(10))
            .unwrap_err();
        assert!((1..=900).contains(&retry_after), "{retry_after}");
        assert_eq!(retry_after, 890);
        assert_eq!(
            limiter.failure_count(Key::InviteResend(target), start),
            INVITE_RESEND_LIMIT,
            "blocked attempt is not counted"
        );

        limiter
            .attempt_invite_resend(other, start)
            .expect("another user id is unaffected");

        assert!(
            limiter
                .attempt_invite_resend(target, start + WINDOW - Duration::from_secs(1))
                .is_err()
        );
        limiter
            .attempt_invite_resend(target, start + WINDOW)
            .expect("window end resets the limiter");
    }

    #[test]
    fn login_not_judged_preserves_prior_email_failures_and_respects_windows() {
        let limiter = LoginLimiter::new();
        let start = Instant::now();
        let ip = addr("203.0.113.9");
        let email = EmailKey::of("ada@example.test");

        for _ in 0..9 {
            limiter.attempt_login(ip, &email, start).expect("counted");
        }
        let busy_attempt = limiter.attempt_login(ip, &email, start).expect("10th slot");
        limiter.login_not_judged(ip, &email, busy_attempt);
        assert_eq!(limiter.failure_count(Key::Email(email), start), 9);
        assert_eq!(limiter.failure_count(Key::Ip(ip), start), 9);

        limiter
            .attempt_login(ip, &email, start)
            .expect("10th failure still allowed");
        assert!(limiter.attempt_login(ip, &email, start).is_err());

        // Ten busy attempts on a fresh email never lock it out.
        let fresh = EmailKey::of("grace@example.test");
        for _ in 0..EMAIL_LIMIT {
            let attempt = limiter.attempt_login(ip, &fresh, start).expect("allowed");
            limiter.login_not_judged(ip, &fresh, attempt);
        }
        assert_eq!(limiter.failure_count(Key::Email(fresh), start), 0);
        limiter
            .attempt_login(ip, &fresh, start)
            .expect("not locked out after busy attempts");

        // A refund from an expired window never decrements a newer window.
        let old = limiter
            .attempt_login(ip, &fresh, start)
            .expect("old window");
        let next = start + WINDOW + Duration::from_secs(1);
        let before_ip = limiter.failure_count(Key::Ip(ip), next);
        limiter.attempt_login(ip, &fresh, next).expect("new window");
        limiter.login_not_judged(ip, &fresh, old);
        assert_eq!(limiter.failure_count(Key::Email(fresh), next), 1);
        assert_eq!(limiter.failure_count(Key::Ip(ip), next), before_ip + 1);
    }
}
