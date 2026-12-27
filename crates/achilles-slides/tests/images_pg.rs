#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! PostgreSQL acceptance test of the picture check of a live deck: a picture must be registered on
//! the deck that names it. Needs `--features pg-tests` and TEST_DATABASE_URL.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::BTreeSet;

use achilles_crdt::{BlobCheckError, CrdtAssetHandler};
use achilles_slides::SlidesHandler;
use pg::TestDb;
use sqlx::PgPool;
use uuid::Uuid;

async fn organization(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Picture Check Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn member(pool: &PgPool, org: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO users (id, display_name, status) VALUES ($1, 'Owner', 'invited')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn deck(pool: &PgPool, org: Uuid, owner: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, 'slide', 'Deck', $3)",
    )
    .bind(id)
    .bind(org)
    .bind(owner)
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn blob(pool: &PgPool, org: Uuid, status: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, storage_key, \
         expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 16, 'image/png', 'picture.png', $4, CASE WHEN $4 = 'ready' THEN $5 END, \
         now() + interval '1 hour', CASE WHEN $4 = 'ready' THEN now() END)",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(status)
    .bind(format!("blobs/{org}/{id}"))
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn register(pool: &PgPool, org: Uuid, deck: Uuid, blob: Uuid) {
    sqlx::query(
        "INSERT INTO workspace_asset_images (org_id, asset_id, blob_id, width, height) \
         VALUES ($1, $2, $3, 640, 480)",
    )
    .bind(org)
    .bind(deck)
    .bind(blob)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_picture_must_be_registered_on_the_deck_that_names_it() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let (org, other_org) = (organization(pool).await, organization(pool).await);
    let owner = member(pool, org).await;
    let (this, that) = (deck(pool, org, owner).await, deck(pool, org, owner).await);

    let registered = blob(pool, org, "ready").await;
    let pending = blob(pool, org, "pending").await;
    let elsewhere = blob(pool, org, "ready").await;
    let unregistered = blob(pool, org, "ready").await;
    register(pool, org, this, registered).await;
    register(pool, org, this, pending).await;
    register(pool, org, that, elsewhere).await;

    let handler = SlidesHandler::with_database(pool.clone());
    let ask = async |org: Uuid, ids: &[Uuid]| {
        let ids: BTreeSet<Uuid> = ids.iter().copied().collect();
        handler.check_asset_blobs(org, this, &ids).await
    };
    assert_eq!(ask(org, &[]).await, Ok(()));
    assert_eq!(ask(org, &[registered, pending]).await, Ok(()));
    let refused = Err(BlobCheckError::NotInOrg);
    assert_eq!(ask(org, &[registered, elsewhere]).await, refused);
    assert_eq!(ask(org, &[unregistered]).await, refused);
    assert_eq!(ask(org, &[Uuid::now_v7()]).await, refused);
    assert_eq!(ask(other_org, &[registered]).await, refused);
    drop(handler);
    db.finish().await;
}
