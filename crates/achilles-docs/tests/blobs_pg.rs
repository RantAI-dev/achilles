#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! PostgreSQL acceptance tests of the Docs blob check (W4-3 PR A, plan item 6). Needs
//! `--features pg-tests` and TEST_DATABASE_URL. Written before the build; do not edit to make a test
//! pass.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::BTreeSet;

use achilles_crdt::{BlobCheckError, CrdtAssetHandler};
use achilles_docs::DocsHandler;
use pg::TestDb;
use sqlx::PgPool;
use uuid::Uuid;

/// An organization with a fresh id, seeded as the achilles-crdt acceptance support seeds one.
async fn seed_org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Blob Check Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

/// A ready blob of `org`, seeded as the achilles-crdt acceptance support seeds one.
async fn seed_blob(pool: &PgPool, org: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, storage_key, \
         expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 16, 'image/png', 'picture.png', 'ready', $4, now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(format!("blobs/{org}/{id}"))
    .execute(pool)
    .await
    .unwrap();
    id
}

#[tokio::test]
async fn check_blobs_is_ok_for_the_organizations_own_blob_ids() {
    let db = TestDb::new().await;
    let org = seed_org(&db.pool).await;
    let first = seed_blob(&db.pool, org).await;
    let second = seed_blob(&db.pool, org).await;
    let handler = DocsHandler::new(db.pool.clone());
    let ids = BTreeSet::from([first, second]);
    assert_eq!(handler.check_blobs(org, &ids).await, Ok(()));
    drop(handler);
    db.finish().await;
}

#[tokio::test]
async fn check_blobs_refuses_a_blob_of_another_org_and_an_id_that_does_not_exist() {
    let db = TestDb::new().await;
    let org = seed_org(&db.pool).await;
    let other = seed_org(&db.pool).await;
    let own = seed_blob(&db.pool, org).await;
    let foreign = seed_blob(&db.pool, other).await;
    let handler = DocsHandler::new(db.pool.clone());
    let with_foreign = BTreeSet::from([own, foreign]);
    assert_eq!(
        handler.check_blobs(org, &with_foreign).await,
        Err(BlobCheckError::NotInOrg)
    );
    let with_missing = BTreeSet::from([own, Uuid::now_v7()]);
    assert_eq!(
        handler.check_blobs(org, &with_missing).await,
        Err(BlobCheckError::NotInOrg)
    );
    drop(handler);
    db.finish().await;
}
