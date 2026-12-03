//! The flat-evaluator and guest-isolation contract, run against every `PermissionService`.
//! `tests/memory.rs` runs it on `MemoryPermissionService`, `tests/postgres.rs` on
//! `PgPermissionService`. W3's evaluator must pass the same suite, except where W3 deliberately
//! widens the flat rules (two hops, parent tuples), which the owner decides then.
//! Written by the lead before the build; do not edit to make a test pass.

use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermError, PermissionService, Relation, Subject, SubjectType,
    Tuple, TupleSubject, Userset, require,
};
use uuid::Uuid;

/// What a test needs from an implementation: the service and a way to change its tuples.
pub trait Harness {
    fn service(&self) -> &dyn PermissionService;
    async fn write(&self, org: OrgId, tuples: &[Tuple]) -> Result<(), PermError>;
    async fn delete(&self, org: OrgId, tuples: &[Tuple]) -> Result<(), PermError>;
}

/// Generates one `#[tokio::test]` per suite function, each with a new harness from `$make`.
#[macro_export]
macro_rules! contract_suite {
    ($make:expr; $($name:ident),* $(,)?) => {
        $(
            #[tokio::test]
            async fn $name() {
                let harness = $make.await;
                suite::$name(&harness).await;
                harness.finish().await;
            }
        )*
    };
}

// ---- fixtures ------------------------------------------------------------------------------

pub fn org(n: u128) -> OrgId {
    OrgId::new(Uuid::from_u128(0x0a00_0000 + n)).unwrap()
}

pub fn id(n: u128) -> Uuid {
    Uuid::from_u128(n)
}

pub fn subject(kind: SubjectType, n: u128) -> Subject {
    Subject::new(kind, id(n)).unwrap()
}

pub fn user(n: u128) -> Subject {
    subject(SubjectType::User, n)
}

pub fn guest(n: u128) -> Subject {
    subject(SubjectType::Guest, n)
}

pub fn object_type(name: &str) -> ObjectType {
    ObjectType::new(name).unwrap()
}

pub fn obj(name: &str, n: u128) -> ObjectRef {
    ObjectRef::new(object_type(name), id(n)).unwrap()
}

pub fn rel(name: &str) -> Relation {
    Relation::new(name).unwrap()
}

/// `object#relation@subject`
pub fn grant(object: &ObjectRef, relation: &str, subject: Subject) -> Tuple {
    Tuple {
        object: object.clone(),
        relation: rel(relation),
        subject: TupleSubject::Subject(subject),
    }
}

/// `object#relation@set#set_relation`
pub fn grant_set(object: &ObjectRef, relation: &str, set: &ObjectRef, set_relation: &str) -> Tuple {
    Tuple {
        object: object.clone(),
        relation: rel(relation),
        subject: TupleSubject::Userset(Userset {
            object: set.clone(),
            relation: rel(set_relation),
        }),
    }
}

/// `object#relation@other` with an object subject, as W3 `parent` tuples are.
pub fn link(object: &ObjectRef, relation: &str, other: &ObjectRef) -> Tuple {
    Tuple {
        object: object.clone(),
        relation: rel(relation),
        subject: TupleSubject::Object(other.clone()),
    }
}

pub async fn check<H: Harness>(
    h: &H,
    org: OrgId,
    who: Subject,
    relation: &str,
    object: &ObjectRef,
) -> bool {
    h.service()
        .check(org, &who, &rel(relation), object)
        .await
        .expect("check succeeds")
}

pub async fn list<H: Harness>(
    h: &H,
    org: OrgId,
    who: Subject,
    relation: &str,
    of_type: &str,
) -> Vec<Uuid> {
    h.service()
        .list_objects(org, &who, &rel(relation), &object_type(of_type))
        .await
        .expect("list_objects succeeds")
}

// ---- flat evaluator ------------------------------------------------------------------------

