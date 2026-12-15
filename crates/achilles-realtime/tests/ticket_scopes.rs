#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W4-8 ticket scopes (plan behaviours 13 and 14). Written by the lead before
//! the build; do not edit to make them pass.

use std::sync::Arc;

use achilles_auth::{OrgRole, SessionContext};
use achilles_realtime::clock::SystemClock;
use achilles_realtime::ticket::{TicketError, TicketScope, TicketSettings, TicketStore};
use uuid::Uuid;

const WEB: &str = "http://web.allowed.test";

fn session() -> SessionContext {
    SessionContext {
        session_id: Uuid::now_v7(),
        user_id: Uuid::now_v7(),
        org_id: Uuid::now_v7(),
        org_role: OrgRole::Member,
    }
}

fn store() -> TicketStore {
    TicketStore::new(Arc::new(SystemClock), TicketSettings::default())
}

// Behaviour 13.
#[test]
fn thirteen_a_ticket_redeems_only_at_its_own_scope() {
    let tickets = store();
    let me = session();
    let a = TicketScope::Document {
        asset_id: Uuid::now_v7(),
    };
    let b = TicketScope::Document {
        asset_id: Uuid::now_v7(),
    };
    for scope in [TicketScope::Gateway, a, b] {
        let token = achilles_auth::new_token();
        tickets
            .issue_scoped(&token, me.clone(), WEB, scope)
            .unwrap();
        assert_eq!(tickets.redeem_scoped(&token, WEB, scope).unwrap(), me);
    }
}

// Behaviour 13, wrong scope.
#[test]
fn thirteen_a_wrong_scope_is_invalid_and_burns_the_ticket() {
    let tickets = store();
    let me = session();
    let a = TicketScope::Document {
        asset_id: Uuid::now_v7(),
    };
    let b = TicketScope::Document {
        asset_id: Uuid::now_v7(),
    };
    let cases = [(a, b), (a, TicketScope::Gateway), (TicketScope::Gateway, a)];
    for (issued, tried) in cases {
        let token = achilles_auth::new_token();
        tickets
            .issue_scoped(&token, me.clone(), WEB, issued)
            .unwrap();
        assert_eq!(
            tickets.redeem_scoped(&token, WEB, tried),
            Err(TicketError::Invalid),
            "{issued:?} redeemed at {tried:?}"
        );
        assert_eq!(
            tickets.redeem_scoped(&token, WEB, issued),
            Err(TicketError::Invalid),
            "a retry at the right scope after a wrong one"
        );
    }
}

// Behaviour 13, the unscoped calls are the gateway scope.
#[test]
fn thirteen_issue_and_redeem_mean_the_gateway_scope() {
    let tickets = store();
    let me = session();
    let doc = TicketScope::Document {
        asset_id: Uuid::now_v7(),
    };

    let plain = achilles_auth::new_token();
    tickets.issue(&plain, me.clone(), WEB).unwrap();
    assert_eq!(
        tickets
            .redeem_scoped(&plain, WEB, TicketScope::Gateway)
            .unwrap(),
        me
    );

    let scoped = achilles_auth::new_token();
    tickets
        .issue_scoped(&scoped, me.clone(), WEB, TicketScope::Gateway)
        .unwrap();
    assert_eq!(tickets.redeem(&scoped, WEB).unwrap(), me);

    let for_doc = achilles_auth::new_token();
    tickets
        .issue_scoped(&for_doc, me.clone(), WEB, doc)
        .unwrap();
    assert_eq!(tickets.redeem(&for_doc, WEB), Err(TicketError::Invalid));
}

// Behaviour 14.
#[test]
fn fourteen_one_session_has_room_for_32_tickets_across_scopes() {
    assert_eq!(TicketSettings::default().per_session, 32);
    let tickets = store();
    let me = session();
    let mut issued = Vec::new();
    for n in 0..33u32 {
        let scope = if n % 2 == 0 {
            TicketScope::Gateway
        } else {
            TicketScope::Document {
                asset_id: Uuid::from_u128(u128::from(n)),
            }
        };
        let token = achilles_auth::new_token();
        tickets
            .issue_scoped(&token, me.clone(), WEB, scope)
            .unwrap();
        issued.push((token, scope));
    }
    let (oldest, oldest_scope) = &issued[0];
    assert_eq!(
        tickets.redeem_scoped(oldest, WEB, *oldest_scope),
        Err(TicketError::Invalid),
        "the 33rd ticket evicts the oldest"
    );
    for (token, scope) in &issued[1..] {
        assert_eq!(tickets.redeem_scoped(token, WEB, *scope).unwrap(), me);
    }
}
