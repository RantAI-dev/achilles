#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W1-6 socket tickets (plan behaviours 5 to 7). Written by the lead before the
//! build; do not edit to make them pass.

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_auth::{OrgRole, SessionContext};
use achilles_realtime::clock::Clock;
use achilles_realtime::ticket::{TicketError, TicketSettings, TicketStore};
use uuid::Uuid;

const WEB: &str = "http://web.allowed.test";
const OTHER: &str = "http://cors.allowed.test";

struct ManualClock(Mutex<SystemTime>);

impl ManualClock {
    fn new() -> Arc<Self> {
        Arc::new(Self(Mutex::new(
            UNIX_EPOCH + Duration::from_secs(1_800_000_000),
        )))
    }
    fn advance(&self, by: Duration) {
        let mut now = self.0.lock().unwrap();
        *now += by;
    }
}

impl Clock for ManualClock {
    fn now(&self) -> SystemTime {
        *self.0.lock().unwrap()
    }
}

fn settings() -> TicketSettings {
    TicketSettings {
        ttl: Duration::from_secs(30),
        per_session: 8,
        capacity: 100_000,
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

fn store(clock: &Arc<ManualClock>, settings: TicketSettings) -> TicketStore {
    TicketStore::new(clock.clone(), settings)
}

#[test]
fn a_ticket_redeems_once_with_its_session_and_expires_30_s_after_issue() {
    let clock = ManualClock::new();
    let tickets = store(&clock, settings());
    let token = achilles_auth::new_token();
    let expires = tickets.issue(&token, session(1), WEB).unwrap();
    assert_eq!(expires, clock.now() + Duration::from_secs(30));
    let redeemed = tickets.redeem(&token, WEB).unwrap();
    assert_eq!(redeemed, session(1));
    assert!(matches!(
        tickets.redeem(&token, WEB),
        Err(TicketError::Invalid)
    ));
}

#[test]
fn the_ttl_boundary_is_exclusive() {
    let clock = ManualClock::new();
    let tickets = store(&clock, settings());
    let early = achilles_auth::new_token();
    let late = achilles_auth::new_token();
    tickets.issue(&early, session(1), WEB).unwrap();
    tickets.issue(&late, session(1), WEB).unwrap();
    clock.advance(Duration::from_millis(29_999));
    assert!(tickets.redeem(&early, WEB).is_ok(), "29.999 s is in time");
    clock.advance(Duration::from_millis(1));
    assert!(
        matches!(tickets.redeem(&late, WEB), Err(TicketError::Invalid)),
        "at exactly 30 s the ticket has expired"
    );
}

#[test]
fn the_origin_must_match_ignoring_ascii_case_and_a_mismatch_consumes_the_ticket() {
    let clock = ManualClock::new();
    let tickets = store(&clock, settings());
    let token = achilles_auth::new_token();
    tickets.issue(&token, session(1), WEB).unwrap();
    assert!(matches!(
        tickets.redeem(&token, OTHER),
        Err(TicketError::Invalid)
    ));
    assert!(matches!(
        tickets.redeem(&token, WEB),
        Err(TicketError::Invalid)
    ));

    let upper = achilles_auth::new_token();
    tickets
        .issue(&upper, session(1), &WEB.to_ascii_uppercase())
        .unwrap();
    assert!(tickets.redeem(&upper, WEB).is_ok());
}

#[test]
fn unknown_and_malformed_tokens_are_invalid() {
    let clock = ManualClock::new();
    let tickets = store(&clock, settings());
    for token in ["", "short", &"A".repeat(43), &achilles_auth::new_token()] {
        assert!(
            matches!(tickets.redeem(token, WEB), Err(TicketError::Invalid)),
            "{token:?}"
        );
    }
}

#[test]
fn a_ninth_ticket_evicts_the_sessions_oldest() {
    let clock = ManualClock::new();
    let tickets = store(&clock, settings());
    let issued: Vec<String> = (0..9)
        .map(|_| {
            let token = achilles_auth::new_token();
            tickets.issue(&token, session(1), WEB).unwrap();
            token
        })
        .collect();
    let other = achilles_auth::new_token();
    tickets.issue(&other, session(2), WEB).unwrap();
    assert_eq!(tickets.len(), 9);
    assert!(matches!(
        tickets.redeem(&issued[0], WEB),
        Err(TicketError::Invalid)
    ));
    for token in &issued[1..] {
        assert!(tickets.redeem(token, WEB).is_ok());
    }
    assert!(
        tickets.redeem(&other, WEB).is_ok(),
        "another session keeps its ticket"
    );
}

#[test]
fn a_full_store_refuses_until_entries_expire() {
    let clock = ManualClock::new();
    let tickets = store(
        &clock,
        TicketSettings {
            ttl: Duration::from_secs(30),
            per_session: 8,
            capacity: 3,
        },
    );
    for n in 0..3 {
        tickets
            .issue(&achilles_auth::new_token(), session(n), WEB)
            .unwrap();
    }
    assert!(matches!(
        tickets.issue(&achilles_auth::new_token(), session(9), WEB),
        Err(TicketError::Full)
    ));
    clock.advance(Duration::from_secs(30));
    tickets
        .issue(&achilles_auth::new_token(), session(9), WEB)
        .unwrap();
    assert_eq!(tickets.len(), 1, "expired entries were purged on issue");
}

#[test]
fn expired_entries_are_purged_on_redeem() {
    let clock = ManualClock::new();
    let tickets = store(&clock, settings());
    for n in 0..5 {
        tickets
            .issue(&achilles_auth::new_token(), session(n), WEB)
            .unwrap();
    }
    clock.advance(Duration::from_secs(31));
    let _ = tickets.redeem(&achilles_auth::new_token(), WEB);
    assert_eq!(tickets.len(), 0);
}

#[test]
fn concurrent_redeems_of_one_ticket_succeed_exactly_once() {
    let clock = ManualClock::new();
    let tickets = Arc::new(store(&clock, settings()));
    for _ in 0..50 {
        let token = achilles_auth::new_token();
        tickets.issue(&token, session(1), WEB).unwrap();
        let wins: usize = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..8)
                .map(|_| {
                    let tickets = tickets.clone();
                    let token = token.clone();
                    scope.spawn(move || usize::from(tickets.redeem(&token, WEB).is_ok()))
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).sum()
        });
        assert_eq!(wins, 1);
    }
}

#[test]
fn the_store_never_holds_the_token_itself() {
    // Debug output is the only view of the internals a test has; it must not contain the secret.
    let clock = ManualClock::new();
    let tickets = store(&clock, settings());
    let token = achilles_auth::new_token();
    tickets.issue(&token, session(1), WEB).unwrap();
    assert!(!format!("{tickets:?}").contains(&token));
}
