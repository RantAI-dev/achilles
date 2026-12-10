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
}
