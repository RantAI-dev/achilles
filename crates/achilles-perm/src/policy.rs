//! The shared policy layer: every service and writer asks it before it touches a store, so the
//! guest rules cannot be bypassed. Private to this crate on purpose; no raw store is public.
//!
//! ## The Workspace permission model (W4-2a)
//!
//! The evaluator does not hardcode relation implications (`relations_do_not_imply_each_other`
//! holds). Instead, callers write explicit ladder usersets or explicit direct relation sets, and
//! a Space write rewrites its whole set through one diff (`achilles_workspace::tuples`).
//!
//! ### Spaces
//!
//! Every Space holds the ladder `space#editor@space#manager`,
//! `space#commenter@space#editor`, `space#viewer@space#commenter` and
//! `space#viewer@space#member`, plus `space#editor@space#member` only when the Space's
//! `default_access` is `edit`. Explicit managers are `space#manager@user:U`, one per member row
//! with role `manager`, in every visibility. The member source and the implicit managers depend
//! on visibility:
//!
//! | visibility | member source | implicit managers |
//! |---|---|---|
//! | `company` | `space#member@org#member` | `space#manager@org#admin`, `@org#owner` |
//! | `team`, with a team | `space#member@team:T#member` | `space#manager@team:T#lead`, `@org#admin`, `@org#owner` |
//! | `team`, no team | none | `space#manager@org#admin`, `@org#owner` |
//! | `private` | `space#member@user:U` per `member` row | `space#manager@user:U` per `member` row whose org role was owner or admin |
//!
//! A `team` Space without a team is what a team delete leaves behind: org admins and explicit
//! managers still manage it. A private Space has no org admin bypass; an org owner or admin
//! listed as a private `member` also becomes a manager, because the spec says so.
//!
//! ### Assets
//!
//! Assets have no ladder usersets; the owner gets an explicit relation set that depends on
//! location, because guests never expand usersets and a guest owner would be locked out by a
//! userset. An asset in My Drive (no `parent` tuple, so no org admin bypass by construction)
//! gives its owner `owner`, `editor`, `commenter` and `viewer`. An asset in a Space gives its
//! owner `owner`, `commenter` and `viewer` plus `asset#parent@space:S`; editing comes from the
//! Space, whose viewers, commenters and editors inherit through `parent` (manager, member and
//! owner do not). A direct grant to a `user` or `guest` writes the explicit set for the granted
//! role (`editor`: editor, commenter, viewer; `commenter`: commenter, viewer; `viewer`: viewer).
//! A grant to a `group` or `team` (W4-2b) writes the same set as usersets, one
//! `asset#<rel>@group:G#member` (or `@team:T#member`) per relation, which guests never expand.
//!
//! ### Guests
//!
//! A guest is never `org#member` or `team#member`, so company and team Spaces never reach one.
//! A guest sees an asset only as owner or through a direct grant, and a Space only through a
//! direct Space grant, which W4-2a never creates. Guests never expand usersets and never seed
//! from or traverse through `org`, `team` or `group`; on those object types a guest is denied
//! without consulting the store (see [`ReadPath`]).
//!
//! ### Depth budget (`MAX_DEPTH = 16`)
//!
//! Viewing a Space asset as a team member takes 4 edges: `user` -> `team#member` (1) ->
//! `space#member` (2) -> `space#viewer` (3) -> `asset#viewer` via `parent` (4). Managing it as
//! the team lead takes 6: `team#lead` -> `space#manager` -> `space#editor` ->
//! `space#commenter` -> `space#viewer` -> `asset#viewer`.

use crate::error::PermError;
use crate::types::{ObjectType, Relation, Subject, Tuple, TupleSubject};

/// Relations that propagate across `parent` edges (`C#parent@P`). All other relations (`owner`,
/// `parent`, `manager`, `member`, `lead`, `admin`, `host`, `participant`, etc.) fail closed.
pub(crate) const INHERITED_RELATIONS: &[&str] = &["viewer", "commenter", "editor"];

/// Space relations whose holders can read the Space's assets: `viewer` directly, `commenter`
/// and `editor` through the Space ladder, and `member`/`manager` through it as well. One list,
/// shared by the policy checks and by whoever must name the people of a Space.
pub const SPACE_READ_RELATIONS: &[&str] = &["viewer", "commenter", "editor", "manager", "member"];

/// Maximum graph edge depth (direct principal grants sit at depth 0).
pub(crate) const MAX_DEPTH: usize = 16;

/// `MAX_DEPTH` as `i32` for PostgreSQL parameter binding.
pub(crate) const MAX_DEPTH_I32: i32 = 16;

/// Returns `true` iff `relation` propagates across `parent` edges.
pub(crate) fn is_inherited(relation: &Relation) -> bool {
    INHERITED_RELATIONS.contains(&relation.as_str())
}

/// What a read may ask the store for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ReadPath {
    /// Denied without consulting the store: a guest on an `org`, `team`, or `group`, so a row
    /// inserted by hand past the database CHECK still grants nothing.
    Deny,
    /// Direct principal tuples plus `parent` edges for [`INHERITED_RELATIONS`] only: a guest on
    /// any other object type. Never expands usersets, and never seeds from or traverses through
    /// `org`, `team`, or `group`.
    DirectAndParent,
    /// Direct tuples plus recursive usersets and recursive `parent` edges for
    /// [`INHERITED_RELATIONS`]: every non-guest subject (`user`, `bot`, `agent`).
    Recursive,
}

/// Decides how `subject` may be evaluated against objects of `object_type`, before any store
/// lookup.
pub(crate) fn read_path(subject: &Subject, object_type: &ObjectType) -> ReadPath {
    if subject.is_guest() {
        if is_org_team_or_group(object_type.as_str()) {
            ReadPath::Deny
        } else {
            ReadPath::DirectAndParent
        }
    } else {
        ReadPath::Recursive
    }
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

pub(crate) fn is_org_team_or_group(object_type: &str) -> bool {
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
        for of_type in ["doc", "channel", "space", "asset"] {
            let path = read_path(&guest(20), &ObjectType::new(of_type).unwrap());
            assert_eq!(path, ReadPath::DirectAndParent, "guest on {of_type}");
        }
        for kind in [SubjectType::User, SubjectType::Bot, SubjectType::Agent] {
            for of_type in ["org", "team", "group", "doc", "space", "asset"] {
                let path = read_path(&subject(kind, 1), &ObjectType::new(of_type).unwrap());
                assert_eq!(path, ReadPath::Recursive, "{kind:?} on {of_type}");
            }
        }
    }

    #[test]
    fn a_guest_never_takes_the_recursive_userset_path() {
        for of_type in ["org", "team", "group", "doc", "channel", "space", "asset"] {
            let path = read_path(&guest(20), &ObjectType::new(of_type).unwrap());
            assert_ne!(path, ReadPath::Recursive, "guest on {of_type}");
        }
    }

    #[test]
    fn inherited_relations_are_exact_allowlist() {
        for rel_name in ["viewer", "commenter", "editor"] {
            assert!(
                is_inherited(&Relation::new(rel_name).unwrap()),
                "{rel_name} should be inherited"
            );
        }
        for rel_name in [
            "owner",
            "parent",
            "manager",
            "member",
            "lead",
            "admin",
            "host",
            "participant",
            "folder",
        ] {
            assert!(
                !is_inherited(&Relation::new(rel_name).unwrap()),
                "{rel_name} must not be inherited"
            );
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
