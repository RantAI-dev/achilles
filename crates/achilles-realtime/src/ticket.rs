//! One-time WebSocket authentication tickets (behaviours 5 to 7).
//!
//! Only `sha256(token)` is stored, never the raw token. Expired entries are purged from a FIFO
//! queue on every `issue` and `redeem`.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use achilles_auth::SessionContext;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::clock::Clock;

type TicketHash = [u8; 32];

/// Which WebSocket endpoint and resource a ticket authorizes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TicketScope {
    /// The user-level gateway socket (`/v1/ws`).
    Gateway,
    /// A collaborative document socket for a single `asset_id`.
    Document { asset_id: Uuid },
}

/// Capacity and lifetime settings for [`TicketStore`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TicketSettings {
    pub ttl: Duration,
    pub per_session: usize,
    pub capacity: usize,
}

impl Default for TicketSettings {
    fn default() -> Self {
        Self {
            ttl: Duration::from_secs(30),
            // One session needs a ticket per live socket (32 documents, 10 gateway) plus retries;
            // at 32 the next ticket evicts the oldest live one, whose socket then fails auth.
            per_session: 64,
            capacity: 100_000,
        }
    }
}

/// Why issuing or redeeming a ticket failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TicketError {
    /// The ticket is unknown, expired, already redeemed, or from another origin.
    Invalid,
    /// The store is at `capacity` even after purging expired entries.
    Full,
}

struct Entry {
    session: SessionContext,
    origin_lower: String,
    scope: TicketScope,
    expires_at: SystemTime,
}

struct StoreState {
    tickets: HashMap<TicketHash, Entry>,
    by_session: HashMap<Uuid, VecDeque<TicketHash>>,
    fifo: VecDeque<(TicketHash, SystemTime)>,
}

/// In-memory store of single-use WebSocket authentication tickets.
pub struct TicketStore {
    clock: Arc<dyn Clock>,
    settings: TicketSettings,
    state: Mutex<StoreState>,
}

impl fmt::Debug for TicketStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TicketStore")
            .field("len", &self.len())
            .field("settings", &self.settings)
            .finish()
    }
}

impl TicketStore {
    /// Creates an empty ticket store using `clock` and `settings`.
    #[must_use]
    pub fn new(clock: Arc<dyn Clock>, settings: TicketSettings) -> Self {
        Self {
            clock,
            settings,
            state: Mutex::new(StoreState {
                tickets: HashMap::new(),
                by_session: HashMap::new(),
                fifo: VecDeque::new(),
            }),
        }
    }

    /// Stores `sha256(token)` for `session` and `origin` at [`TicketScope::Gateway`], returning its
    /// expiration instant.
    ///
    /// Evicts the oldest unexpired ticket for the same session if `per_session` is reached.
    ///
    /// # Errors
    ///
    /// Returns [`TicketError::Full`] if `capacity` is reached after purging expired tickets.
    pub fn issue(
        &self,
        token: &str,
        session: SessionContext,
        origin: &str,
    ) -> Result<SystemTime, TicketError> {
        self.issue_scoped(token, session, origin, TicketScope::Gateway)
    }

