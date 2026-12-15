#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The contract suite, the tuple writer's audit rows and the schema's CHECKs against PostgreSQL,
//! plus a randomised comparison with `MemoryPermissionService`. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`; `scripts/contract.sh` runs it.
//! Written by the lead before the build; do not edit to make a test pass.

#[path = "support/pg.rs"]
mod pg;
mod suite;

use achilles_audit::{Actor, ActorType, AuditContext};
use achilles_core::request_id::RequestId;
use achilles_perm::{
    MemoryPermissionService, OrgId, PermError, PermissionService, PgPermissionService,
    PgTupleWriter, SubjectType, Tuple, TupleSubject, Userset,
};
use pg::{DbGuard, TestDb, build_template, finish_all};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, PgPool, Row};
use std::str::FromStr;
use suite::{grant, grant_set, guest, id, obj, org, rel, subject, user};
use uuid::Uuid;

struct Postgres {
    db: TestDb,
    svc: PgPermissionService,
}

impl Postgres {
    async fn new() -> Self {
        let db = TestDb::new().await;
        let svc = PgPermissionService::new(db.pool.clone());
        Self { db, svc }
    }

    async fn finish(self) {
        self.db.finish().await;
    }
}

fn system() -> AuditContext {
    AuditContext {
        actor: Actor::system(),
        request_id: None,
    }
}

impl suite::Harness for Postgres {
    fn service(&self) -> &dyn PermissionService {
        &self.svc
    }

    async fn write(&self, org: OrgId, tuples: &[Tuple]) -> Result<(), PermError> {
        let mut tx = self.db.pool.begin().await.unwrap();
        PgTupleWriter::write(&mut tx, org, &system(), tuples).await?;
        tx.commit().await.unwrap();
        Ok(())
    }

    async fn delete(&self, org: OrgId, tuples: &[Tuple]) -> Result<(), PermError> {
        let mut tx = self.db.pool.begin().await.unwrap();
        PgTupleWriter::delete(&mut tx, org, &system(), tuples).await?;
        tx.commit().await.unwrap();
        Ok(())
    }
}

contract_suite!(Postgres::new();
    no_tuple_denies,
    direct_tuple_grants,
    one_userset_hop_grants,
    userset_relation_must_match,
    relations_do_not_imply_each_other,
    other_org_tuples_never_count,
    subject_type_is_part_of_identity,
    list_objects_matches_check,
    delete_revokes,
    write_and_delete_are_idempotent,
    require_denies_with_denied,
    guest_never_expands_usersets,
    guest_direct_tuples_on_other_types_are_allowed,
    guest_cannot_be_written_on_org_or_team,
    guest_on_org_or_team_is_denied_on_read,
    nested_usersets_are_followed,
    nested_userset_relation_must_match,
    parent_inherits_viewer_commenter_editor_only,
    owner_and_non_inherited_relations_do_not_inherit_through_parent,
    non_parent_object_subject_tuples_grant_nothing,
    team_space_asset_and_group_chains,
    canonical_workspace_ladder_works_within_depth_budget,
    multi_level_parent_chain_inherits,
    cycles_in_parent_userset_and_mixed_graphs_terminate,
    depth_limit_is_exact_at_sixteen_edges,
    parent_and_nested_userset_in_another_org_never_link,
    guest_inherits_explicit_space_parent_but_never_usersets,
    my_drive_has_zero_admin_bypass,
    delete_revokes_parent_and_nested_group_access,
);

async fn count(db: &TestDb, sql: &'static str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(&db.pool).await.unwrap()
}

// ---- writer and audit ----------------------------------------------------------------------

