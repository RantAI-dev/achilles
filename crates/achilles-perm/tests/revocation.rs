#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Post-commit `permission.revoked` outbox event contract tests for `PgTupleWriter::delete`.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`; `scripts/contract.sh` runs it.
//! Written by the lead before the build; do not edit to make a test pass.

#[path = "support/pg.rs"]
mod pg;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_audit::{Actor, ActorType, AuditContext};
use achilles_core::request_id::RequestId;
use achilles_db::BoxFuture;
use achilles_db::outbox::{
    ClaimedOutboxRow, Delivery, Fanout, OutboxAggregateHandler, OutboxError, OutboxRouter,
    RealtimeEvent, process_outbox_batch, run_dispatcher,
};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PgTupleWriter, Relation, Subject, SubjectType, Tuple,
    TupleSubject, Userset,
};
use pg::TestDb;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

fn org(n: u128) -> OrgId {
    OrgId::new(Uuid::from_u128(0x0a00_0000 + n)).unwrap()
}

fn id(n: u128) -> Uuid {
    Uuid::from_u128(n)
}

fn subject(kind: SubjectType, n: u128) -> Subject {
    Subject::new(kind, id(n)).unwrap()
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

fn actor_ctx() -> AuditContext {
    AuditContext {
        actor: Actor::new(ActorType::User, id(999)).unwrap(),
        request_id: Some(RequestId::from_header(Some("req-w41-rev"))),
    }
}

#[derive(Default)]
struct RecordingFanout(Mutex<Vec<(Uuid, Uuid, RealtimeEvent)>>);

impl Fanout for RecordingFanout {
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: RealtimeEvent) {
        self.0.lock().unwrap().push((org_id, user_id, event));
    }
}

#[tokio::test]
async fn delete_writes_permission_revoked_outbox_rows_for_all_subject_shapes() {
    let db = TestDb::new().await;
    let org_id = org(1);
    let asset = obj("asset", 10);
    let space = obj("space", 20);
    let team = obj("team", 30);
    let group = obj("group", 40);

    let tuples = [
        grant(&asset, "editor", subject(SubjectType::User, 101)),
        grant(&asset, "viewer", subject(SubjectType::Guest, 102)),
        grant(&group, "member", subject(SubjectType::User, 103)),
        grant_set(&space, "editor", &team, "member"),
        link(&asset, "parent", &space),
    ];

    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, org_id, &actor_ctx(), &tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    // Capture the stored tuple ids before deleting so we can assert aggregate_id == tuple_id.
    type StoredTupleRow = (String, Uuid, String, String, Uuid, Option<String>, Uuid);
    let stored_ids: Vec<StoredTupleRow> = sqlx::query_as(
        "SELECT object_type, object_id, relation, subject_type, subject_id, subject_relation, id \
             FROM permission_tuples WHERE org_id = $1",
    )
    .bind(org_id.as_uuid())
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(stored_ids.len(), 5);

    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::delete(&mut tx, org_id, &actor_ctx(), &tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let rows = sqlx::query(
        "SELECT org_id, event_type, aggregate_type, aggregate_id, delivery_mode, \
                target_org_id, target_user_id, status, payload \
         FROM outbox_events \
         ORDER BY id ASC",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 5, "one outbox row per deleted tuple");

    let expected_shapes = [
        (
            "asset",
            asset.id(),
            "editor",
            "principal",
            "user",
            id(101),
            None::<&str>,
        ),
        (
            "asset",
            asset.id(),
            "viewer",
            "principal",
            "guest",
            id(102),
            None,
        ),
        (
            "group",
            group.id(),
            "member",
            "principal",
            "user",
            id(103),
            None,
        ),
        (
            "space",
            space.id(),
            "editor",
            "userset",
            "team",
            team.id(),
            Some("member"),
        ),
        (
            "asset",
            asset.id(),
            "parent",
            "object",
            "space",
            space.id(),
            None,
        ),
    ];

    for (
        row,
        (object_type, object_id, relation, subject_kind, subject_type, subject_id, subject_rel),
    ) in rows.iter().zip(expected_shapes)
    {
        let expected_tuple_id = stored_ids
            .iter()
            .find(|(ot, oi, r, st, si, sr, _)| {
                ot == object_type
                    && *oi == object_id
                    && r == relation
                    && st == subject_type
                    && *si == subject_id
                    && sr.as_deref() == subject_rel
            })
            .expect("matching tuple id")
            .6;

        assert_eq!(row.get::<Option<Uuid>, _>("org_id"), Some(org_id.as_uuid()));
        assert_eq!(row.get::<String, _>("event_type"), "permission.revoked");
        assert_eq!(row.get::<String, _>("aggregate_type"), "permission_tuple");
        assert_eq!(row.get::<Uuid, _>("aggregate_id"), expected_tuple_id);
        assert_eq!(row.get::<String, _>("delivery_mode"), "aggregate");
        assert_eq!(row.get::<Option<Uuid>, _>("target_org_id"), None);
        assert_eq!(row.get::<Option<Uuid>, _>("target_user_id"), None);
        assert_eq!(row.get::<String, _>("status"), "pending");

        let payload: Value = row.get("payload");
        assert_eq!(
            payload,
            json!({
                "tupleId": expected_tuple_id.hyphenated().to_string(),
                "orgId": org_id.as_uuid().hyphenated().to_string(),
                "objectType": object_type,
                "objectId": object_id.hyphenated().to_string(),
                "relation": relation,
                "subjectKind": subject_kind,
                "subjectType": subject_type,
                "subjectId": subject_id.hyphenated().to_string(),
                "subjectRelation": subject_rel,
            })
        );
    }

    db.finish().await;
}

#[tokio::test]
async fn missing_delete_and_batch_duplicates_write_no_extra_outbox_rows() {
    let db = TestDb::new().await;
    let org_id = org(1);
    let tuple = grant(&obj("doc", 1), "viewer", subject(SubjectType::User, 10));

    // Deleting a missing tuple writes neither audit nor outbox rows.
    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::delete(&mut tx, org_id, &actor_ctx(), std::slice::from_ref(&tuple))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(count, 0);

    // Grant once, then delete the same tuple twice in one batch -> exactly one outbox row.
    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, org_id, &actor_ctx(), std::slice::from_ref(&tuple))
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::delete(
        &mut tx,
        org_id,
        &actor_ctx(),
        &[tuple.clone(), tuple.clone()],
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(count, 1);

    // Deleting again writes no additional outbox row.
    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::delete(&mut tx, org_id, &actor_ctx(), &[tuple])
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(count, 1);

    db.finish().await;
}

#[tokio::test]
async fn rolled_back_delete_writes_no_outbox_or_audit_rows() {
    let db = TestDb::new().await;
    let org_id = org(1);
    let tuple = grant(&obj("doc", 1), "viewer", subject(SubjectType::User, 10));

    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, org_id, &actor_ctx(), std::slice::from_ref(&tuple))
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::delete(&mut tx, org_id, &actor_ctx(), &[tuple])
        .await
        .unwrap();
    tx.rollback().await.unwrap();

    let tuples_left: i64 = sqlx::query_scalar("SELECT count(*) FROM permission_tuples")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    let revoke_audits: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_logs WHERE action = 'permission.revoked'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    let outbox_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(tuples_left, 1);
    assert_eq!(revoke_audits, 0);
    assert_eq!(outbox_rows, 0);

    db.finish().await;
}

