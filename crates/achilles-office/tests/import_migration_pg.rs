#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The columns the worker loop added to `office_import_jobs`: what rows from before get, that the
//! statements of the version before still run, and what the checks refuse. Needs
//! `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use pg::TestDb;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgPool, Row};
use uuid::Uuid;

const MIGRATION: &str =
    include_str!("../../../migrations/20270203090000_office_import_jobs_worker.sql");

/// Puts the table back as the version before left it.
const UNDO: &str = "\
    DROP INDEX idx_office_import_jobs_queued_created_at_id; \
    DROP INDEX idx_office_import_jobs_active_created_by_status; \
    ALTER TABLE office_import_jobs \
        DROP COLUMN title, DROP COLUMN dropped, DROP COLUMN attempts";

async fn owner(pool: &PgPool) -> (Uuid, Uuid) {
    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Office Org')")
        .bind(org)
        .execute(pool)
        .await
        .unwrap();
    let person = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Office Person', 'test-hash', 'active')",
    )
    .bind(person)
    .execute(pool)
    .await
    .unwrap();
    (org, person)
}

/// A finished job, written with the columns the version before knows.
async fn old_job(pool: &PgPool, org: Uuid, person: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO office_import_jobs \
         (id, org_id, created_by, source_blob_id, format, target_space_id, status, request_id, \
          active_source_blob_id) \
         VALUES ($1, $2, $3, $4, 'xlsx', NULL, 'cancelled', 'req-old', NULL)",
    )
    .bind(id)
    .bind(org)
    .bind(person)
    .bind(Uuid::now_v7())
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn new_columns(pool: &PgPool, id: Uuid) -> (String, Value, i16) {
    let row = sqlx::query("SELECT title, dropped, attempts FROM office_import_jobs WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap();
    (row.get("title"), row.get("dropped"), row.get("attempts"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rows_from_before_get_the_defaults_and_old_statements_still_run() {
    let db = TestDb::new().await;
    sqlx::raw_sql(UNDO).execute(&db.pool).await.unwrap();
    let (org, person) = owner(&db.pool).await;
    let before = old_job(&db.pool, org, person).await;

    sqlx::raw_sql(MIGRATION).execute(&db.pool).await.unwrap();

    assert_eq!(
        new_columns(&db.pool, before).await,
        (String::new(), json!([]), 0)
    );
    // The same insert, after the migration.
    let after = old_job(&db.pool, org, person).await;
    assert_eq!(
        new_columns(&db.pool, after).await,
        (String::new(), json!([]), 0)
    );
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_checks_refuse_what_no_route_writes() {
    let db = TestDb::new().await;
    let (org, person) = owner(&db.pool).await;
    let id = old_job(&db.pool, org, person).await;

    for assignment in [
        "title = repeat('a', 256)",
        "title = E'two\\nlines'",
        "dropped = '{}'::jsonb",
        "attempts = -1",
    ] {
        let error = sqlx::raw_sql(AssertSqlSafe(format!(
            "UPDATE office_import_jobs SET {assignment} WHERE id = '{id}'"
        )))
        .execute(&db.pool)
        .await
        .expect_err(assignment);
        assert!(
            matches!(&error, sqlx::Error::Database(db) if db.code().as_deref() == Some("23514")),
            "{assignment}: {error:?}"
        );
    }
    sqlx::query(
        "UPDATE office_import_jobs SET title = repeat('a', 255), attempts = 3, \
         dropped = '[{\"feature\": \"charts\", \"count\": 3}]' WHERE id = $1",
    )
    .bind(id)
    .execute(&db.pool)
    .await
    .unwrap();
    db.finish().await;
}