#[tokio::test]
async fn write_records_one_granted_row_per_new_tuple() {
    let h = Postgres::new().await;
    let actor_id = Uuid::from_u128(77);
    let ctx = AuditContext {
        actor: Actor::new(ActorType::User, actor_id).unwrap(),
        request_id: Some(RequestId::from_header(Some("req-w13-1"))),
    };
    let doc = obj("doc", 1);
    let team = obj("team", 2);
    let tuples = [
        grant(&doc, "viewer", user(10)),
        grant_set(&doc, "editor", &team, "member"),
    ];

    let mut tx = h.db.pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, org(1), &ctx, &tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let rows = sqlx::query(
        "SELECT org_id, actor_type, actor_id, request_id, action, object_type, object_id, outcome, \
         metadata->>'relation' AS relation, metadata->>'subject' AS subject \
         FROM audit_logs ORDER BY metadata->>'relation'",
    )
    .fetch_all(&h.db.pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 2);
    let expected = [
        ("editor", format!("team:{}#member", id(2))),
        ("viewer", format!("user:{}", id(10))),
    ];
    for (row, (relation, subject)) in rows.iter().zip(expected) {
        assert_eq!(row.get::<Option<Uuid>, _>("org_id"), Some(org(1).as_uuid()));
        assert_eq!(row.get::<String, _>("actor_type"), "user");
        assert_eq!(row.get::<Option<Uuid>, _>("actor_id"), Some(actor_id));
        assert_eq!(
            row.get::<Option<String>, _>("request_id").as_deref(),
            Some("req-w13-1")
        );
        assert_eq!(row.get::<String, _>("action"), "permission.granted");
        assert_eq!(
            row.get::<Option<String>, _>("object_type").as_deref(),
            Some("doc")
        );
        assert_eq!(row.get::<Option<Uuid>, _>("object_id"), Some(doc.id()));
        assert_eq!(row.get::<String, _>("outcome"), "succeeded");
        assert_eq!(
            row.get::<Option<String>, _>("relation").as_deref(),
            Some(relation)
        );
        assert_eq!(row.get::<Option<String>, _>("subject"), Some(subject));
    }
    h.finish().await;
}

#[tokio::test]
async fn rolled_back_write_leaves_neither_tuple_nor_audit_row() {
    let h = Postgres::new().await;
    let doc = obj("doc", 1);
    let mut tx = h.db.pool.begin().await.unwrap();
    PgTupleWriter::write(
        &mut tx,
        org(1),
        &system(),
        &[grant(&doc, "viewer", user(10))],
    )
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(
        count(&h.db, "SELECT count(*) FROM permission_tuples").await,
        0
    );
    assert_eq!(count(&h.db, "SELECT count(*) FROM audit_logs").await, 0);
    assert!(
        !h.svc
            .check(org(1), &user(10), &rel("viewer"), &doc)
            .await
            .unwrap()
    );
    h.finish().await;
}

#[tokio::test]
async fn existing_tuples_and_missing_deletes_add_no_rows() {
    let h = Postgres::new().await;
    let tuple = grant(&obj("doc", 1), "viewer", user(10));
    suite::Harness::write(&h, org(1), std::slice::from_ref(&tuple))
        .await
        .unwrap();
    suite::Harness::write(&h, org(1), std::slice::from_ref(&tuple))
        .await
        .unwrap();
    assert_eq!(
        count(&h.db, "SELECT count(*) FROM permission_tuples").await,
        1
    );
    assert_eq!(
        count(
            &h.db,
            "SELECT count(*) FROM audit_logs WHERE action = 'permission.granted'"
        )
        .await,
        1
    );

    suite::Harness::delete(&h, org(1), std::slice::from_ref(&tuple))
        .await
        .unwrap();
    suite::Harness::delete(&h, org(1), &[tuple]).await.unwrap();
    assert_eq!(
        count(&h.db, "SELECT count(*) FROM permission_tuples").await,
        0
    );
    assert_eq!(
        count(
            &h.db,
            "SELECT count(*) FROM audit_logs WHERE action = 'permission.revoked'"
        )
        .await,
        1
    );
    let actor: (String, Option<Uuid>) = sqlx::query_as(
        "SELECT actor_type, actor_id FROM audit_logs WHERE action = 'permission.revoked'",
    )
    .fetch_one(&h.db.pool)
    .await
    .unwrap();
    assert_eq!(actor, ("system".to_owned(), None));
    h.finish().await;
}

