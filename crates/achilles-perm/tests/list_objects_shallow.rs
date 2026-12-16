#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A17 and the shallow listing (plan section 8 and 14.3): `list_objects_shallow` equals
//! `list_objects` on a flat Space fixture, differs only on a nested `space#parent@space` chain,
//! and its parent step reaches no asset row. Needs `--features pg-tests` and `TEST_DATABASE_URL`.
//! Written by the lead before the build; do not edit to make a test pass.

#[path = "support/pg.rs"]
mod pg;

use achilles_audit::{Actor, AuditContext};
use achilles_perm::{
    LIST_RECURSIVE_SHALLOW_SQL, ObjectRef, ObjectType, OrgId, PermissionService,
    PgPermissionService, PgTupleWriter, Relation, Subject, SubjectType, Tuple, TupleSubject,
};
use pg::TestDb;
use sqlx::AssertSqlSafe;
use uuid::Uuid;

/// Rows the shallow recursive walk may produce for the A17 fixture: its five granted Spaces, and
/// no asset. The bound does not grow with the 5,000 Space assets.
const SHALLOW_ROW_BOUND: f64 = 100.0;

fn space(id: Uuid) -> ObjectRef {
    ObjectRef::new(ObjectType::new("space").unwrap(), id).unwrap()
}

fn asset(id: Uuid) -> ObjectRef {
    ObjectRef::new(ObjectType::new("asset").unwrap(), id).unwrap()
}

fn user(id: Uuid) -> Subject {
    Subject::new(SubjectType::User, id).unwrap()
}

fn relation(name: &str) -> Relation {
    Relation::new(name).unwrap()
}

/// `object#relation@user:subject`.
fn direct(object: ObjectRef, name: &str, subject: Uuid) -> Tuple {
    Tuple {
        object,
        relation: relation(name),
        subject: TupleSubject::Subject(user(subject)),
    }
}

/// `object#parent@space:parent`.
fn parent(object: ObjectRef, parent_space: Uuid) -> Tuple {
    Tuple {
        object,
        relation: relation("parent"),
        subject: TupleSubject::Object(space(parent_space)),
    }
}

async fn insert_org(db: &TestDb, org: Uuid) {
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
        .bind(org)
        .bind("Shallow Listing Org")
        .execute(&db.pool)
        .await
        .unwrap();
}

async fn write(db: &TestDb, org: Uuid, tuples: &[Tuple]) {
    let ctx = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, OrgId::new(org).unwrap(), &ctx, tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

fn sorted(mut ids: Vec<Uuid>) -> Vec<Uuid> {
    ids.sort();
    ids
}

#[tokio::test]
async fn shallow_equals_full_on_a_flat_space_fixture() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    insert_org(&db, org).await;
    let me = Uuid::now_v7();
    let other = Uuid::now_v7();
    let (s1, s2, s3) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
    write(
        &db,
        org,
        &[
            direct(space(s1), "viewer", me),
            direct(space(s2), "viewer", me),
            direct(space(s3), "viewer", other),
        ],
    )
    .await;

    let svc = PgPermissionService::new(db.pool.clone());
    let subject = user(me);
    let relation = relation("viewer");
    let object_type = ObjectType::new("space").unwrap();
    let org_id = OrgId::new(org).unwrap();
    let full = svc
        .list_objects(org_id, &subject, &relation, &object_type)
        .await
        .unwrap();
    let shallow = svc
        .list_objects_shallow(org_id, &subject, &relation, &object_type)
        .await
        .unwrap();

    assert_eq!(full, sorted(vec![s1, s2]));
    assert_eq!(shallow, full);
    db.finish().await;
}

#[tokio::test]
async fn shallow_differs_from_full_only_on_a_nested_space_parent_chain() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    insert_org(&db, org).await;
    let me = Uuid::now_v7();
    let (outer, inner) = (Uuid::now_v7(), Uuid::now_v7());
    // `inner` is a child of `outer`, and `me` views only `outer`.
    write(
        &db,
        org,
        &[
            direct(space(outer), "viewer", me),
            Tuple {
                object: space(inner),
                relation: relation("parent"),
                subject: TupleSubject::Object(space(outer)),
            },
        ],
    )
    .await;

    let svc = PgPermissionService::new(db.pool.clone());
    let subject = user(me);
    let relation = relation("viewer");
    let object_type = ObjectType::new("space").unwrap();
    let org_id = OrgId::new(org).unwrap();
    let full = svc
        .list_objects(org_id, &subject, &relation, &object_type)
        .await
        .unwrap();
    let shallow = svc
        .list_objects_shallow(org_id, &subject, &relation, &object_type)
        .await
        .unwrap();

    assert_eq!(full, sorted(vec![outer, inner]));
    assert_eq!(shallow, vec![outer]);
    db.finish().await;
}

