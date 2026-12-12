//! Rows whose outcome no write could record, held out of `claim` in memory for a while.
//!
//! The hold lives here and not in PostgreSQL because the row that needs it is the one every
//! UPDATE of which fails: nothing about it can be stored. It stays `pending` in the database, so
//! a restart tries it again (a restart sends a stuck row again: holds and closings are not
//! persisted). Each failed outcome owes the database one attempt, stored when the hold passes,
//! and only then is the row sent again. The hold doubles with each set-aside (60s, 120s, ... up
//! to the max). The first set-aside of a row counts whatever caused it. After that only a
//! refusal by the database (see [`refuses_row`]) moves the row toward closing, and a row that
//! reaches its tenth set-aside is closed in this process: never sent again here, and failed by
//! one guarded write once per max hold until that write lands. Any other error holds the row
//! without counting it toward closing, and never closes it.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;
use std::time::{Duration, Instant};

use uuid::Uuid;

use super::dispatch::{MAX_OUTBOX_ATTEMPTS, SET_ASIDE_MAX};

/// The clock set-aside reads the current time from: the real one in production, a counter the
/// test advances in tests. Every batch-time read of "now" goes through it, so a test can move
/// time by minutes without sleeping.
pub type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;

/// Repeats at which a held entry closes, on top of the attempt limit the database enforces.
const MAX_REPEATS: u32 = MAX_OUTBOX_ATTEMPTS as u32;

/// Twice the longest hold, so a breaker is never forgotten while its row is still held here.
const BREAKER_TTL: Duration = Duration::from_secs(2 * SET_ASIDE_MAX.as_secs());

/// Whether `err` is a refusal of the row itself: the database raised an error for the row's
/// write with a SQLSTATE in class 22 (data exception), 23 (integrity constraint violation), 27
/// (triggered data change violation) or P0 (PL/pgSQL `RAISE`, such as a trigger's `P0001`). Only
/// a refusal moves a row toward closing. Every other error says nothing about the row: a
/// connection, transaction or server-state error (08, 25, 28, 3D, 40, 53, 55, 57 and the rest),
/// and class 42 too (insufficient privilege, undefined table), which is a deployment error that
/// hits every row alike. Counting class 42 would close and fail every pending row. A row that
/// is held for it is not sent again, and a restart tries it.
pub(crate) fn refuses_row(err: &sqlx::Error) -> bool {
    match err {
        sqlx::Error::Database(db) => matches!(
            db.code().as_deref().and_then(|code| code.get(..2)),
            Some("22" | "23" | "27" | "P0")
        ),
        _ => false,
    }
}

/// One set-aside row: either still held with attempts owed, or closed for this process's life
/// and still owing the attempts its closing write must store.
#[derive(Debug)]
enum Entry {
    Held {
        repeats: u32,
        until: Instant,
        owed: i32,
        /// Whether a failed owed write was already logged at warn for this entry.
        warned: bool,
    },
    Closed {
        next_try: Instant,
        owed: i32,
        /// Whether a failed closing write was already logged at warn for this entry.
        warned: bool,
    },
}

/// Outbox rows set aside until a hold expires, keyed by row id, plus the batch breakers this
/// process has remembered: rows that broke a batch transaction, cut out and processed alone
/// until they publish or fail. Breaker ids expire after [`BREAKER_TTL`], so rows settled by
/// another process do not pile up.
///
/// A held entry whose hold passed, that owes nothing, and whose `until + max` has gone by is
/// pruned when the active ids are listed at the start of a batch. The prune bounds the map; it
/// does not prove the row settled. Under a backlog (lower ids filling each batch) a
/// still-pending row may not be claimed again within `max`, and if it is set aside after
/// pruning it restarts at repeat 1. That is safe because each owed write already stored its
/// attempt, so the database's `MAX_OUTBOX_ATTEMPTS` still ends the row. Closed entries stay
/// until their closing write lands.
pub struct SetAside {
    base: Duration,
    max: Duration,
    clock: Clock,
    entries: HashMap<Uuid, Entry>,
    breakers: HashMap<Uuid, Instant>,
}

