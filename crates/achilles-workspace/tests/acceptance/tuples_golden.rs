#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Golden Space tuple sets and their diffs (plan section 4 and 13.2). No database: this target
//! runs in `scripts/check.sh --part rust` without `TEST_DATABASE_URL`.
//! Written by the lead before the build; do not edit to make a test pass.

use achilles_perm::{
    ObjectRef, ObjectType, Relation, Subject, SubjectType, Tuple, TupleSubject, Userset,
};
use achilles_workspace::spaces::{
    DefaultAccess, SpaceMemberRole, SpaceMemberState, SpaceState, SpaceVisibility,
};
use achilles_workspace::tuples::{diff, space_tuples};
use uuid::Uuid;

const ORG: Uuid = Uuid::from_u128(0x0001);
const SPACE: Uuid = Uuid::from_u128(0x0010);
const TEAM: Uuid = Uuid::from_u128(0x0020);
const MANAGER: Uuid = Uuid::from_u128(0x0031);
const MEMBER: Uuid = Uuid::from_u128(0x0032);
const ORG_ADMIN_MEMBER: Uuid = Uuid::from_u128(0x0033);

fn object(kind: &str, id: Uuid) -> ObjectRef {
    ObjectRef::new(ObjectType::new(kind).unwrap(), id).unwrap()
}

fn relation(name: &str) -> Relation {
    Relation::new(name).unwrap()
}

/// `object#relation@<subject>` for a direct principal.
fn principal(object: ObjectRef, name: &str, user: Uuid) -> Tuple {
    Tuple {
        object,
        relation: relation(name),
        subject: TupleSubject::Subject(Subject::new(SubjectType::User, user).unwrap()),
    }
}

/// `object#relation@kind:id#userset` such as `space:S#member` or `team:T#lead`.
fn userset(on: ObjectRef, name: &str, kind: &str, id: Uuid, userset_relation: &str) -> Tuple {
    Tuple {
        object: on,
        relation: relation(name),
        subject: TupleSubject::Userset(Userset {
            object: object(kind, id),
            relation: relation(userset_relation),
        }),
    }
}

fn space_ref() -> ObjectRef {
    object("space", SPACE)
}

/// The chain every Space holds, plus the edit member userset when `edit` is set.
fn base(edit: bool) -> Vec<Tuple> {
    let s = space_ref();
    let mut tuples = vec![
        userset(s.clone(), "editor", "space", SPACE, "manager"),
        userset(s.clone(), "commenter", "space", SPACE, "editor"),
        userset(s.clone(), "viewer", "space", SPACE, "commenter"),
        userset(s.clone(), "viewer", "space", SPACE, "member"),
    ];
    if edit {
        tuples.push(userset(s, "editor", "space", SPACE, "member"));
    }
    tuples
}

fn member(user: Uuid, role: SpaceMemberRole, org_admin: bool) -> SpaceMemberState {
    SpaceMemberState {
        user_id: user,
        role,
        org_admin,
    }
}

fn state(
    visibility: SpaceVisibility,
    edit: bool,
    team_id: Option<Uuid>,
    members: Vec<SpaceMemberState>,
) -> SpaceState {
    SpaceState {
        org_id: ORG,
        space_id: SPACE,
        visibility,
        default_access: if edit {
            DefaultAccess::Edit
        } else {
            DefaultAccess::View
        },
        team_id,
        members,
    }
}

fn sorted(mut tuples: Vec<Tuple>) -> Vec<Tuple> {
    tuples.sort();
    tuples
}

/// The org managers every Space has: `org:O#admin` and `org:O#owner` are managers.
fn org_managers() -> Vec<Tuple> {
    vec![
        userset(space_ref(), "manager", "org", ORG, "admin"),
        userset(space_ref(), "manager", "org", ORG, "owner"),
    ]
}

#[test]
fn company_view_is_the_chain_with_the_org_member_source_and_org_managers() {
    let mut expected = base(false);
    expected.push(userset(space_ref(), "member", "org", ORG, "member"));
    expected.extend(org_managers());
    let actual = space_tuples(&state(SpaceVisibility::Company, false, None, Vec::new()));
    assert_eq!(sorted(actual), sorted(expected));
}

#[test]
fn company_edit_adds_the_member_editor_userset() {
    let mut expected = base(true);
    expected.push(userset(space_ref(), "member", "org", ORG, "member"));
    expected.extend(org_managers());
    let actual = space_tuples(&state(SpaceVisibility::Company, true, None, Vec::new()));
    assert_eq!(sorted(actual), sorted(expected));
}

