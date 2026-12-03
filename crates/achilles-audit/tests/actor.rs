#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Actor validity, without a database.
//! Written by the lead before the build; do not edit to make a test pass.

use achilles_audit::{Actor, ActorType, AuditError, Outcome};
use uuid::Uuid;

#[test]
fn actors_are_valid_by_construction() {
    let system = Actor::system();
    assert_eq!((system.kind(), system.id()), (ActorType::System, None));
    assert!(matches!(
        Actor::new(ActorType::System, Uuid::from_u128(1)),
        Err(AuditError::InvalidInput(_))
    ));
    for kind in [
        ActorType::User,
        ActorType::Guest,
        ActorType::Bot,
        ActorType::Agent,
    ] {
        assert!(
            matches!(
                Actor::new(kind, Uuid::nil()),
                Err(AuditError::InvalidInput(_))
            ),
            "{kind:?}"
        );
        let actor = Actor::new(kind, Uuid::from_u128(1)).unwrap();
        assert_eq!(actor.id(), Some(Uuid::from_u128(1)));
    }
}

#[test]
fn stored_names_are_stable() {
    let kinds = [
        ActorType::User,
        ActorType::Guest,
        ActorType::Bot,
        ActorType::Agent,
        ActorType::System,
    ];
    let names: Vec<&str> = kinds.iter().map(|k| k.as_str()).collect();
    assert_eq!(names, ["user", "guest", "bot", "agent", "system"]);
    let outcomes = [
        Outcome::Succeeded,
        Outcome::Denied,
        Outcome::Blocked,
        Outcome::Failed,
    ];
    let names: Vec<&str> = outcomes.iter().map(|o| o.as_str()).collect();
    assert_eq!(names, ["succeeded", "denied", "blocked", "failed"]);
}
