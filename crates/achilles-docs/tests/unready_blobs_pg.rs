#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! A Doc may name a blob that is not `ready`, one uploaded in parts included, as it may name a
//! pending single upload: the check is about the organization, not the bytes.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "../../achilles-blobs/tests/support/unready.rs"]
mod unready;

use std::collections::BTreeSet;

use achilles_crdt::CrdtAssetHandler;
use achilles_docs::DocsHandler;
use pg::TestDb;
use uuid::Uuid;

use unready::{Unready, unready_blob};

#[tokio::test]
async fn check_blobs_accepts_every_unready_blob_of_the_organization() {
    let db = TestDb::new().await;
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Blob Check Org')")
        .bind(org)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Writer', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(&db.pool)
    .await
    .unwrap();
    let mut ids = BTreeSet::new();
    for kind in Unready::ALL {
        ids.insert(unready_blob(&db.pool, org, user, kind).await);
    }
    let handler = DocsHandler::new(db.pool.clone());
    assert_eq!(handler.check_blobs(org, &ids).await, Ok(()));
    drop(handler);
    db.finish().await;
}