pub async fn no_tuple_denies<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    assert!(!check(h, org(1), user(10), "viewer", &doc).await);
    assert!(list(h, org(1), user(10), "viewer", "doc").await.is_empty());
}

pub async fn direct_tuple_grants<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    h.write(org(1), &[grant(&doc, "viewer", user(10))])
        .await
        .unwrap();
    assert!(check(h, org(1), user(10), "viewer", &doc).await);
    assert!(
        !check(h, org(1), user(11), "viewer", &doc).await,
        "another user"
    );
    assert!(
        !check(h, org(1), user(10), "viewer", &obj("doc", 2)).await,
        "another doc"
    );
    assert!(
        !check(h, org(1), user(10), "viewer", &obj("channel", 1)).await,
        "same id, another type"
    );
}

pub async fn one_userset_hop_grants<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let team = obj("team", 2);
    for kind in [SubjectType::User, SubjectType::Bot, SubjectType::Agent] {
        h.write(org(1), &[grant(&team, "member", subject(kind, 10))])
            .await
            .unwrap();
    }
    h.write(org(1), &[grant_set(&doc, "viewer", &team, "member")])
        .await
        .unwrap();
    for kind in [SubjectType::User, SubjectType::Bot, SubjectType::Agent] {
        assert!(
            check(h, org(1), subject(kind, 10), "viewer", &doc).await,
            "{kind:?} through team#member"
        );
        assert_eq!(
            list(h, org(1), subject(kind, 10), "viewer", "doc").await,
            vec![doc.id()]
        );
    }
    assert!(
        !check(h, org(1), user(11), "viewer", &doc).await,
        "not a team member"
    );
}

pub async fn userset_relation_must_match<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let team = obj("team", 2);
    h.write(
        org(1),
        &[
            grant(&team, "lead", user(10)),
            grant_set(&doc, "viewer", &team, "member"),
        ],
    )
    .await
    .unwrap();
    assert!(
        !check(h, org(1), user(10), "viewer", &doc).await,
        "lead is not member"
    );
}

pub async fn two_hops_are_not_followed<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let team = obj("team", 2);
    let group = obj("group", 3);
    h.write(
        org(1),
        &[
            grant_set(&doc, "viewer", &team, "member"),
            grant_set(&team, "member", &group, "member"),
            grant(&group, "member", user(10)),
        ],
    )
    .await
    .unwrap();
    assert!(check(h, org(1), user(10), "member", &group).await);
    assert!(check(h, org(1), user(10), "member", &team).await, "one hop");
    assert!(
        !check(h, org(1), user(10), "viewer", &doc).await,
        "two hops"
    );
    assert!(list(h, org(1), user(10), "viewer", "doc").await.is_empty());
}

pub async fn relations_do_not_imply_each_other<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    h.write(
        org(1),
        &[
            grant(&doc, "editor", user(10)),
            grant(&doc, "owner", user(10)),
        ],
    )
    .await
    .unwrap();
    assert!(!check(h, org(1), user(10), "viewer", &doc).await);
    assert!(list(h, org(1), user(10), "viewer", "doc").await.is_empty());
}

pub async fn object_subject_tuples_grant_nothing<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let space = obj("space", 2);
    h.write(
        org(1),
        &[
            link(&doc, "parent", &space),
            grant(&space, "viewer", user(10)),
        ],
    )
    .await
    .unwrap();
    assert!(check(h, org(1), user(10), "viewer", &space).await);
    assert!(!check(h, org(1), user(10), "viewer", &doc).await);
    assert!(!check(h, org(1), user(10), "parent", &doc).await);
    assert!(list(h, org(1), user(10), "viewer", "doc").await.is_empty());
}

