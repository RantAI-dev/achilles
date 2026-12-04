//! The shared policy layer: every service and writer asks it before it touches a store, so the
//! guest rules cannot be bypassed. Private to this crate on purpose; no raw store is public.

use crate::error::PermError;
use crate::types::{ObjectType, Subject, Tuple, TupleSubject};

/// What a read may ask the store for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ReadPath {
    /// Denied without consulting the store: a guest on an `org`, `team`, or `group`, so a row
    /// inserted by hand past the database CHECK still grants nothing.
    Deny,
    /// Direct tuples only: a guest on any other object type.
    DirectOnly,
    /// Direct tuples plus one userset hop: every non-guest subject.
    DirectAndOneHop,
}

/// Decides how `subject` may be evaluated against objects of `object_type`, before any store
/// lookup.
pub(crate) fn read_path(subject: &Subject, object_type: &ObjectType) -> ReadPath {
    if subject.is_guest() {
        if is_org_team_or_group(object_type.as_str()) {
            ReadPath::Deny
        } else {
            ReadPath::DirectOnly
        }
    } else {
        ReadPath::DirectAndOneHop
    }
}

/// Whether the one userset hop may be used on this read.
pub(crate) fn hop_allowed(path: ReadPath) -> bool {
    matches!(path, ReadPath::DirectAndOneHop)
}

/// The write guard: a guest principal is never granted a relation on an `org`, `team`, or `group`.
/// Userset and object subjects are allowed, so a team or group can still reach its members through
/// a set.
pub(crate) fn check_batch(tuples: &[Tuple]) -> Result<(), PermError> {
    for tuple in tuples {
        let guest_principal = match &tuple.subject {
            TupleSubject::Subject(subject) => subject.is_guest(),
            TupleSubject::Userset(_) | TupleSubject::Object(_) => false,
        };
        if guest_principal && is_org_team_or_group(tuple.object.object_type().as_str()) {
            return Err(PermError::GuestNotAllowed);
        }
    }
    Ok(())
}

fn is_org_team_or_group(object_type: &str) -> bool {
    matches!(object_type, "org" | "team" | "group")
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use super::*;
    use crate::types::{ObjectRef, Relation, SubjectType};
    use uuid::Uuid;

    fn subject(kind: SubjectType, n: u128) -> Subject {
        Subject::new(kind, Uuid::from_u128(n)).expect("subject id")
    }

    fn guest(n: u128) -> Subject {
        subject(SubjectType::Guest, n)
    }

    fn obj(name: &str, n: u128) -> ObjectRef {
        let object_type = ObjectType::new(name).expect("object type name");
        ObjectRef::new(object_type, Uuid::from_u128(n)).expect("object id")
    }

    fn grant(object: &ObjectRef, relation: &str, subject: Subject) -> Tuple {
        Tuple {
            object: object.clone(),
            relation: Relation::new(relation).expect("relation name"),
            subject: TupleSubject::Subject(subject),
        }
    }

    #[test]
    fn a_guest_on_org_team_or_group_is_denied_without_consulting_the_store() {
        for of_type in ["org", "team", "group"] {
            let path = read_path(&guest(20), &ObjectType::new(of_type).unwrap());
            assert_eq!(path, ReadPath::Deny, "guest on {of_type}");
        }
        for of_type in ["doc", "channel"] {
            let path = read_path(&guest(20), &ObjectType::new(of_type).unwrap());
            assert_eq!(path, ReadPath::DirectOnly, "guest on {of_type}");
        }
        for kind in [SubjectType::User, SubjectType::Bot, SubjectType::Agent] {
            for of_type in ["org", "team", "group", "doc"] {
                let path = read_path(&subject(kind, 1), &ObjectType::new(of_type).unwrap());
                assert_eq!(path, ReadPath::DirectAndOneHop, "{kind:?} on {of_type}");
            }
        }
    }

    #[test]
    fn a_guest_never_takes_the_userset_path() {
        for of_type in ["org", "team", "group", "doc", "channel"] {
            let path = read_path(&guest(20), &ObjectType::new(of_type).unwrap());
            assert!(!hop_allowed(path), "guest on {of_type}");
        }
    }

    #[test]
    fn the_write_guard_rejects_only_a_guest_principal_on_org_team_or_group() {
        let doc = obj("doc", 1);
        for target in [obj("org", 5), obj("team", 6), obj("group", 7)] {
            let batch = [
                grant(&doc, "viewer", subject(SubjectType::User, 10)),
                grant(&target, "member", guest(20)),
            ];
            assert!(
                matches!(check_batch(&batch), Err(PermError::GuestNotAllowed)),
                "guest principal on {}",
                target.object_type().as_str()
            );
        }
        // A guest principal on another type, and non-principal subjects on a team or group, are allowed.
        assert!(check_batch(&[grant(&doc, "viewer", guest(20))]).is_ok());
        assert!(
            check_batch(&[grant(
                &obj("group", 7),
                "member",
                subject(SubjectType::User, 10)
            )])
            .is_ok()
        );
        let team = obj("team", 6);
        assert!(
            check_batch(&[Tuple {
                object: team.clone(),
                relation: Relation::new("member").unwrap(),
                subject: TupleSubject::Userset(crate::types::Userset {
                    object: obj("group", 7),
                    relation: Relation::new("member").unwrap(),
                }),
            }])
            .is_ok()
        );
        assert!(
            check_batch(&[Tuple {
                object: team,
                relation: Relation::new("parent").unwrap(),
                subject: TupleSubject::Object(obj("org", 5)),
            }])
            .is_ok()
        );
    }
}
