#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! `check_on`, `list_objects_shallow_on` and `list_objects_on` against PostgreSQL: each
//! must answer exactly what its pooled form answers, on the same SQL, with the one
//! difference that it reads through the caller's connection and therefore sees that
//! connection's own uncommitted tuples. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

#[path = "support/pg.rs"]
mod pg;

use achilles_audit::{Actor, AuditContext};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermissionService, PgPermissionService, PgTupleWriter, Relation,
    Subject, SubjectType, Tuple, TupleSubject, Userset,
};
use pg::TestDb;
use uuid::Uuid;

// The fixture shapes suite/mod.rs uses, inlined so this target stands alone.
fn org(n: u128) -> OrgId {
    OrgId::new(Uuid::from_u128(0x0a00_0000 + n)).unwrap()
}

fn id(n: u128) -> Uuid {
    Uuid::from_u128(n)
}

fn subject(kind: SubjectType, n: u128) -> Subject {
    Subject::new(kind, id(n)).unwrap()
}

fn user(n: u128) -> Subject {
    subject(SubjectType::User, n)
}

fn guest(n: u128) -> Subject {
    subject(SubjectType::Guest, n)
}

fn obj(name: &str, n: u128) -> ObjectRef {
    ObjectRef::new(ObjectType::new(name).unwrap(), id(n)).unwrap()
}

fn rel(name: &str) -> Relation {
    Relation::new(name).unwrap()
}

fn grant(object: &ObjectRef, relation: &str, who: Subject) -> Tuple {
    Tuple {
        object: object.clone(),
        relation: rel(relation),
        subject: TupleSubject::Subject(who),
    }
}

fn grant_set(object: &ObjectRef, relation: &str, set: &ObjectRef, set_relation: &str) -> Tuple {
    Tuple {
        object: object.clone(),
        relation: rel(relation),
        subject: TupleSubject::Userset(Userset {
            object: set.clone(),
            relation: rel(set_relation),
        }),
    }
}

fn link(object: &ObjectRef, relation: &str, other: &ObjectRef) -> Tuple {
    Tuple {
        object: object.clone(),
        relation: rel(relation),
        subject: TupleSubject::Object(other.clone()),
    }
}

fn system() -> AuditContext {
    AuditContext {
        actor: Actor::system(),
        request_id: None,
    }
}

async fn write(pool: &sqlx::PgPool, org: OrgId, tuples: &[Tuple]) {
    let mut tx = pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, org, &system(), tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

/// `check` and `check_on` side by side for one question.
async fn both(
    svc: &PgPermissionService,
    pool: &sqlx::PgPool,
    org: OrgId,
    who: &achilles_perm::Subject,
    relation: &str,
    object: &achilles_perm::ObjectRef,
) -> (bool, bool) {
    let relation = rel(relation);
    let via_check = svc.check(org, who, &relation, object).await.unwrap();
    let mut conn = pool.acquire().await.unwrap();
    let via_check_on = svc
        .check_on(&mut conn, org, who, &relation, object)
        .await
        .unwrap();
    (via_check, via_check_on)
}

#[tokio::test]
async fn check_on_agrees_with_check() {
    let db = TestDb::new().await;
    let svc = PgPermissionService::new(db.pool.clone());
    let org_id = org(1);

    // A direct tuple.
    let asset = obj("asset", 1);
    write(&db.pool, org_id, &[grant(&asset, "viewer", user(1))]).await;
    assert_eq!(
        both(&svc, &db.pool, org_id, &user(1), "viewer", &asset).await,
        (true, true)
    );
    assert_eq!(
        both(&svc, &db.pool, org_id, &user(2), "viewer", &asset).await,
        (false, false)
    );

    // A tuple through a group userset.
    let grouped = obj("asset", 2);
    let group = obj("group", 1);
    write(
        &db.pool,
        org_id,
        &[
            grant_set(&grouped, "viewer", &group, "member"),
            grant(&group, "member", user(3)),
        ],
    )
    .await;
    assert_eq!(
        both(&svc, &db.pool, org_id, &user(3), "viewer", &grouped).await,
        (true, true)
    );

    // A tuple through a `parent` edge.
    let child = obj("asset", 3);
    let parent = obj("asset", 4);
    write(
        &db.pool,
        org_id,
        &[
            link(&child, "parent", &parent),
            grant(&parent, "viewer", user(4)),
        ],
    )
    .await;
    assert_eq!(
        both(&svc, &db.pool, org_id, &user(4), "viewer", &child).await,
        (true, true)
    );

    // A guest's direct tuple.
    let guest_asset = obj("asset", 5);
    write(&db.pool, org_id, &[grant(&guest_asset, "viewer", guest(5))]).await;
    assert_eq!(
        both(&svc, &db.pool, org_id, &guest(5), "viewer", &guest_asset).await,
        (true, true)
    );

    // Another org's tuples never count, for either form.
    assert_eq!(
        both(&svc, &db.pool, org(2), &user(1), "viewer", &asset).await,
        (false, false)
    );
    db.finish().await;
}

#[tokio::test]
async fn check_on_sees_its_own_uncommitted_tuple() {
    let db = TestDb::new().await;
    let svc = PgPermissionService::new(db.pool.clone());
    let org = org(7);
    let asset = obj("asset", 9);

    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, org, &system(), &[grant(&asset, "editor", user(9))])
        .await
        .unwrap();
    let on_tx = svc
        .check_on(&mut tx, org, &user(9), &rel("editor"), &asset)
        .await
        .unwrap();
    assert!(on_tx, "the writing transaction sees its own tuple");
    let via_pool = svc
        .check(org, &user(9), &rel("editor"), &asset)
        .await
        .unwrap();
    assert!(!via_pool, "another connection must not see it yet");
    tx.commit().await.unwrap();
    let after = svc
        .check(org, &user(9), &rel("editor"), &asset)
        .await
        .unwrap();
    assert!(after, "committed, both forms agree again");
    db.finish().await;
}