/// Runs `EXPLAIN (ANALYZE, FORMAT JSON)` on `sql` with the shallow query's bind list.
async fn explain(db: &TestDb, sql: &str, org: Uuid, member: Uuid) -> serde_json::Value {
    let statement = format!("EXPLAIN (ANALYZE, FORMAT JSON) {sql}");
    let plan: serde_json::Value = sqlx::query_scalar(AssertSqlSafe(statement))
        .bind(org)
        .bind("space")
        .bind("viewer")
        .bind("user")
        .bind(member)
        .bind(vec![
            "viewer".to_owned(),
            "commenter".to_owned(),
            "editor".to_owned(),
        ])
        .bind(16_i32)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    plan
}

/// Every node of the plan tree, the root first.
fn plan_nodes<'a>(node: &'a serde_json::Value, out: &mut Vec<&'a serde_json::Value>) {
    out.push(node);
    for child in node["Plans"].as_array().into_iter().flatten() {
        plan_nodes(child, out);
    }
}

/// A scan whose filter or index condition names the `parent` relation: a node of the parent branch.
fn in_parent_branch(node: &serde_json::Value) -> bool {
    ["Filter", "Index Cond", "Recheck Cond", "Join Filter"]
        .iter()
        .any(|key| {
            node[*key]
                .as_str()
                .is_some_and(|text| text.contains("parent"))
        })
}

/// The `Actual Rows` of the recursive union of a plan, NaN when the plan has none.
fn recursive_union_rows(plan: &serde_json::Value) -> f64 {
    let mut nodes = Vec::new();
    plan_nodes(&plan[0]["Plan"], &mut nodes);
    nodes
        .iter()
        .find(|node| node["Node Type"].as_str() == Some("Recursive Union"))
        .and_then(|node| node["Actual Rows"].as_f64())
        .unwrap_or(f64::NAN)
}

#[tokio::test]
async fn a17_shallow_space_listing_reaches_no_asset_row() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    insert_org(&db, org).await;
    let member = Uuid::now_v7();
    let stranger = Uuid::now_v7();
    let spaces: Vec<Uuid> = (0..5).map(|_| Uuid::now_v7()).collect();

    let mut tuples = Vec::new();
    for s in &spaces {
        tuples.push(direct(space(*s), "viewer", member));
    }
    // 5,000 assets in the company Spaces, owned by someone else.
    for i in 0..5_000_usize {
        let a = Uuid::now_v7();
        tuples.push(direct(asset(a), "owner", stranger));
        tuples.push(parent(asset(a), spaces[i % spaces.len()]));
    }
    // 5,000 assets the member owns in My Drive, with the tuples production writes for an owner
    // in My Drive (`asset_owner_tuples`): owner, editor, commenter and viewer.
    for _ in 0..5_000 {
        let a = Uuid::now_v7();
        for name in ["owner", "editor", "commenter", "viewer"] {
            tuples.push(direct(asset(a), name, member));
        }
    }
    for chunk in tuples.chunks(2_000) {
        write(&db, org, chunk).await;
    }

    let svc = PgPermissionService::new(db.pool.clone());
    let subject = user(member);
    let relation = relation("viewer");
    let object_type = ObjectType::new("space").unwrap();
    let listed = svc
        .list_objects_shallow(OrgId::new(org).unwrap(), &subject, &relation, &object_type)
        .await
        .unwrap();
    assert_eq!(listed, sorted(spaces.clone()));

    let shallow_plan = explain(&db, LIST_RECURSIVE_SHALLOW_SQL, org, member).await;
    let mut nodes = Vec::new();
    plan_nodes(&shallow_plan[0]["Plan"], &mut nodes);
    for node in &nodes {
        if node["Relation Name"].as_str() == Some("permission_tuples") && in_parent_branch(node) {
            let rows = node["Actual Rows"].as_f64().unwrap_or(f64::NAN);
            let loops = node["Actual Loops"].as_f64().unwrap_or(f64::NAN);
            assert_eq!(rows * loops, 0.0, "a parent-branch scan read rows: {node}");
        }
    }
    let shallow_rows = recursive_union_rows(&shallow_plan);
    assert!(
        shallow_rows < SHALLOW_ROW_BOUND,
        "shallow recursive union produced {shallow_rows} rows"
    );

    // The full walk is the same text without the shallow condition; it must visit the assets.
    let full_sql = LIST_RECURSIVE_SHALLOW_SQL.replace("AND h.object_type <> $2", "");
    assert_ne!(full_sql, LIST_RECURSIVE_SHALLOW_SQL);
    let full_plan = explain(&db, &full_sql, org, member).await;
    let full_rows = recursive_union_rows(&full_plan);
    assert!(
        shallow_rows < full_rows,
        "shallow ({shallow_rows}) must visit fewer rows than full ({full_rows})"
    );
    db.finish().await;
}