#[tokio::test]
async fn rejected_batch_writes_no_audit_rows() {
    let h = Postgres::new().await;
    let err = suite::Harness::write(
        &h,
        org(1),
        &[
            grant(&obj("doc", 1), "viewer", user(10)),
            grant(&obj("team", 2), "member", guest(20)),
        ],
    )
    .await
    .expect_err("guest on a team");
    assert!(matches!(err, PermError::GuestNotAllowed), "{err:?}");
    assert_eq!(
        count(&h.db, "SELECT count(*) FROM permission_tuples").await,
        0
    );
    assert_eq!(count(&h.db, "SELECT count(*) FROM audit_logs").await, 0);
    h.finish().await;
}

// ---- guest rows past the CHECK, and the CHECKs themselves -----------------------------------

#[tokio::test]
async fn guest_rows_inserted_by_hand_on_org_or_team_grant_nothing() {
    let h = Postgres::new().await;
    sqlx::query("ALTER TABLE permission_tuples DROP CONSTRAINT ck_permission_tuples_no_guest_on_org_or_team")
        .execute(&h.db.pool)
        .await
        .unwrap();
    let doc = obj("doc", 1);
    for (of_type, n) in [("org", 5_u128), ("team", 6)] {
        sqlx::query(
            "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
             VALUES ($1, $2, $3, $4, 'member', 'guest', $5)",
        )
        .bind(Uuid::now_v7())
        .bind(org(1).as_uuid())
        .bind(of_type)
        .bind(id(n))
        .bind(id(20))
        .execute(&h.db.pool)
        .await
        .unwrap();
        let target = obj(of_type, n);
        assert!(
            !h.svc
                .check(org(1), &guest(20), &rel("member"), &target)
                .await
                .unwrap(),
            "{of_type}"
        );
        assert!(
            h.svc
                .list_objects(org(1), &guest(20), &rel("member"), target.object_type())
                .await
                .unwrap()
                .is_empty(),
            "{of_type}"
        );
    }
    suite::Harness::write(
        &h,
        org(1),
        &[grant_set(&doc, "viewer", &obj("team", 6), "member")],
    )
    .await
    .unwrap();
    assert!(
        !h.svc
            .check(org(1), &guest(20), &rel("viewer"), &doc)
            .await
            .unwrap()
    );
    // Hand-inserted guest viewer rows on org/team/group must also never inherit across parent.
    for (of_type, n) in [("org", 5_u128), ("team", 6), ("group", 7)] {
        sqlx::query(
            "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
             VALUES ($1, $2, $3, $4, 'viewer', 'guest', $5)",
        )
        .bind(Uuid::now_v7())
        .bind(org(1).as_uuid())
        .bind(of_type)
        .bind(id(n))
        .bind(id(20))
        .execute(&h.db.pool)
        .await
        .unwrap();
        let child = obj("doc", 100 + n);
        suite::Harness::write(
            &h,
            org(1),
            &[suite::link(&child, "parent", &obj(of_type, n))],
        )
        .await
        .unwrap();
        assert!(
            !h.svc
                .check(org(1), &guest(20), &rel("viewer"), &child)
                .await
                .unwrap(),
            "guest must not inherit through parent from {of_type}"
        );
    }
    assert!(
        h.svc
            .list_objects(
                org(1),
                &guest(20),
                &rel("viewer"),
                &suite::object_type("doc")
            )
            .await
            .unwrap()
            .is_empty(),
        "list_objects must not inherit through parent from org/team/group"
    );
    h.finish().await;
}

/// (org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation)
type BadRow = (
    Uuid,
    &'static str,
    Uuid,
    &'static str,
    &'static str,
    Uuid,
    Option<&'static str>,
);