    /// Stores `sha256(token)` for `session`, `origin`, and `scope`, returning its expiration
    /// instant.
    ///
    /// Evicts the oldest unexpired ticket for the same session (across all scopes) if `per_session`
    /// is reached.
    ///
    /// # Errors
    ///
    /// Returns [`TicketError::Full`] if `capacity` is reached after purging expired tickets.
    pub fn issue_scoped(
        &self,
        token: &str,
        session: SessionContext,
        origin: &str,
        scope: TicketScope,
    ) -> Result<SystemTime, TicketError> {
        if self.settings.capacity == 0 || self.settings.per_session == 0 {
            return Err(TicketError::Full);
        }
        let now = self.clock.now();
        let expires_at = now + self.settings.ttl;
        let hash = hash_token(token);
        let origin_lower = origin.to_ascii_lowercase();

        let mut state = self.lock();
        purge_expired(&mut state, now);

        if let Some(existing) = state.tickets.remove(&hash) {
            remove_from_session(&mut state.by_session, existing.session.session_id, &hash);
        }

        let session_id = session.session_id;
        let StoreState {
            tickets,
            by_session,
            fifo,
        } = &mut *state;
        if let Some(session_queue) = by_session.get_mut(&session_id) {
            while session_queue.len() >= self.settings.per_session {
                let Some(oldest) = session_queue.pop_front() else {
                    break;
                };
                tickets.remove(&oldest);
            }
            if session_queue.is_empty() {
                by_session.remove(&session_id);
            }
        }

        if tickets.len() >= self.settings.capacity {
            return Err(TicketError::Full);
        }

        tickets.insert(
            hash,
            Entry {
                session,
                origin_lower,
                scope,
                expires_at,
            },
        );
        by_session.entry(session_id).or_default().push_back(hash);
        fifo.push_back((hash, expires_at));
        compact_fifo_if_needed(&mut state);
        Ok(expires_at)
    }

    /// Atomically consumes `token` at [`TicketScope::Gateway`] and checks its expiry and
    /// ASCII-lowercased `origin`.
    ///
    /// # Errors
    ///
    /// Returns [`TicketError::Invalid`] if the ticket does not exist, has expired, or was issued
    /// for another origin or scope. A mismatch still consumes the ticket.
    pub fn redeem(&self, token: &str, origin: &str) -> Result<SessionContext, TicketError> {
        self.redeem_scoped(token, origin, TicketScope::Gateway)
    }

    /// Atomically consumes `token` and checks its expiry, ASCII-lowercased `origin`, and `scope`.
    ///
    /// # Errors
    ///
    /// Returns [`TicketError::Invalid`] if the ticket does not exist, has expired, or was issued
    /// for another origin or scope. A mismatch still consumes the ticket.
    pub fn redeem_scoped(
        &self,
        token: &str,
        origin: &str,
        scope: TicketScope,
    ) -> Result<SessionContext, TicketError> {
        let now = self.clock.now();
        let hash = hash_token(token);
        let entry = {
            let mut state = self.lock();
            purge_expired(&mut state, now);
            let Some(entry) = state.tickets.remove(&hash) else {
                return Err(TicketError::Invalid);
            };
            remove_from_session(&mut state.by_session, entry.session.session_id, &hash);
            entry
        };

        if now >= entry.expires_at
            || !entry.origin_lower.eq_ignore_ascii_case(origin)
            || entry.scope != scope
        {
            return Err(TicketError::Invalid);
        }
        Ok(entry.session)
    }

    /// Number of currently stored tickets (before the next purge).
    #[must_use]
    pub fn len(&self) -> usize {
        self.lock().tickets.len()
    }