#[test]
fn team_space_with_a_team_takes_the_team_member_and_the_lead() {
    let mut expected = base(false);
    expected.push(userset(space_ref(), "member", "team", TEAM, "member"));
    expected.push(userset(space_ref(), "manager", "team", TEAM, "lead"));
    expected.extend(org_managers());
    let actual = space_tuples(&state(SpaceVisibility::Team, false, Some(TEAM), Vec::new()));
    assert_eq!(sorted(actual), sorted(expected));
}

#[test]
fn team_space_without_a_team_keeps_only_the_org_managers() {
    let expected = {
        let mut tuples = base(false);
        tuples.extend(org_managers());
        tuples
    };
    let actual = space_tuples(&state(SpaceVisibility::Team, false, None, Vec::new()));
    assert_eq!(sorted(actual), sorted(expected));
}

#[test]
fn private_space_takes_member_rows_and_org_admin_member_managers() {
    let mut expected = base(false);
    expected.push(principal(space_ref(), "manager", MANAGER));
    expected.push(principal(space_ref(), "member", MEMBER));
    expected.push(principal(space_ref(), "member", ORG_ADMIN_MEMBER));
    expected.push(principal(space_ref(), "manager", ORG_ADMIN_MEMBER));
    let members = vec![
        member(MANAGER, SpaceMemberRole::Manager, false),
        member(MEMBER, SpaceMemberRole::Member, false),
        member(ORG_ADMIN_MEMBER, SpaceMemberRole::Member, true),
    ];
    let actual = space_tuples(&state(SpaceVisibility::Private, false, None, members));
    assert_eq!(sorted(actual), sorted(expected));
}

#[test]
fn diff_company_to_team_writes_the_team_sources_and_deletes_the_org_member() {
    let old = space_tuples(&state(SpaceVisibility::Company, false, None, Vec::new()));
    let new = space_tuples(&state(SpaceVisibility::Team, false, Some(TEAM), Vec::new()));
    let (write, delete) = diff(&old, &new);
    assert_eq!(
        sorted(write),
        sorted(vec![
            userset(space_ref(), "member", "team", TEAM, "member"),
            userset(space_ref(), "manager", "team", TEAM, "lead"),
        ])
    );
    assert_eq!(
        sorted(delete),
        sorted(vec![userset(space_ref(), "member", "org", ORG, "member")])
    );
}

#[test]
fn diff_team_to_private_swaps_team_tuples_for_member_rows() {
    let old = space_tuples(&state(SpaceVisibility::Team, false, Some(TEAM), Vec::new()));
    let members = vec![
        member(MANAGER, SpaceMemberRole::Manager, false),
        member(MEMBER, SpaceMemberRole::Member, false),
    ];
    let new = space_tuples(&state(SpaceVisibility::Private, false, None, members));
    let (write, delete) = diff(&old, &new);
    assert_eq!(
        sorted(write),
        sorted(vec![
            principal(space_ref(), "manager", MANAGER),
            principal(space_ref(), "member", MEMBER),
        ])
    );
    assert_eq!(
        sorted(delete),
        sorted(vec![
            userset(space_ref(), "member", "team", TEAM, "member"),
            userset(space_ref(), "manager", "team", TEAM, "lead"),
            userset(space_ref(), "manager", "org", ORG, "admin"),
            userset(space_ref(), "manager", "org", ORG, "owner"),
        ])
    );
}

#[test]
fn diff_private_to_company_edit_deletes_every_private_row_tuple() {
    let members = vec![
        member(MANAGER, SpaceMemberRole::Manager, false),
        member(ORG_ADMIN_MEMBER, SpaceMemberRole::Member, true),
    ];
    let old = space_tuples(&state(SpaceVisibility::Private, false, None, members));
    let new = space_tuples(&state(SpaceVisibility::Company, true, None, Vec::new()));
    let (write, delete) = diff(&old, &new);
    assert_eq!(
        sorted(write),
        sorted({
            let mut tuples = vec![
                userset(space_ref(), "editor", "space", SPACE, "member"),
                userset(space_ref(), "member", "org", ORG, "member"),
            ];
            tuples.extend(org_managers());
            tuples
        })
    );
    assert_eq!(
        sorted(delete),
        sorted(vec![
            principal(space_ref(), "manager", MANAGER),
            principal(space_ref(), "member", ORG_ADMIN_MEMBER),
            principal(space_ref(), "manager", ORG_ADMIN_MEMBER),
        ])
    );
}