#[tokio::test]
async fn schema_checks_reject_invalid_rows() {
    let h = Postgres::new().await;
    let nil = Uuid::nil();
    let o = org(1).as_uuid();
    // (org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation)
    let bad: [BadRow; 9] = [
        (o, "org", id(1), "member", "guest", id(2), None), // guest on org
        (o, "team", id(1), "member", "guest", id(2), None), // guest on team
        (o, "doc", id(1), "viewer", "user", id(2), Some("member")), // principal with a relation
        (o, "user", id(1), "viewer", "user", id(2), None), // object type is a principal name
        (o, "Doc", id(1), "viewer", "user", id(2), None),  // bad name
        (o, "doc", id(1), "view-er", "user", id(2), None), // bad relation
        (nil, "doc", id(1), "viewer", "user", id(2), None), // nil org
        (o, "doc", nil, "viewer", "user", id(2), None),    // nil object
        (o, "doc", id(1), "viewer", "user", nil, None),    // nil subject
    ];
    for row in bad {
        let result = sqlx::query(
            "INSERT INTO permission_tuples \
             (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(Uuid::now_v7())
        .bind(row.0)
        .bind(row.1)
        .bind(row.2)
        .bind(row.3)
        .bind(row.4)
        .bind(row.5)
        .bind(row.6)
        .execute(&h.db.pool)
        .await;
        assert!(result.is_err(), "accepted {row:?}");
    }
    // The same tuple twice, with a NULL subject_relation, is still one row.
    for _ in 0..2 {
        let _ = sqlx::query(
            "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
             VALUES ($1, $2, 'doc', $3, 'viewer', 'user', $4)",
        )
        .bind(Uuid::now_v7())
        .bind(o)
        .bind(id(1))
        .bind(id(2))
        .execute(&h.db.pool)
        .await;
    }
    assert_eq!(
        count(&h.db, "SELECT count(*) FROM permission_tuples").await,
        1
    );
    h.finish().await;
}

// ---- randomised comparison with the reference implementation ------------------------------

/// A small deterministic generator, so a failure names its seed and reproduces.
struct Lcg(u64);

impl Lcg {
    fn next(&mut self, below: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        usize::try_from(self.0 >> 33).unwrap() % below
    }
}

const TYPES: [&str; 6] = ["org", "team", "group", "space", "channel", "doc"];
const RELATIONS: [&str; 4] = ["member", "viewer", "editor", "parent"];
const IDS: [u128; 3] = [1, 2, 3];
const ORGS: [u128; 2] = [1, 2];

fn random_tuple(rng: &mut Lcg) -> Tuple {
    let object = obj(TYPES[rng.next(TYPES.len())], IDS[rng.next(IDS.len())]);
    let relation = rel(RELATIONS[rng.next(RELATIONS.len())]);
    let other = obj(TYPES[rng.next(TYPES.len())], IDS[rng.next(IDS.len())]);
    let subject = match rng.next(3) {
        0 => TupleSubject::Subject(subject(
            SubjectType::ALL[rng.next(4)],
            IDS[rng.next(IDS.len())],
        )),
        1 => TupleSubject::Userset(Userset {
            object: other,
            relation: rel(RELATIONS[rng.next(RELATIONS.len())]),
        }),
        _ => TupleSubject::Object(other),
    };
    Tuple {
        object,
        relation,
        subject,
    }
}

async fn assert_same_answers(pg: &Postgres, mem: &MemoryPermissionService, seed: u64, phase: &str) {
    for o in ORGS {
        for kind in SubjectType::ALL {
            for n in IDS {
                let who = subject(kind, n);
                for relation in RELATIONS {
                    let relation = rel(relation);
                    for of_type in TYPES {
                        for m in IDS {
                            let object = obj(of_type, m);
                            let a = pg
                                .svc
                                .check(org(o), &who, &relation, &object)
                                .await
                                .unwrap();
                            let b = mem.check(org(o), &who, &relation, &object).await.unwrap();
                            assert_eq!(
                                a, b,
                                "seed {seed} {phase}: check org {o} {who} {relation:?} {object}"
                            );
                        }
                        let of_type = suite::object_type(of_type);
                        let a = pg
                            .svc
                            .list_objects(org(o), &who, &relation, &of_type)
                            .await
                            .unwrap();
                        let b = mem
                            .list_objects(org(o), &who, &relation, &of_type)
                            .await
                            .unwrap();
                        assert_eq!(
                            a, b,
                            "seed {seed} {phase}: list_objects org {o} {who} {relation:?} {of_type:?}"
                        );
                    }
                }
            }
        }
    }
}

#[tokio::test]
async fn postgres_and_memory_agree_on_random_tuple_sets() {
    // Each seed has its own database and its own memory service, so the seeds run side by side.
    let runs: Vec<_> = [1_u64, 7, 42, 1_000_003, 9_999, 314_159]
        .into_iter()
        .map(|seed| tokio::spawn(agree_on_random_tuple_set(seed)))
        .collect();
    for run in runs {
        if let Err(err) = run.await {
            std::panic::resume_unwind(err.into_panic());
        }
    }
}

async fn agree_on_random_tuple_set(seed: u64) {
    let pg = Postgres::new().await;
    let mem = MemoryPermissionService::new();
    let mut rng = Lcg(seed);
    let mut written = Vec::new();
    for _ in 0..70 {
        let o = org(ORGS[rng.next(ORGS.len())]);
        let tuple = random_tuple(&mut rng);
        let a = suite::Harness::write(&pg, o, std::slice::from_ref(&tuple)).await;
        let b = mem.write(o, std::slice::from_ref(&tuple));
        assert_eq!(
            format!("{:?}", a.as_ref().err()),
            format!("{:?}", b.as_ref().err()),
            "seed {seed}: write {tuple:?}"
        );
        if a.is_ok() {
            written.push((o, tuple));
        }
    }
    assert_same_answers(&pg, &mem, seed, "after writes").await;
    for (o, tuple) in written.iter().step_by(3) {
        suite::Harness::delete(&pg, *o, std::slice::from_ref(tuple))
            .await
            .unwrap();
        mem.delete(*o, std::slice::from_ref(tuple)).unwrap();
    }
    assert_same_answers(&pg, &mem, seed, "after deletes").await;
    pg.finish().await;
}

/// Two processes whose TEST_DATABASE_URL names different databases on one server each build the
/// template at once. The advisory lock is per database, so neither waits for the other. The old
/// build dropped a fixed `_building` name, which killed the other's build; the second builder's
/// admin session parks on a scratch database this test creates and drops, never on template1 or
/// template0, whose use by any session fails every CREATE DATABASE that copies template1.
#[tokio::test]
async fn two_builders_on_different_databases_build_one_template_without_dropping_each_other() {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
    let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
    let admin_a = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone())
        .await
        .expect("connect to TEST_DATABASE_URL");
    // The second builder parks on its own scratch database, never on template1 or template0: any
    // session on those fails every CREATE DATABASE that copies template1 on this server (55006)
    // while it lasts.
    let scratch = format!("achilles_tmpl_race_scratch_{}", Uuid::now_v7().simple());
    // Tracked before the CREATE: the guard owns the scratch database from here, and the
    // synthetic template once its name exists. A panic anywhere below drops both while
    // unwinding; the explicit cleanup near the end disarms it after per-name drops.
    let mut guard = DbGuard::new(options.clone());
    guard.track(scratch.clone());
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{scratch}\"")))
        .execute(&admin_a)
        .await
        .expect("create the scratch database");
    let other = options.clone().database(&scratch);
    let admin_b = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(other.clone())
        .await
        .expect("connect to the scratch database");
    let name = format!("achilles_tmpl_race_{}", Uuid::now_v7().simple());
    guard.track(name.clone());
    // The sleep keeps both builds open at once, so the rename race really happens.
    let files = vec![
        (
            "001_table.sql".to_owned(),
            "CREATE TABLE race_marker (id int PRIMARY KEY);".to_owned(),
        ),
        (
            "002_overlap.sql".to_owned(),
            "SELECT pg_sleep(1);".to_owned(),
        ),
    ];
    // Spawned, so one builder's panic cannot drop the other mid-build, and the cleanup below
    // always runs before the panics are reported. Both handles are created before either is
    // awaited: awaiting the first spawn would run builder A to completion before B starts, and
    // B would only see the finished template.
    let a = tokio::spawn({
        let admin = admin_a.clone();
        let options = options.clone();
        let name = name.clone();
        let files = files.clone();
        async move { build_template(&admin, &options, &name, files).await }
    });
    let b = tokio::spawn({
        let admin = admin_b.clone();
        let options = other.clone();
        let name = name.clone();
        async move { build_template(&admin, &options, &name, files).await }
    });
    let (a, b) = (a.await, b.await);
    let mut has_table = false;
    if a.is_ok() && b.is_ok() {
        // Read the template before dropping it: a template accepts no connections until it is opened.
        sqlx::raw_sql(AssertSqlSafe(format!(
            "ALTER DATABASE \"{name}\" ALLOW_CONNECTIONS true"
        )))
        .execute(&admin_a)
        .await
        .expect("open the template for reading");
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone().database(&name))
            .await
            .expect("connect to the template");
        has_table = sqlx::query_scalar("SELECT to_regclass('race_marker') IS NOT NULL")
            .fetch_one(&pool)
            .await
            .expect("look for the table");
        pool.close().await;
    }
    let prefix = format!("{name}_b_");
    let leftovers: Vec<String> = sqlx::query_scalar("SELECT datname::text FROM pg_database")
        .fetch_all(&admin_a)
        .await
        .expect("list the databases")
        .into_iter()
        .filter(|db: &String| db.starts_with(&prefix))
        .collect();
    // Drop everything before the leftover assert and resume_unwind, so a failing builder or a
    // leftover build database leaves nothing behind. Each name drops on its own: one failed
    // drop is reported after all of them ran, never skipping the rest.
    for leftover in &leftovers {
        guard.track(leftover.clone());
    }
    finish_all(&mut guard, &admin_a).await;
    assert!(
        leftovers.is_empty(),
        "build databases left behind: {leftovers:?}"
    );
    if let Err(err) = a {
        std::panic::resume_unwind(err.into_panic());
    }
    if let Err(err) = b {
        std::panic::resume_unwind(err.into_panic());
    }
    assert_eq!(a.unwrap(), name, "builder on TEST_DATABASE_URL");
    assert_eq!(b.unwrap(), name, "builder on the scratch database");
    assert!(
        has_table,
        "the template holds the table from the first migration"
    );
}

