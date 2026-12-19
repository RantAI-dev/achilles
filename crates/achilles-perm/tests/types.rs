#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Input validation and error mapping, without a database.
//! Written by the lead before the build; do not edit to make a test pass.

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_perm::{ObjectRef, ObjectType, OrgId, PermError, Relation, Subject, SubjectType};
use uuid::Uuid;

fn some_id() -> Uuid {
    Uuid::from_u128(42)
}

#[test]
fn nil_ids_are_rejected() {
    assert!(matches!(
        OrgId::new(Uuid::nil()),
        Err(PermError::InvalidInput(_))
    ));
    for kind in SubjectType::ALL {
        assert!(matches!(
            Subject::new(kind, Uuid::nil()),
            Err(PermError::InvalidInput(_))
        ));
    }
    let doc = ObjectType::new("doc").unwrap();
    assert!(matches!(
        ObjectRef::new(doc, Uuid::nil()),
        Err(PermError::InvalidInput(_))
    ));
    assert!(OrgId::new(some_id()).is_ok());
    assert!(Subject::new(SubjectType::Guest, some_id()).is_ok());
}

#[test]
fn names_follow_the_pattern() {
    let longest = format!("a{}", "b".repeat(62));
    let too_long = format!("a{}", "b".repeat(63));
    for good in [
        "doc",
        "calendar_event",
        "a",
        "x9",
        "team2_member",
        longest.as_str(),
    ] {
        assert!(ObjectType::new(good).is_ok(), "{good}");
        assert!(Relation::new(good).is_ok(), "{good}");
    }
    for bad in [
        "",
        "Doc",
        "DOC",
        "9doc",
        "_doc",
        "doc-x",
        "space:1",
        "doc#member",
        "doc ",
        "dóc",
        too_long.as_str(),
    ] {
        assert!(
            matches!(ObjectType::new(bad), Err(PermError::InvalidInput(_))),
            "{bad:?}"
        );
        assert!(
            matches!(Relation::new(bad), Err(PermError::InvalidInput(_))),
            "{bad:?}"
        );
    }
}

#[test]
fn an_object_type_cannot_be_a_subject_type() {
    for kind in SubjectType::ALL {
        assert!(
            matches!(
                ObjectType::new(kind.as_str()),
                Err(PermError::InvalidInput(_))
            ),
            "{kind:?}"
        );
        assert!(
            Relation::new(kind.as_str()).is_ok(),
            "{kind:?} is a valid relation name"
        );
    }
}

#[test]
fn subject_types_have_stable_names() {
    let names: Vec<&str> = SubjectType::ALL.iter().map(|k| k.as_str()).collect();
    assert_eq!(names, ["user", "guest", "bot", "agent"]);
}

#[test]
fn errors_map_to_registry_codes_without_leaking_storage_text() {
    let secret =
        "connection to 10.0.0.5:5432 failed: password authentication failed for user achilles";
    let storage = ApiError::from(PermError::Storage {
        cause: secret.to_owned(),
        retry: achilles_core::error::RetryClass::Refused,
    });
    assert_eq!(storage.code(), ErrorCode::Internal);
    let retryable = ApiError::from(PermError::Storage {
        cause: secret.to_owned(),
        retry: achilles_core::error::RetryClass::Retryable,
    });
    assert_eq!(
        retryable.code(),
        ErrorCode::Unavailable,
        "a retryable storage failure answers 503, not 500"
    );
    assert_eq!(
        retryable.retry_after(),
        Some(5),
        "a retryable storage failure carries Retry-After: 5 from the flag"
    );
    assert!(
        !retryable.public_message().contains("10.0.0.5"),
        "{}",
        retryable.public_message()
    );
    let lock_timeout = ApiError::from(PermError::Storage {
        cause: "error returned from database: canceling statement due to lock timeout".to_owned(),
        retry: achilles_core::error::RetryClass::Retryable,
    });
    assert_eq!(lock_timeout.code(), ErrorCode::Unavailable);
    assert_eq!(
        lock_timeout.retry_after(),
        Some(5),
        "a lock timeout keeps its Retry-After: 5"
    );
    assert!(
        !storage.public_message().contains("10.0.0.5"),
        "{}",
        storage.public_message()
    );
    assert!(
        !storage.public_message().contains("password"),
        "{}",
        storage.public_message()
    );

    assert_eq!(
        ApiError::from(PermError::Denied).code(),
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        ApiError::from(PermError::GuestNotAllowed).code(),
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        ApiError::from(PermError::InvalidInput("relation must match")).code(),
        ErrorCode::InvalidRequest
    );
}