pub async fn other_org_tuples_never_count<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let team = obj("team", 2);
    h.write(org(2), &[grant(&doc, "viewer", user(10))])
        .await
        .unwrap();
    assert!(
        !check(h, org(1), user(10), "viewer", &doc).await,
        "direct tuple in org 2"
    );
    assert!(list(h, org(1), user(10), "viewer", "doc").await.is_empty());

    // Each half of the hop in a different org.
    h.write(org(1), &[grant_set(&doc, "editor", &team, "member")])
        .await
        .unwrap();
    h.write(org(2), &[grant(&team, "member", user(10))])
        .await
        .unwrap();
    assert!(
        !check(h, org(1), user(10), "editor", &doc).await,
        "membership in org 2"
    );
    assert!(
        !check(h, org(2), user(10), "editor", &doc).await,
        "userset in org 1"
    );
    assert!(list(h, org(1), user(10), "editor", "doc").await.is_empty());
    assert!(list(h, org(2), user(10), "editor", "doc").await.is_empty());

    assert!(
        check(h, org(2), user(10), "viewer", &doc).await,
        "org 2 still sees its own tuple"
    );
}

pub async fn subject_type_is_part_of_identity<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let channel = obj("channel", 2);
    h.write(org(1), &[grant(&doc, "viewer", user(10))])
        .await
        .unwrap();
    for kind in [SubjectType::Guest, SubjectType::Bot, SubjectType::Agent] {
        assert!(
            !check(h, org(1), subject(kind, 10), "viewer", &doc).await,
            "{kind:?}:10 is not user:10"
        );
    }
    h.write(org(1), &[grant(&channel, "member", guest(20))])
        .await
        .unwrap();
    assert!(
        !check(h, org(1), user(20), "member", &channel).await,
        "user:20 is not guest:20"
    );
    assert!(check(h, org(1), guest(20), "member", &channel).await);
}

pub async fn list_objects_matches_check<H: Harness>(h: &H) {
    let team = obj("team", 50);
    let docs: Vec<ObjectRef> = [7, 3, 9, 1, 5].into_iter().map(|n| obj("doc", n)).collect();
    h.write(
        org(1),
        &[
            grant(&docs[0], "viewer", user(10)),            // doc 7 direct
            grant(&docs[1], "viewer", user(10)),            // doc 3 direct ...
            grant_set(&docs[1], "viewer", &team, "member"), // ... and through the team
            grant_set(&docs[2], "viewer", &team, "member"), // doc 9 through the team
            grant(&docs[3], "editor", user(10)),            // doc 1: wrong relation
            grant(&team, "member", user(10)),
            grant(&obj("channel", 4), "viewer", user(10)), // wrong type
        ],
    )
    .await
    .unwrap();
    h.write(org(2), &[grant(&docs[4], "viewer", user(10))])
        .await
        .unwrap(); // doc 5: other org

    let listed = list(h, org(1), user(10), "viewer", "doc").await;
    assert_eq!(
        listed,
        vec![id(3), id(7), id(9)],
        "sorted, deduplicated, nothing extra"
    );
    for doc in &docs {
        let allowed = check(h, org(1), user(10), "viewer", doc).await;
        assert_eq!(
            allowed,
            listed.contains(&doc.id()),
            "check and list_objects agree on {doc}"
        );
    }
}

pub async fn delete_revokes<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let team = obj("team", 2);
    let direct = grant(&doc, "viewer", user(10));
    let set = grant_set(&doc, "editor", &team, "member");
    let member = grant(&team, "member", user(10));
    h.write(org(1), &[direct.clone(), set.clone(), member.clone()])
        .await
        .unwrap();
    assert!(check(h, org(1), user(10), "viewer", &doc).await);
    assert!(check(h, org(1), user(10), "editor", &doc).await);

    h.delete(org(1), &[direct]).await.unwrap();
    assert!(!check(h, org(1), user(10), "viewer", &doc).await);
    assert!(list(h, org(1), user(10), "viewer", "doc").await.is_empty());

    h.delete(org(1), &[member]).await.unwrap();
    assert!(
        !check(h, org(1), user(10), "editor", &doc).await,
        "membership removed"
    );
    assert!(list(h, org(1), user(10), "editor", "doc").await.is_empty());
}