/// A builder whose migration fails must drop its own build database before it panics: a failed
/// build is a bug in the migrations, not a killed process, and never leaves a `_b_` leftover.
#[tokio::test]
async fn a_builder_whose_migration_fails_drops_its_own_build_database() {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
    let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
    let admin = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone())
        .await
        .expect("connect to TEST_DATABASE_URL");
    let name = format!("achilles_tmpl_broken_{}", Uuid::now_v7().simple());
    // The guard owns the synthetic template name from here; the builder owns its `_b_`
    // build (and drops it while unwinding if it panics). A panic in this test before the
    // explicit cleanup below still drops everything tracked so far.
    let mut guard = DbGuard::new(options.clone());
    guard.track(name.clone());
    let files = vec![
        (
            "001_marker.sql".to_owned(),
            "CREATE TABLE broken_marker (id int PRIMARY KEY);".to_owned(),
        ),
        (
            "002_fail.sql".to_owned(),
            "SELECT * FROM no_such_table_broken;".to_owned(),
        ),
    ];
    // Spawned, so the builder's panic is caught and cannot skip this test's own cleanup.
    let panicked = tokio::spawn({
        let admin = admin.clone();
        let options = options.clone();
        let name = name.clone();
        async move {
            build_template(&admin, &options, &name, files).await;
        }
    })
    .await
    .is_err();
    let leftovers: Vec<String> = sqlx::query_scalar("SELECT datname::text FROM pg_database")
        .fetch_all(&admin)
        .await
        .expect("list the databases")
        .into_iter()
        .filter(|db: &String| db.starts_with(&name))
        .collect();
    // The drops run before every assert, so even a failing run leaves nothing behind.
    // Each name drops on its own: one failed drop never skips the rest.
    for leftover in &leftovers {
        guard.track(leftover.clone());
    }
    finish_all(&mut guard, &admin).await;
    assert!(panicked, "the failed migration must fail the builder");
    assert!(
        leftovers.is_empty(),
        "the failed builder left its build behind: {leftovers:?}"
    );
}