/// `list_objects_shallow` and `list_objects_shallow_on` side by side for one question.
async fn both_list(
    svc: &PgPermissionService,
    pool: &sqlx::PgPool,
    org: OrgId,
    who: &achilles_perm::Subject,
    relation: &str,
    object_type: &achilles_perm::ObjectType,
) -> (Vec<Uuid>, Vec<Uuid>) {
    let relation = rel(relation);
    let via_pool = svc
        .list_objects_shallow(org, who, &relation, object_type)
        .await
        .unwrap();
    let mut conn = pool.acquire().await.unwrap();
    let via_on = svc
        .list_objects_shallow_on(&mut conn, org, who, &relation, object_type)
        .await
        .unwrap();
    (via_pool, via_on)
}

#[tokio::test]
async fn list_objects_shallow_on_agrees_with_list_objects_shallow() {
    let db = TestDb::new().await;
    let svc = PgPermissionService::new(db.pool.clone());
    let org_id = org(11);
    let assets = ObjectType::new("asset").unwrap();

    // Direct tuples, listed sorted in both forms.
    let first = obj("asset", 11);
    let second = obj("asset", 12);
    write(
        &db.pool,
        org_id,
        &[
            grant(&first, "viewer", user(11)),
            grant(&second, "viewer", user(11)),
        ],
    )
    .await;
    assert_eq!(
        both_list(&svc, &db.pool, org_id, &user(11), "viewer", &assets).await,
        (vec![id(11), id(12)], vec![id(11), id(12)])
    );
    assert_eq!(
        both_list(&svc, &db.pool, org_id, &user(12), "viewer", &assets).await,
        (vec![], vec![])
    );

    // A tuple through a group userset.
    let grouped = obj("asset", 13);
    let group = obj("group", 11);
    write(
        &db.pool,
        org_id,
        &[
            grant_set(&grouped, "viewer", &group, "member"),
            grant(&group, "member", user(13)),
        ],
    )
    .await;
    assert_eq!(
        both_list(&svc, &db.pool, org_id, &user(13), "viewer", &assets).await,
        (vec![id(13)], vec![id(13)])
    );

    // A guest's direct tuple, and one reached through a parent edge.
    let guest_asset = obj("asset", 14);
    let child = obj("asset", 15);
    let parent = obj("asset", 16);
    write(
        &db.pool,
        org_id,
        &[
            grant(&guest_asset, "viewer", guest(15)),
            link(&child, "parent", &parent),
            grant(&parent, "viewer", guest(15)),
        ],
    )
    .await;
    let (via_pool, via_on) = both_list(&svc, &db.pool, org_id, &guest(15), "viewer", &assets).await;
    assert_eq!(via_pool, via_on, "both guest listings agree");
    assert!(
        via_pool.contains(&id(14)),
        "the direct guest asset is listed"
    );

    // Another org's tuples never count, for either form.
    assert_eq!(
        both_list(&svc, &db.pool, org(12), &user(11), "viewer", &assets).await,
        (vec![], vec![])
    );
    db.finish().await;
}