pub async fn write_and_delete_are_idempotent<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let tuple = grant(&doc, "viewer", user(10));
    h.write(org(1), std::slice::from_ref(&tuple)).await.unwrap();
    h.write(org(1), &[tuple.clone(), tuple.clone()])
        .await
        .expect("an existing tuple is not an error");
    assert!(check(h, org(1), user(10), "viewer", &doc).await);
    h.delete(org(1), std::slice::from_ref(&tuple))
        .await
        .unwrap();
    h.delete(org(1), &[tuple])
        .await
        .expect("a missing tuple is not an error");
    assert!(!check(h, org(1), user(10), "viewer", &doc).await);
}

pub async fn require_denies_with_denied<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    h.write(org(1), &[grant(&doc, "viewer", user(10))])
        .await
        .unwrap();
    require(h.service(), org(1), &user(10), &rel("viewer"), &doc)
        .await
        .expect("granted");
    let err = require(h.service(), org(1), &user(11), &rel("viewer"), &doc)
        .await
        .expect_err("not granted");
    assert!(matches!(err, PermError::Denied), "{err:?}");
}

// ---- guest isolation -----------------------------------------------------------------------

pub async fn guest_never_expands_usersets<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let channel = obj("channel", 2);
    h.write(
        org(1),
        &[
            grant(&channel, "member", guest(20)),
            grant_set(&doc, "viewer", &channel, "member"),
        ],
    )
    .await
    .unwrap();
    assert!(
        check(h, org(1), guest(20), "member", &channel).await,
        "the direct tuple counts"
    );
    assert!(
        !check(h, org(1), guest(20), "viewer", &doc).await,
        "the userset does not"
    );
    assert!(list(h, org(1), guest(20), "viewer", "doc").await.is_empty());
    assert_eq!(
        list(h, org(1), guest(20), "member", "channel").await,
        vec![channel.id()]
    );
}

pub async fn guest_direct_tuples_on_other_types_are_allowed<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let channel = obj("channel", 2);
    h.write(
        org(1),
        &[
            grant(&doc, "viewer", guest(20)),
            grant(&channel, "member", guest(20)),
        ],
    )
    .await
    .unwrap();
    assert!(check(h, org(1), guest(20), "viewer", &doc).await);
    assert!(check(h, org(1), guest(20), "member", &channel).await);
    assert_eq!(
        list(h, org(1), guest(20), "viewer", "doc").await,
        vec![doc.id()]
    );
}

pub async fn guest_cannot_be_written_on_org_or_team<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    for target in [obj("org", 5), obj("team", 6)] {
        let err = h
            .write(
                org(1),
                &[
                    grant(&doc, "viewer", user(10)),
                    grant(&target, "member", guest(20)),
                ],
            )
            .await
            .expect_err("a guest on an org or a team is rejected");
        assert!(matches!(err, PermError::GuestNotAllowed), "{err:?}");
        assert!(
            !check(h, org(1), user(10), "viewer", &doc).await,
            "the batch wrote nothing"
        );
        assert!(!check(h, org(1), guest(20), "member", &target).await);
    }
    // A userset or an object subject on a team is fine; only guest principals are refused.
    let team = obj("team", 6);
    h.write(
        org(1),
        &[
            grant_set(&team, "member", &obj("group", 7), "member"),
            link(&team, "parent", &obj("org", 5)),
        ],
    )
    .await
    .expect("non-guest subjects on a team are allowed");
}

pub async fn guest_on_org_or_team_is_denied_on_read<H: Harness>(h: &H) {
    // Nothing can be written, so this checks the read side with no rows at all; tests/postgres.rs
    // also checks it against rows inserted by hand past the CHECK.
    for (of_type, n) in [("org", 5), ("team", 6)] {
        assert!(!check(h, org(1), guest(20), "member", &obj(of_type, n)).await);
        assert!(
            list(h, org(1), guest(20), "member", of_type)
                .await
                .is_empty()
        );
    }
}