// ---- a panicking test still drops every database it created --------------------------------

async fn database_exists(admin: &PgPool, name: &str) -> bool {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)")
        .bind(name)
        .fetch_one(admin)
        .await
        .unwrap()
}

async fn admin_pool(options: &PgConnectOptions) -> PgPool {
    PgPoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone())
        .await
        .expect("connect to TEST_DATABASE_URL")
}

/// A test that panics before `finish()` leaves its database behind unless the guard drops it
/// while unwinding. The spawned task records the database name, then panics; joining it
/// proves the unwind (and the guard's drop, which joins its own cleanup thread) finished.
#[tokio::test]
async fn a_test_that_panics_drops_its_database() {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
    let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
    let (recorded, rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let db = TestDb::new().await;
        let _ = recorded.send(db.db_name().to_owned());
        panic!("simulated test failure before finish()");
    });
    let name = rx
        .await
        .expect("the spawned task records its database name");
    assert!(handle.await.is_err(), "the spawned task must panic");
    let admin = admin_pool(&options).await;
    assert!(
        !database_exists(&admin, &name).await,
        "database {name} was left behind by a panicking test"
    );
    admin.close().await;
}

/// The template race tests above guard their scratch database the same way, without
/// `TestDb`: a panic in the owning task drops it while unwinding. Current-thread, so the
/// only OS thread this test can spawn is the guard's cleanup thread.
#[tokio::test(flavor = "current_thread")]
async fn a_guarded_scratch_database_is_dropped_when_its_owner_panics() {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
    let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
    let admin = admin_pool(&options).await;
    let scratch = format!("achilles_tmpl_guard_scratch_{}", Uuid::now_v7().simple());
    // Tracked before the CREATE, and owned by the spawned task below.
    let mut guard = DbGuard::new(options.clone());
    guard.track(scratch.clone());
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{scratch}\"")))
        .execute(&admin)
        .await
        .expect("create the scratch database");
    let (recorded, rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let _guard = guard;
        let _ = recorded.send(scratch);
        panic!("simulated failure with a guarded scratch database");
    });
    let name = rx
        .await
        .expect("the spawned task records its database name");
    assert!(handle.await.is_err(), "the spawned task must panic");
    assert!(
        !database_exists(&admin, &name).await,
        "scratch database {name} was left behind by a panicking owner"
    );
    admin.close().await;
}