impl fmt::Debug for SetAside {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SetAside")
            .field("base", &self.base)
            .field("max", &self.max)
            .field("entries", &self.entries)
            .field("breakers", &self.breakers)
            .finish()
    }
}

impl SetAside {
    /// Creates an empty set-aside whose rows are held for `hold` from the moment they are set
    /// aside: the hold never doubles, so `base` and `max` are both `hold`, on the real clock.
    pub fn new(hold: Duration) -> Self {
        Self::with_backoff(hold, hold, Arc::new(Instant::now))
    }

    /// Creates an empty set-aside whose hold for repeat `n` (from 1) is
    /// `min(base * 2^(n-1), max)`, reading the time from `clock`.
    pub fn with_backoff(base: Duration, max: Duration, clock: Clock) -> Self {
        Self {
            base,
            max,
            clock,
            entries: HashMap::new(),
            breakers: HashMap::new(),
        }
    }

    pub(crate) fn now(&self) -> Instant {
        (self.clock)()
    }

    /// The hold after repeat `repeats` (from 1): `base` doubled per repeat, capped at `max`.
    fn hold_for(&self, repeats: u32) -> Duration {
        if repeats == 0 || self.base.is_zero() {
            return Duration::ZERO;
        }
        match 1_u32.checked_shl(repeats - 1) {
            Some(factor) => self
                .base
                .checked_mul(factor)
                .map_or(self.max, |hold| hold.min(self.max)),
            None => self.max,
        }
    }

    /// Sets `id` aside for a fresh outcome failure: one more repeat, one more attempt owed,
    /// held from now for that repeat's hold.
    pub(crate) fn set_aside(&mut self, id: Uuid) {
        let now = self.now();
        let current = match self.entries.get(&id) {
            Some(Entry::Held { repeats, owed, .. }) => Some((*repeats, *owed)),
            Some(Entry::Closed { .. }) => return,
            None => None,
        };
        let (repeats, owed) = match current {
            Some((repeats, owed)) => (repeats + 1, owed + 1),
            None => (1, 1),
        };
        if repeats >= MAX_REPEATS {
            self.close(id, repeats, owed, now);
            return;
        }
        let until = now + self.hold_for(repeats);
        self.entries.insert(
            id,
            Entry::Held {
                repeats,
                until,
                owed,
                warned: false,
            },
        );
    }

    /// Holds `id` again after the database refused its owed write: one more repeat and its
    /// doubled hold, the same attempts still owed, so it is not sent until an attempt is
    /// stored for it. A write that is not a refusal (see [`refuses_row`]) must use
    /// [`Self::rehold_unchanged`] instead: it counts toward nothing.
    pub(crate) fn rehold(&mut self, id: Uuid) {
        let now = self.now();
        let (repeats, owed) = match self.entries.get(&id) {
            Some(Entry::Held { repeats, owed, .. }) => (*repeats + 1, *owed),
            _ => return,
        };
        if repeats >= MAX_REPEATS {
            self.close(id, repeats, owed, now);
            return;
        }
        let until = now + self.hold_for(repeats);
        if let Some(Entry::Held {
            repeats: r,
            until: u,
            warned: w,
            ..
        }) = self.entries.get_mut(&id)
        {
            *r = repeats;
            *u = until;
            // A refusal is progress: the next non-refusal failure warns again.
            *w = false;
        }
    }

    /// Holds `id` again for its current repeat's hold, repeats and owed unchanged. Used when an
    /// owed write failed without a refusal (see [`refuses_row`], a connection failure for one):
    /// the row was never refused, so the failure must not move it toward closing.
    pub(crate) fn rehold_unchanged(&mut self, id: Uuid) {
        let until = match self.entries.get(&id) {
            Some(Entry::Held { repeats, .. }) => self.now() + self.hold_for(*repeats),
            _ => return,
        };
        if let Some(Entry::Held {
            until: held_until, ..
        }) = self.entries.get_mut(&id)
        {
            *held_until = until;
        }
    }