#[tokio::test]
async fn write_emits_no_outbox_rows() {
    let db = TestDb::new().await;
    let org_id = org(1);
    let tuples = [
        grant(&obj("doc", 1), "viewer", subject(SubjectType::User, 10)),
        grant(&obj("group", 2), "member", subject(SubjectType::User, 10)),
        link(&obj("doc", 1), "parent", &obj("space", 3)),
    ];

    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, org_id, &actor_ctx(), &tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let outbox_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(outbox_rows, 0);

    db.finish().await;
}

/// A `permission_tuple` handler that finds no recipients: the row still publishes and wakes
/// `claimed`, with zero fanout.
struct NoRecipientHandler;

impl OutboxAggregateHandler for NoRecipientHandler {
    fn aggregate_type(&self) -> &'static str {
        "permission_tuple"
    }

    fn deliveries<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move { Ok(Vec::new()) })
    }
}

#[tokio::test]
async fn dispatcher_publishes_permission_revoked_with_no_recipients_zero_fanout_and_wakes_claimed()
{
    let db = TestDb::new().await;
    let org_id = org(1);
    let t1 = grant(&obj("doc", 1), "viewer", subject(SubjectType::User, 10));
    let t2 = grant(&obj("group", 2), "member", subject(SubjectType::User, 11));

    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, org_id, &actor_ctx(), &[t1.clone(), t2.clone()])
        .await
        .unwrap();
    tx.commit().await.unwrap();

    // 1. Direct batch processing publishes t1 with zero fanout calls when no one is a recipient.
    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::delete(&mut tx, org_id, &actor_ctx(), &[t1])
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let router = OutboxRouter::new()
        .register(Arc::new(NoRecipientHandler))
        .unwrap();
    let fanout = Arc::new(RecordingFanout::default());
    let outcome = process_outbox_batch(&db.pool, &router, fanout.as_ref(), 10)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert_eq!(outcome.progressed, 1);
    assert!(
        fanout.0.lock().unwrap().is_empty(),
        "a revocation with no recipients must emit zero gateway frames"
    );
    let status: String = sqlx::query_scalar("SELECT status FROM outbox_events")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(status, "published");

    // 2. Background run_dispatcher wakes on outbox_wake after commit and signals `claimed`.
    let wake = Arc::new(Notify::new());
    let claimed = Arc::new(Notify::new());
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handle = tokio::spawn(run_dispatcher(
        db.pool.clone(),
        Arc::new(
            OutboxRouter::new()
                .register(Arc::new(NoRecipientHandler))
                .unwrap(),
        ),
        Arc::clone(&wake),
        Arc::clone(&claimed),
        Arc::clone(&fanout) as Arc<dyn Fanout>,
        shutdown_rx,
    ));

    // Register notified waiter before committing and waking so we never miss the permit.
    let claimed_notified = claimed.notified();
    tokio::pin!(claimed_notified);

    let mut tx = db.pool.begin().await.unwrap();
    PgTupleWriter::delete(&mut tx, org_id, &actor_ctx(), &[t2])
        .await
        .unwrap();
    tx.commit().await.unwrap();
    wake.notify_one();

    tokio::time::timeout(Duration::from_secs(2), claimed_notified)
        .await
        .expect("dispatcher must claim the revoked row and wake `claimed`");

    let _ = shutdown_tx.send(true);
    handle.await.unwrap();

    let pending: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox_events WHERE status <> 'published'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(pending, 0);
    assert!(fanout.0.lock().unwrap().is_empty());

    db.finish().await;
}