/// Cleanup drops each database on its own: a name whose drop fails (here an invalid
/// identifier, a SQL syntax error) must not skip the next one, on the `Drop` path and on
/// the explicit `drop_all` path alike.
#[tokio::test]
async fn a_failed_drop_does_not_skip_the_next_database() {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
    let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
    let admin = admin_pool(&options).await;
    // Each victim is tracked before it is created, so no exit path leaves it behind:
    // on the Drop path a second guard owns it through the assert and an explicit
    // cleanup drop runs before the assert can fail the test.
    let victim = format!("achilles_test_guard_victim_{}", Uuid::now_v7().simple());
    let mut guard = DbGuard::new(options.clone());
    guard.track("invalid\"name");
    guard.track(victim.clone());
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{victim}\"")))
        .execute(&admin)
        .await
        .expect("create the guard victim database");
    drop(guard);
    let gone = !database_exists(&admin, &victim).await;
    let mut cleanup = DbGuard::new(options.clone());
    cleanup.track(victim.clone());
    let _ = cleanup.drop_all(&admin).await;
    cleanup.disarm();
    assert!(
        gone,
        "database {victim} survived a failed drop before it (Drop path)"
    );
    let victim = format!("achilles_test_guard_victim_{}", Uuid::now_v7().simple());
    let mut guard = DbGuard::new(options.clone());
    guard.track("invalid\"name");
    guard.track(victim.clone());
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{victim}\"")))
        .execute(&admin)
        .await
        .expect("create the guard victim database");
    let failures = guard.drop_all(&admin).await;
    assert_eq!(
        failures.len(),
        1,
        "only the invalid name fails: {failures:?}"
    );
    // The guard still owns the victim here: if this assert fails, its Drop retries.
    assert!(
        !database_exists(&admin, &victim).await,
        "database {victim} survived a failed drop before it (drop_all path)"
    );
    guard.disarm();
    admin.close().await;
}
