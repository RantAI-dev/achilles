#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `record` and the append-only `audit_logs` table against PostgreSQL. Needs `--features pg-tests`
//! and `TEST_DATABASE_URL`; `scripts/contract.sh` runs it.
//! Written by the lead before the build; do not edit to make a test pass.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use achilles_audit::{Actor, ActorType, AuditError, AuditEvent, Outcome, record};
use achilles_core::request_id::RequestId;
use pg::TestDb;
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

fn event() -> AuditEvent {
    AuditEvent {
        org_id: Some(Uuid::from_u128(1)),
        actor: Actor::new(ActorType::User, Uuid::from_u128(2)).unwrap(),
        request_id: Some(RequestId::from_header(Some("req-audit-1"))),
        action: "member.invited".to_owned(),
        object_type: Some("org".to_owned()),
        object_id: Some(Uuid::from_u128(1)),
        outcome: Outcome::Succeeded,
        metadata: json!({ "role": "member" }),
    }
}

async fn rows(db: &TestDb) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_logs")
        .fetch_one(&db.pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn record_appends_one_row_and_returns_a_v7_id() {
    let db = TestDb::new().await;
    let mut conn = db.pool.acquire().await.unwrap();
    let id = record(&mut conn, &event()).await.unwrap();
    assert_eq!(id.get_version_num(), 7);
    let row = sqlx::query(
        "SELECT org_id, actor_type, actor_id, request_id, action, object_type, object_id, outcome, \
         metadata->>'role' AS role, created_at = updated_at AS same_time FROM audit_logs WHERE id = $1",
    )
    .bind(id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        row.get::<Option<Uuid>, _>("org_id"),
        Some(Uuid::from_u128(1))
    );
    assert_eq!(row.get::<String, _>("actor_type"), "user");
    assert_eq!(
        row.get::<Option<Uuid>, _>("actor_id"),
        Some(Uuid::from_u128(2))
    );
    assert_eq!(
        row.get::<Option<String>, _>("request_id").as_deref(),
        Some("req-audit-1")
    );
    assert_eq!(row.get::<String, _>("action"), "member.invited");
    assert_eq!(
        row.get::<Option<String>, _>("object_type").as_deref(),
        Some("org")
    );
    assert_eq!(
        row.get::<Option<Uuid>, _>("object_id"),
        Some(Uuid::from_u128(1))
    );
    assert_eq!(row.get::<String, _>("outcome"), "succeeded");
    assert_eq!(
        row.get::<Option<String>, _>("role").as_deref(),
        Some("member")
    );
    assert!(row.get::<bool, _>("same_time"));
    drop(conn);
    db.finish().await;
}

#[tokio::test]
async fn org_may_be_null_and_system_has_no_actor_id() {
    let db = TestDb::new().await;
    let mut conn = db.pool.acquire().await.unwrap();
    let id = record(
        &mut conn,
        &AuditEvent {
            org_id: None,
            actor: Actor::system(),
            request_id: None,
            action: "session.login_failed".to_owned(),
            object_type: None,
            object_id: None,
            outcome: Outcome::Failed,
            metadata: json!({}),
        },
    )
    .await
    .unwrap();
    let (org_id, actor_type, actor_id): (Option<Uuid>, String, Option<Uuid>) =
        sqlx::query_as("SELECT org_id, actor_type, actor_id FROM audit_logs WHERE id = $1")
            .bind(id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(
        (org_id, actor_type.as_str(), actor_id),
        (None, "system", None)
    );
    drop(conn);
    db.finish().await;
}

#[tokio::test]
async fn invalid_events_are_rejected_before_writing() {
    let db = TestDb::new().await;
    let mut conn = db.pool.acquire().await.unwrap();
    let mut bad = Vec::new();
    for action in [
        "",
        "permission",
        "permission.",
        ".granted",
        "Permission.granted",
        "COPILOT_RETRIEVAL_BLOCKED",
        "permission granted",
        "permission.granted!",
    ] {
        bad.push(AuditEvent {
            action: action.to_owned(),
            ..event()
        });
    }
    bad.push(AuditEvent {
        org_id: Some(Uuid::nil()),
        ..event()
    });
    bad.push(AuditEvent {
        object_id: Some(Uuid::nil()),
        ..event()
    });
    bad.push(AuditEvent {
        object_type: None,
        ..event()
    }); // an object id without its type
    bad.push(AuditEvent {
        object_type: Some("Org".to_owned()),
        ..event()
    });
    bad.push(AuditEvent {
        metadata: json!(["not", "an", "object"]),
        ..event()
    });
    for e in bad {
        let result = record(&mut conn, &e).await;
        assert!(
            matches!(result, Err(AuditError::InvalidInput(_))),
            "{e:?}: {result:?}"
        );
    }
    drop(conn);
    assert_eq!(rows(&db).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn record_in_a_rolled_back_transaction_leaves_nothing() {
    let db = TestDb::new().await;
    let mut tx = db.pool.begin().await.unwrap();
    record(&mut tx, &event()).await.unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(rows(&db).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn audit_logs_refuses_update_delete_and_truncate() {
    let db = TestDb::new().await;
    let mut conn = db.pool.acquire().await.unwrap();
    let id = record(&mut conn, &event()).await.unwrap();
    drop(conn);
    for sql in [
        "UPDATE audit_logs SET outcome = 'failed'",
        "UPDATE audit_logs SET outcome = 'failed' WHERE false",
        "DELETE FROM audit_logs",
        "DELETE FROM audit_logs WHERE false",
        "TRUNCATE audit_logs",
    ] {
        let result = sqlx::query(sql).execute(&db.pool).await;
        assert!(result.is_err(), "{sql} succeeded");
    }
    let outcome: String = sqlx::query_scalar("SELECT outcome FROM audit_logs WHERE id = $1")
        .bind(id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(outcome, "succeeded");
    assert_eq!(rows(&db).await, 1);
    db.finish().await;
}

#[tokio::test]
async fn schema_checks_reject_rows_that_skip_record() {
    let db = TestDb::new().await;
    // (actor_type, actor_id, action, outcome)
    let bad: [(&str, Option<Uuid>, &str, &str); 6] = [
        ("system", Some(Uuid::from_u128(1)), "a.b", "succeeded"), // system with an id
        ("user", None, "a.b", "succeeded"),                       // user without an id
        ("robot", Some(Uuid::from_u128(1)), "a.b", "succeeded"),  // unknown actor type
        ("user", Some(Uuid::from_u128(1)), "A_B", "succeeded"),   // bad action
        ("user", Some(Uuid::from_u128(1)), "a.b", "ok"),          // unknown outcome
        ("user", Some(Uuid::nil()), "a.b", "succeeded"),          // nil actor
    ];
    for (actor_type, actor_id, action, outcome) in bad {
        let result = sqlx::query(
            "INSERT INTO audit_logs (id, actor_type, actor_id, action, outcome) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(actor_type)
        .bind(actor_id)
        .bind(action)
        .bind(outcome)
        .execute(&db.pool)
        .await;
        assert!(
            result.is_err(),
            "accepted {actor_type} {actor_id:?} {action} {outcome}"
        );
    }
    assert_eq!(rows(&db).await, 0);
    db.finish().await;
}