    /// Records a failed outcome write for a row that was just sent, recorded outside the batch.
    ///
    /// A row with no entry is set aside at repeat 1 whatever caused the failure. On a held row,
    /// a refusal by the database (`refused`, see [`refuses_row`]) is one more set-aside: one
    /// more repeat, one more attempt owed. Any other failure still counts the send as one more
    /// attempt owed, but the repeat stays where it is, so it cannot move the row toward
    /// closing; the row is held again for that repeat's hold from now.
    pub(crate) fn set_aside_outcome_failed(&mut self, id: Uuid, refused: bool) {
        let held_repeats = match self.entries.get(&id) {
            Some(Entry::Held { repeats, .. }) if !refused => Some(*repeats),
            _ => None,
        };
        let Some(repeats) = held_repeats else {
            self.set_aside(id);
            return;
        };
        let until = self.now() + self.hold_for(repeats);
        if let Some(Entry::Held {
            until: held_until,
            owed,
            ..
        }) = self.entries.get_mut(&id)
        {
            *owed += 1;
            *held_until = until;
        }
    }

    /// Closes `id` for this process: logged once here, at the transition, and its first closing
    /// write is due right away. The attempts it still owes stay on the entry, so the closing
    /// write stores them instead of dropping them.
    fn close(&mut self, id: Uuid, repeats: u32, owed: i32, now: Instant) {
        tracing::error!(
            outbox_id = %id,
            repeats,
            "outbox row closed: its outcome could not be recorded"
        );
        self.entries.insert(
            id,
            Entry::Closed {
                next_try: now,
                owed,
                warned: false,
            },
        );
    }

    /// Marks the owed attempts of `id` stored: it no longer owes the database anything.
    pub(crate) fn record_owed(&mut self, id: Uuid) {
        if let Some(Entry::Held { owed, warned, .. }) = self.entries.get_mut(&id) {
            *owed = 0;
            *warned = false;
        }
    }

    /// Marks the failed owed write of `id` as warned and returns whether the caller should log
    /// it at warn: this is the entry's first failure since its last progress, later ones only
    /// debug-logged, so an outage does not warn once per hold for the life of the process. The
    /// flag resets when an owed write lands ([`Self::record_owed`]) or a refusal moves the row
    /// to its next repeat ([`Self::rehold`]); a refusal itself always logs at warn.
    pub(crate) fn first_owed_failure(&mut self, id: Uuid) -> bool {
        match self.entries.get_mut(&id) {
            Some(Entry::Held { warned, .. }) => {
                let first = !*warned;
                *warned = true;
                first
            }
            _ => false,
        }
    }

    /// Schedules the next closing try for `id` one max hold from now. The attempts it still
    /// owes stay on the entry for that try. Returns whether this is the entry's first failed
    /// try, the one worth a warning; later ones are only debug-logged, so a row that is always
    /// refused does not warn every max hold for the life of the process.
    pub(crate) fn defer_closing(&mut self, id: Uuid) -> bool {
        let next_try = self.now() + self.max;
        match self.entries.get_mut(&id) {
            Some(Entry::Closed {
                next_try: due,
                warned,
                ..
            }) => {
                *due = next_try;
                let first = !*warned;
                *warned = true;
                first
            }
            _ => false,
        }
    }

    /// Drops `id`: its outcome landed, the database settled it elsewhere, or it was closed.
    pub(crate) fn remove(&mut self, id: Uuid) {
        self.entries.remove(&id);
    }

    /// Remembers `id` as a batch breaker: a row that broke its batch transaction and must be
    /// processed alone until it settles. Expired breakers are pruned first, which bounds the
    /// set to the breakers learned inside one [`BREAKER_TTL`].
    pub(crate) fn remember_breaker(&mut self, id: Uuid) {
        let now = self.now();
        self.breakers.retain(|_, at| *at + BREAKER_TTL > now);
        self.breakers.insert(id, now);
    }

    /// Forgets a batch breaker whose row settled (published or failed).
    pub(crate) fn forget_breaker(&mut self, id: Uuid) {
        self.breakers.remove(&id);
    }