    /// Returns `true` if no tickets are currently stored.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn lock(&self) -> MutexGuard<'_, StoreState> {
        match self.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

fn hash_token(token: &str) -> TicketHash {
    Sha256::digest(token.as_bytes()).into()
}

fn purge_expired(state: &mut StoreState, now: SystemTime) {
    while let Some((_, expires_at)) = state.fifo.front() {
        if *expires_at > now {
            break;
        }
        if let Some((hash, popped_exp)) = state.fifo.pop_front()
            && state
                .tickets
                .get(&hash)
                .is_some_and(|entry| entry.expires_at == popped_exp)
            && let Some(removed) = state.tickets.remove(&hash)
        {
            remove_from_session(&mut state.by_session, removed.session.session_id, &hash);
        }
    }
}

fn remove_from_session(
    by_session: &mut HashMap<Uuid, VecDeque<TicketHash>>,
    session_id: Uuid,
    hash: &TicketHash,
) {
    if let Some(queue) = by_session.get_mut(&session_id) {
        queue.retain(|h| h != hash);
        if queue.is_empty() {
            by_session.remove(&session_id);
        }
    }
}

fn compact_fifo_if_needed(state: &mut StoreState) {
    let threshold = state.tickets.len().saturating_mul(2).max(1024);
    if state.fifo.len() > threshold {
        let tickets = &state.tickets;
        state.fifo.retain(|(hash, exp)| {
            tickets
                .get(hash)
                .is_some_and(|entry| entry.expires_at == *exp)
        });
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::time::UNIX_EPOCH;

    use achilles_auth::OrgRole;

    use super::*;

    struct ManualClock(Mutex<SystemTime>);

    impl ManualClock {
        fn new() -> Arc<Self> {
            Arc::new(Self(Mutex::new(
                UNIX_EPOCH + Duration::from_secs(1_800_000_000),
            )))
        }

        fn advance(&self, by: Duration) {
            *self.0.lock().unwrap() += by;
        }
    }

    impl Clock for ManualClock {
        fn now(&self) -> SystemTime {
            *self.0.lock().unwrap()
        }
    }

    fn session(n: u128) -> SessionContext {
        SessionContext {
            session_id: Uuid::from_u128(n),
            user_id: Uuid::from_u128(1_000 + n),
            org_id: Uuid::from_u128(2_000),
            org_role: OrgRole::Member,
        }
    }

    #[test]
    fn fifo_purge_drops_expired_entries_and_compacts_dead_slots() {
        let clock = ManualClock::new();
        let store = TicketStore::new(
            clock.clone(),
            TicketSettings {
                ttl: Duration::from_secs(10),
                per_session: 4,
                capacity: 100,
            },
        );
        for i in 0..2_000u128 {
            let token = format!("tok-{i}");
            store.issue(&token, session(1), "http://a.test").unwrap();
        }
        // Only the last `per_session` tickets are live; compaction keeps fifo bounded.
        assert_eq!(store.len(), 4);
        assert!(store.lock().fifo.len() <= 1024);

        clock.advance(Duration::from_secs(10));
        assert!(matches!(
            store.redeem("tok-1999", "http://a.test"),
            Err(TicketError::Invalid)
        ));
        assert!(store.is_empty());
    }

    #[test]
    fn per_session_eviction_does_not_trip_capacity_at_full_store() {
        let clock = ManualClock::new();
        let store = TicketStore::new(
            clock,
            TicketSettings {
                ttl: Duration::from_secs(30),
                per_session: 2,
                capacity: 2,
            },
        );
        store.issue("t1", session(1), "http://a.test").unwrap();
        store.issue("t2", session(1), "http://a.test").unwrap();
        // Evicting t1 frees a slot so t3 fits within capacity 2.
        store.issue("t3", session(1), "http://a.test").unwrap();
        assert_eq!(store.len(), 2);
        assert!(matches!(
            store.redeem("t1", "http://a.test"),
            Err(TicketError::Invalid)
        ));
        assert!(store.redeem("t2", "http://a.test").is_ok());
        assert!(store.redeem("t3", "http://a.test").is_ok());
    }

    #[test]
    fn scoped_ticket_reissue_overwrites_previous_scope_and_respects_ttl() {
        let clock = ManualClock::new();
        let store = TicketStore::new(
            clock.clone(),
            TicketSettings {
                ttl: Duration::from_secs(10),
                per_session: 4,
                capacity: 10,
            },
        );
        let doc_a = TicketScope::Document {
            asset_id: Uuid::from_u128(1),
        };
        let doc_b = TicketScope::Document {
            asset_id: Uuid::from_u128(2),
        };
        store
            .issue_scoped("tok", session(1), "http://a.test", doc_a)
            .unwrap();
        store
            .issue_scoped("tok", session(1), "http://a.test", doc_b)
            .unwrap();
        assert_eq!(store.len(), 1);
        assert_eq!(
            store.redeem_scoped("tok", "http://a.test", doc_b).unwrap(),
            session(1)
        );

        store
            .issue_scoped("tok-exp", session(1), "http://a.test", doc_a)
            .unwrap();
        clock.advance(Duration::from_secs(10));
        assert_eq!(
            store.redeem_scoped("tok-exp", "http://a.test", doc_a),
            Err(TicketError::Invalid)
        );
    }
}
