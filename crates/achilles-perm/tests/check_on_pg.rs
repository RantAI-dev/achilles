#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
//! `check_on` against PostgreSQL: it must answer exactly what `check` answers, on the same
//! SQL, with the one difference that it reads through the caller's connection and therefore
//! sees that connection's own uncommitted tuples. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

#[path = "support/pg.rs"]
mod pg;
#[path = "suite/mod.rs"]
mod suite;

use achilles_audit::{Actor, AuditContext};
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter, Tuple};
use pg::TestDb;
use suite::{grant, grant_set, guest, link, obj, org, rel, user};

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
        org,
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
        org,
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