    /// Whether `id` is a remembered batch breaker whose memory has not expired by `now`.
    pub(crate) fn is_breaker(&self, id: Uuid, now: Instant) -> bool {
        self.breakers
            .get(&id)
            .is_some_and(|at| *at + BREAKER_TTL > now)
    }

    /// The held entries whose hold has passed by `now` and that still owe attempts, with the
    /// number owed.
    pub(crate) fn due_owed(&self, now: Instant) -> Vec<(Uuid, i32)> {
        self.entries
            .iter()
            .filter_map(|(&id, entry)| match entry {
                Entry::Held { until, owed, .. } if *until <= now && *owed > 0 => Some((id, *owed)),
                _ => None,
            })
            .collect()
    }

    /// The closed entries whose next closing try is due by `now`, with the attempts each one
    /// still owes.
    pub(crate) fn due_closing(&self, now: Instant) -> Vec<(Uuid, i32)> {
        self.entries
            .iter()
            .filter_map(|(&id, entry)| match entry {
                Entry::Closed { next_try, owed, .. } if *next_try <= now => Some((id, *owed)),
                _ => None,
            })
            .collect()
    }

    /// Prunes held entries whose hold passed with nothing owed and `until + max` gone by, and
    /// returns the ids a claim must exclude at `now`: held rows still in their hold, held rows
    /// that still owe an attempt even after their hold passed (the row is sent again only once
    /// its owed attempt is stored, which a batch that stopped early may not have done yet), and
    /// every closed row. A pruned entry is forgotten, not settled: under a backlog a still-pending
    /// row can be pruned here and later restart at repeat 1, which is safe because its owed
    /// attempts were already stored and the database's `MAX_OUTBOX_ATTEMPTS` still ends it.
    /// Closed entries are never pruned here; only their closing write drops them.
    pub(crate) fn active_ids(&mut self, now: Instant) -> Vec<Uuid> {
        let max = self.max;
        self.entries.retain(|_, entry| match entry {
            Entry::Held { until, owed, .. } => !(*owed == 0 && *until + max <= now),
            Entry::Closed { .. } => true,
        });
        self.entries
            .iter()
            .filter_map(|(&id, entry)| match entry {
                Entry::Held { until, owed, .. } if *until > now || *owed > 0 => Some(id),
                Entry::Closed { .. } => Some(id),
                _ => None,
            })
            .collect()
    }

