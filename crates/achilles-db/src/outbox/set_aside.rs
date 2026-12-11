//! Rows whose outcome no write could record, held out of `claim` in memory for a while.
//!
//! The hold lives here and not in PostgreSQL because the row that needs it is the one every
//! UPDATE of which fails: nothing about it can be stored. It stays `pending` in the database, so
//! a restart (or the expiry below) tries it again; it is never marked published or failed.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use uuid::Uuid;

/// Outbox rows set aside until a hold expires, keyed by row id.
///
/// Expired entries are dropped when the active ids are listed at the start of a batch, so the
/// map holds at most the rows set aside within the last hold.
#[derive(Debug)]
pub struct SetAside {
    hold: Duration,
    until: HashMap<Uuid, Instant>,
}

impl SetAside {
    /// Creates an empty set-aside whose rows are held for `hold` from the moment they are set
    /// aside.
    pub fn new(hold: Duration) -> Self {
        Self {
            hold,
            until: HashMap::new(),
        }
    }

    pub(crate) fn set_aside(&mut self, id: Uuid, now: Instant) {
        self.until.insert(id, now + self.hold);
    }

    /// Drops every entry whose hold has passed by `now` and returns the ids still held.
    pub(crate) fn active_ids(&mut self, now: Instant) -> Vec<Uuid> {
        self.until.retain(|_, until| *until > now);
        self.until.keys().copied().collect()
    }

    /// True while `id` is set aside and its hold has not passed by now.
    pub fn is_held(&self, id: Uuid) -> bool {
        self.until
            .get(&id)
            .is_some_and(|&until| until > Instant::now())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_set_aside_id_is_listed_until_its_hold_passes_then_dropped() {
        let mut set_aside = SetAside::new(Duration::from_secs(600));
        let start = Instant::now();
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id, start);

        assert!(set_aside.is_held(id));
        assert!(!set_aside.is_held(Uuid::from_u128(43)));
        assert_eq!(
            set_aside.active_ids(start + Duration::from_secs(599)),
            vec![id]
        );
        assert!(
            set_aside
                .active_ids(start + Duration::from_secs(600))
                .is_empty()
        );
        assert!(set_aside.until.is_empty(), "the expired entry is dropped");
        assert!(
            set_aside
                .active_ids(start + Duration::from_secs(601))
                .is_empty()
        );
    }

    #[test]
    fn a_zero_hold_is_not_held() {
        let mut set_aside = SetAside::new(Duration::ZERO);
        let id = Uuid::from_u128(42);
        set_aside.set_aside(id, Instant::now());

        assert!(!set_aside.is_held(id));
    }
}