#[tokio::test]
async fn list_objects_shallow_on_sees_its_own_uncommitted_tuple() {
    let db = TestDb::new().await;
    let svc = PgPermissionService::new(db.pool.clone());
    let org = org(17);
    let asset = obj("asset", 19);
    let assets = ObjectType::new("asset").unwrap();

    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::write(
        &mut tx,
        org,
        &system(),
        &[grant(&asset, "viewer", user(19))],
    )
    .await
    .unwrap();
    let on_tx = svc
        .list_objects_shallow_on(&mut tx, org, &user(19), &rel("viewer"), &assets)
        .await
        .unwrap();
    assert_eq!(
        on_tx,
        vec![id(19)],
        "the writing transaction sees its own tuple"
    );
    let via_pool = svc
        .list_objects_shallow(org, &user(19), &rel("viewer"), &assets)
        .await
        .unwrap();
    assert!(
        via_pool.is_empty(),
        "another connection must not see it yet"
    );
    tx.commit().await.unwrap();
    let after = svc
        .list_objects_shallow(org, &user(19), &rel("viewer"), &assets)
        .await
        .unwrap();
    assert_eq!(after, vec![id(19)], "committed, both forms agree again");
    db.finish().await;
}

/// `list_objects` and `list_objects_on` side by side for one question.
async fn both_full_list(
    svc: &PgPermissionService,
    pool: &sqlx::PgPool,
    org: OrgId,
    who: &achilles_perm::Subject,
    relation: &str,
    object_type: &achilles_perm::ObjectType,
) -> (Vec<Uuid>, Vec<Uuid>) {
    let relation = rel(relation);
    let via_pool = svc
        .list_objects(org, who, &relation, object_type)
        .await
        .unwrap();
    let mut conn = pool.acquire().await.unwrap();
    let via_on = svc
        .list_objects_on(&mut conn, org, who, &relation, object_type)
        .await
        .unwrap();
    (via_pool, via_on)
}

#[tokio::test]
async fn list_objects_on_agrees_with_list_objects() {
    let db = TestDb::new().await;
    let svc = PgPermissionService::new(db.pool.clone());
    let org_id = org(21);
    let assets = ObjectType::new("asset").unwrap();

    // A direct tuple, and one reached through a `parent` edge: the parent step stays
    // inside the listed type here, which is exactly where the non-shallow listing
    // differs from the shallow one, so agreement must include the child.
    let direct = obj("asset", 21);
    let child = obj("asset", 22);
    let parent = obj("asset", 23);
    write(
        &db.pool,
        org_id,
        &[
            grant(&direct, "viewer", user(21)),
            link(&child, "parent", &parent),
            grant(&parent, "viewer", user(21)),
        ],
    )
    .await;
    let (via_pool, via_on) =
        both_full_list(&svc, &db.pool, org_id, &user(21), "viewer", &assets).await;
    assert_eq!(via_pool, via_on, "both listings agree");
    assert_eq!(
        via_pool,
        vec![id(21), id(22), id(23)],
        "the child reached through its parent is listed by both forms"
    );
    assert_eq!(
        both_full_list(&svc, &db.pool, org_id, &user(22), "viewer", &assets).await,
        (vec![], vec![]),
        "a subject with no tuples lists nothing either way"
    );

    // Another org's tuples never count, for either form.
    assert_eq!(
        both_full_list(&svc, &db.pool, org(22), &user(21), "viewer", &assets).await,
        (vec![], vec![])
    );
    db.finish().await;
}

#[tokio::test]
async fn list_objects_on_sees_its_own_uncommitted_tuple() {
    let db = TestDb::new().await;
    let svc = PgPermissionService::new(db.pool.clone());
    let org = org(27);
    let assets = ObjectType::new("asset").unwrap();
    let asset = obj("asset", 29);

    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::write(
        &mut tx,
        org,
        &system(),
        &[grant(&asset, "viewer", user(29))],
    )
    .await
    .unwrap();
    let on_tx = svc
        .list_objects_on(&mut tx, org, &user(29), &rel("viewer"), &assets)
        .await
        .unwrap();
    assert_eq!(
        on_tx,
        vec![id(29)],
        "the writing transaction sees its own tuple"
    );
    let via_pool = svc
        .list_objects(org, &user(29), &rel("viewer"), &assets)
        .await
        .unwrap();
    assert!(
        via_pool.is_empty(),
        "another connection must not see it yet"
    );
    tx.commit().await.unwrap();
    let after = svc
        .list_objects(org, &user(29), &rel("viewer"), &assets)
        .await
        .unwrap();
    assert_eq!(after, vec![id(29)], "committed, both forms agree again");
    db.finish().await;
}