    /// True while `id` is set aside and its hold has not passed by now. A closed row stays held
    /// for the life of the process. This is the hold alone: a row whose hold passed but whose
    /// owed attempt is not stored yet is not held, yet [`Self::active_ids`] still keeps it out
    /// of the claim until that attempt lands.
    pub fn is_held(&self, id: Uuid) -> bool {
        match self.entries.get(&id) {
            Some(Entry::Held { until, .. }) => *until > self.now(),
            Some(Entry::Closed { .. }) => true,
            None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::borrow::Cow;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    /// A clock the test advances by storing seconds into the returned counter.
    fn fake_clock() -> (Clock, Arc<AtomicU64>, Instant) {
        let start = Instant::now();
        let secs = Arc::new(AtomicU64::new(0));
        let clock: Clock = {
            let secs = Arc::clone(&secs);
            Arc::new(move || start + Duration::from_secs(secs.load(Ordering::SeqCst)))
        };
        (clock, secs, start)
    }

    fn set_secs(secs: &AtomicU64, value: u64) {
        secs.store(value, Ordering::SeqCst);
    }

    /// `(repeats, until, owed)` of a held entry, or `None` if it is closed or absent.
    fn held(set_aside: &SetAside, id: Uuid) -> Option<(u32, Instant, i32)> {
        match set_aside.entries.get(&id) {
            Some(Entry::Held {
                repeats,
                until,
                owed,
                ..
            }) => Some((*repeats, *until, *owed)),
            _ => None,
        }
    }

    fn is_closed(set_aside: &SetAside, id: Uuid) -> bool {
        matches!(set_aside.entries.get(&id), Some(Entry::Closed { .. }))
    }

    #[test]
    fn a_set_aside_id_is_excluded_until_its_hold_passes() {
        let mut set_aside = SetAside::new(Duration::from_secs(600));
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id);

        assert!(set_aside.is_held(id));
        assert!(!set_aside.is_held(Uuid::from_u128(43)));
        assert_eq!(
            set_aside.active_ids(Instant::now() + Duration::from_secs(599)),
            vec![id]
        );
        assert_eq!(
            set_aside.active_ids(Instant::now() + Duration::from_secs(601)),
            vec![id],
            "still excluded after the hold: its owed attempt is not stored yet"
        );
        set_aside.record_owed(id);
        assert!(
            set_aside
                .active_ids(Instant::now() + Duration::from_secs(601))
                .is_empty()
        );
    }

    #[test]
    fn a_remembered_breaker_expires_and_forgets() {
        let (clock, secs, start) = fake_clock();
        let mut set_aside = SetAside::with_backoff(Duration::ZERO, Duration::ZERO, clock);
        let id = Uuid::from_u128(42);
        let stale = Uuid::from_u128(43);
        set_aside.remember_breaker(stale);
        set_aside.remember_breaker(id);

        assert!(set_aside.is_breaker(id, start));
        assert!(set_aside.is_breaker(id, start + Duration::from_secs(1199)));
        assert!(
            !set_aside.is_breaker(stale, start + Duration::from_secs(1200)),
            "a breaker memory expires after the TTL (twice the longest hold)"
        );
        // Remembering a new breaker prunes the expired ones, bounding the set.
        set_secs(&secs, 1201);
        set_aside.remember_breaker(Uuid::from_u128(44));
        assert_eq!(
            set_aside.breakers.len(),
            1,
            "only the fresh breaker remains"
        );

        set_aside.forget_breaker(id);
        set_secs(&secs, 0);
        set_aside.remember_breaker(id);
        set_aside.forget_breaker(id);
        assert!(
            !set_aside.is_breaker(id, start),
            "settled rows are forgotten at once"
        );
    }

    #[test]
    fn a_zero_hold_is_not_held() {
        let mut set_aside = SetAside::new(Duration::ZERO);
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id);

        assert!(!set_aside.is_held(id));
    }

    #[test]
    fn holds_double_from_the_base_to_the_max() {
        let (clock, secs, start) = fake_clock();
        let mut set_aside =
            SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id);
        assert_eq!(
            held(&set_aside, id),
            Some((1, start + Duration::from_secs(60), 1))
        );
        assert!(set_aside.is_held(id));

        // (clock at the failed owed write, repeats after it, hold it sets)
        for (at, repeats, hold) in [
            (60_u64, 2_u32, 120_u64),
            (180, 3, 240),
            (420, 4, 480),
            (900, 5, 600),
            (1500, 6, 600),
        ] {
            set_secs(&secs, at);
            set_aside.rehold(id);
            assert_eq!(
                held(&set_aside, id),
                Some((repeats, start + Duration::from_secs(at + hold), 1)),
                "repeat {repeats} holds for {hold}s and still owes its one attempt"
            );
        }

        set_secs(&secs, 2100);
        assert!(!set_aside.is_held(id), "the last hold has passed by now");
    }

    #[test]
    fn repeated_set_asides_accumulate_repeats_and_owed_attempts() {
        let (clock, _secs, start) = fake_clock();
        let mut set_aside =
            SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id);
        set_aside.set_aside(id);

        assert_eq!(
            held(&set_aside, id),
            Some((2, start + Duration::from_secs(120), 2))
        );
    }

    #[test]
    fn a_connection_failure_reholds_without_counting_toward_closing() {
        let (clock, secs, start) = fake_clock();
        let mut set_aside =
            SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id);

        // More failed owed writes than there are repeats: none of them reached the database,
        // so repeats and owed never move and the entry never closes. Each re-hold lasts the
        // current repeat's hold (60s at repeat 1).
        for at in [
            60_u64, 120, 180, 240, 300, 360, 420, 480, 540, 600, 660, 720,
        ] {
            set_secs(&secs, at);
            set_aside.rehold_unchanged(id);
            assert_eq!(
                held(&set_aside, id),
                Some((1, start + Duration::from_secs(at + 60), 1)),
                "repeat and owed unchanged at {at}s"
            );
        }
        // A failed outcome write on the held row is a send that owes its attempt: one more owed,
        // and the repeat that closes the row stays put.
        set_aside.set_aside_outcome_failed(id, false);
        assert_eq!(
            held(&set_aside, id).map(|(repeats, _, owed)| (repeats, owed)),
            Some((1, 2)),
            "a connection failure on a held row owes one more attempt, not a repeat"
        );

        // A first set-aside still creates the entry at repeat 1, and a refusal by the
        // database itself does count.
        let fresh = Uuid::from_u128(43);
        set_aside.set_aside_outcome_failed(fresh, false);
        assert_eq!(
            held(&set_aside, fresh).map(|(repeats, _, owed)| (repeats, owed)),
            Some((1, 1))
        );
        set_aside.set_aside_outcome_failed(id, true);
        assert_eq!(
            held(&set_aside, id).map(|(repeats, _, owed)| (repeats, owed)),
            Some((2, 3)),
            "a database refusal counts as a set-aside: one more repeat, one more owed attempt"
        );
    }

    #[test]
    fn a_failed_resend_on_a_held_row_owes_one_attempt_at_the_same_repeat() {
        let (clock, secs, start) = fake_clock();
        let mut set_aside =
            SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id);

        // The owed attempt lands at 60s, the row is sent again, and its outcome write fails
        // without a refusal: one attempt owed at repeat 1, held for repeat 1's 60s from now.
        for at in [60_u64, 120, 180] {
            set_secs(&secs, at);
            set_aside.record_owed(id);
            set_aside.set_aside_outcome_failed(id, false);
            assert_eq!(
                held(&set_aside, id),
                Some((1, start + Duration::from_secs(at + 60), 1)),
                "resend at {at}s: repeat 1 still, one attempt owed"
            );
        }

        // A refusal by the database on the same row is a set-aside: repeat 2, held for 120s.
        set_secs(&secs, 240);
        set_aside.record_owed(id);
        set_aside.set_aside_outcome_failed(id, true);
        assert_eq!(
            held(&set_aside, id),
            Some((2, start + Duration::from_secs(360), 1))
        );
    }

    #[test]
    fn an_entry_closes_at_the_tenth_repeat_and_stays_closed() {
        let (clock, secs, start) = fake_clock();
        let mut set_aside =
            SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id);

        // Nine failed owed writes: repeats 2..=10, and only the tenth repeat closes it.
        for at in [60_u64, 180, 420, 900, 1500, 2100, 2700, 3300] {
            set_secs(&secs, at);
            set_aside.rehold(id);
            assert!(!is_closed(&set_aside, id), "still held at {at}s");
        }
        set_secs(&secs, 3900);
        set_aside.rehold(id);

        assert!(is_closed(&set_aside, id), "closed at the tenth repeat");
        set_secs(&secs, 400_000_000);
        assert!(set_aside.is_held(id), "a closed row is never released");
        assert_eq!(
            set_aside.active_ids(start + Duration::from_secs(400_000_000)),
            vec![id]
        );
    }

    #[test]
    fn a_stale_entry_with_nothing_owed_is_pruned_at_until_plus_max() {
        let (clock, secs, start) = fake_clock();
        let mut set_aside =
            SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id);
        set_secs(&secs, 60);
        set_aside.record_owed(id);

        assert!(
            set_aside
                .active_ids(start + Duration::from_secs(659))
                .is_empty(),
            "the hold has passed, so the row is not excluded"
        );
        assert!(
            set_aside.entries.contains_key(&id),
            "the entry is kept until until + max"
        );
        set_aside.active_ids(start + Duration::from_secs(660));
        assert!(
            set_aside.entries.is_empty(),
            "at until + max the stale entry is pruned"
        );
    }

    #[test]
    fn an_entry_with_an_attempt_still_owed_is_not_pruned() {
        let (clock, _secs, start) = fake_clock();
        let mut set_aside =
            SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id);

        set_aside.active_ids(start + Duration::from_secs(660));
        assert!(
            set_aside.entries.contains_key(&id),
            "owed attempts keep the entry until the database stores them"
        );
    }

    /// A database error that carries only a SQLSTATE code, as the server reports it.
    #[derive(Debug)]
    struct CodeError(Option<&'static str>);

    impl fmt::Display for CodeError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "database error")
        }
    }

    impl std::error::Error for CodeError {}

    impl sqlx::error::DatabaseError for CodeError {
        fn message(&self) -> &str {
            "database error"
        }

        fn code(&self) -> Option<Cow<'_, str>> {
            self.0.map(Cow::Borrowed)
        }

        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }

        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }
    }

    fn database_error(code: &'static str) -> sqlx::Error {
        sqlx::Error::Database(Box::new(CodeError(Some(code))))
    }

    #[test]
    fn only_a_refusal_class_refuses_a_row() {
        for code in ["23505", "22001", "27000", "P0001"] {
            assert!(refuses_row(&database_error(code)), "{code} refuses the row");
        }
        for code in [
            "25006", "57P01", "57014", "53100", "55000", "28P01", "42501", "40001",
        ] {
            assert!(
                !refuses_row(&database_error(code)),
                "{code} does not refuse the row"
            );
        }
        assert!(
            !refuses_row(&sqlx::Error::Database(Box::new(CodeError(None)))),
            "an error without a SQLSTATE is not a refusal"
        );
        assert!(
            !refuses_row(&sqlx::Error::PoolTimedOut),
            "a pool timeout is not a refusal"
        );
    }

    #[test]
    fn a_row_owing_an_attempt_stays_excluded_after_its_hold_passes() {
        let (clock, secs, start) = fake_clock();
        let mut set_aside =
            SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id);

        // The hold has passed, but the owed write was never stored (a batch that stopped early).
        set_secs(&secs, 61);
        assert_eq!(
            set_aside.active_ids(start + Duration::from_secs(61)),
            vec![id]
        );
        assert_eq!(
            set_aside.active_ids(start + Duration::from_secs(10_000)),
            vec![id],
            "an owed entry is never pruned"
        );

        set_aside.record_owed(id);
        assert!(
            set_aside
                .active_ids(start + Duration::from_secs(61))
                .is_empty(),
            "released once its attempt is stored"
        );
    }

    #[test]
    fn only_the_first_failed_closing_try_is_warned() {
        let (clock, _secs, _start) = fake_clock();
        let mut set_aside =
            SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
        let id = Uuid::from_u128(42);
        for _ in 0..MAX_REPEATS {
            set_aside.set_aside(id);
        }
        assert!(is_closed(&set_aside, id));

        assert!(
            set_aside.defer_closing(id),
            "the first failed try is warned"
        );
        assert!(
            !set_aside.defer_closing(id),
            "later failed tries are debug-logged only"
        );
    }

    #[test]
    fn only_the_first_failed_owed_write_is_warned() {
        let (clock, secs, _start) = fake_clock();
        let mut set_aside =
            SetAside::with_backoff(Duration::from_secs(60), Duration::from_secs(600), clock);
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id);

        assert!(
            set_aside.first_owed_failure(id),
            "the first failed owed write is warned"
        );
        assert!(
            !set_aside.first_owed_failure(id),
            "later failed owed writes are debug-logged only"
        );

        // An owed write that lands resets the flag: the next failure warns again.
        set_aside.record_owed(id);
        assert!(
            set_aside.first_owed_failure(id),
            "warns again once the owed attempt is stored"
        );
        assert!(!set_aside.first_owed_failure(id));

        // A refusal moving the row to its next repeat resets the flag too.
        set_secs(&secs, 61);
        set_aside.rehold(id);
        assert!(
            set_aside.first_owed_failure(id),
            "warns again after a refusal moved the row to its next repeat"
        );
    }
}
