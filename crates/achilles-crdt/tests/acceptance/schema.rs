//! Acceptance items 9 to 15 of plan section 5: the schema rules. They are plain SQL, so they pass
//! at slice TA's commit against the migration alone. Written by slice TA before the build; do not
//! edit to make a test pass.

use sqlx::PgPool;
use uuid::Uuid;

use crate::support::{self, HeadSeed, Snap, TestDb};

/// The tables that hold rows of one org, apart from the orphan-key table, which keeps them.
const ORG_TABLES: [&str; 5] = [
    "crdt_heads",
    "crdt_updates",
    "crdt_snapshots",
    "crdt_snapshot_payloads",
    "crdt_snapshot_blob_pins",
];

async fn orphan_keys_with(pool: &PgPool, storage_key: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM crdt_snapshot_orphan_keys WHERE storage_key = $1")
        .bind(storage_key)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Item 10 helper: an org with a head on a checkpoint, a working snapshot, two updates, a pinned
/// blob, an S3 named snapshot and payloads.
struct Seeded {
    org: Uuid,
    s3_key: String,
}

async fn seed_every_object(pool: &PgPool) -> Seeded {
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let blob = support::blob(pool, org, 512).await;

    let working = support::insert_snapshot(pool, &Snap::new(org, asset, "working", 4)).await;
    support::insert_payload(pool, org, asset, working, b"abcd").await;

    let checkpoint = support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 4)).await;
    support::insert_payload(pool, org, asset, checkpoint, b"efgh").await;

    let s3 = Snap::new(org, asset, "checkpoint", 9)
        .named("Release 1.0")
        .in_s3();
    let s3_key = s3.key.clone().unwrap_or_default();
    support::insert_snapshot(pool, &s3).await;

    support::insert_head(
        pool,
        org,
        asset,
        HeadSeed {
            generation: 1,
            last_seq: 2,
            compacted_seq: 0,
            current: Some(checkpoint),
        },
    )
    .await;
    support::try_insert_update(pool, org, asset, 1, 1, &support::key_update("a", "1"))
        .await
        .unwrap();
    support::try_insert_update(pool, org, asset, 1, 2, &support::key_update("b", "2"))
        .await
        .unwrap();
    support::insert_pin(pool, org, asset, checkpoint, blob).await;
    Seeded { org, s3_key }
}

#[tokio::test]
async fn current_head_snapshot_cannot_be_deleted_but_other_snapshots_can() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let current = support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 4)).await;
    let other = support::insert_snapshot(pool, &Snap::new(org, asset, "working", 4)).await;
    support::insert_head(
        pool,
        org,
        asset,
        HeadSeed {
            current: Some(current),
            ..HeadSeed::empty()
        },
    )
    .await;

    let result = sqlx::query("DELETE FROM crdt_snapshots WHERE id = $1")
        .bind(current)
        .execute(pool)
        .await;
    support::expect_sqlstate(result, "23503");

    let deleted = sqlx::query("DELETE FROM crdt_snapshots WHERE id = $1")
        .bind(other)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(deleted.rows_affected(), 1);
    db.finish().await;
}

#[tokio::test]
async fn organization_delete_cascades_every_crdt_row_and_keeps_the_orphan_key() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let gone = seed_every_object(pool).await;
    let kept = seed_every_object(pool).await;

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(gone.org)
        .execute(pool)
        .await
        .unwrap();

    for table in ORG_TABLES {
        assert_eq!(
            support::rows(pool, table, gone.org).await,
            0,
            "{table} of the deleted org"
        );
    }
    assert_eq!(orphan_keys_with(pool, &gone.s3_key).await, 1);
    assert_eq!(
        support::rows(pool, "crdt_snapshot_orphan_keys", gone.org).await,
        1
    );

    assert_eq!(support::rows(pool, "crdt_heads", kept.org).await, 1);
    assert_eq!(support::rows(pool, "crdt_updates", kept.org).await, 2);
    assert_eq!(support::rows(pool, "crdt_snapshots", kept.org).await, 3);
    assert_eq!(
        support::rows(pool, "crdt_snapshot_payloads", kept.org).await,
        2
    );
    assert_eq!(
        support::rows(pool, "crdt_snapshot_blob_pins", kept.org).await,
        1
    );
    assert_eq!(orphan_keys_with(pool, &kept.s3_key).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn deleting_a_keyed_snapshot_queues_its_key_and_a_null_key_queues_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;

    let keyed = Snap::new(org, asset, "checkpoint", 9)
        .named("Keyed")
        .in_s3();
    let keyed_key = keyed.key.clone().unwrap_or_default();
    let keyed_id = support::insert_snapshot(pool, &keyed).await;
    sqlx::query("DELETE FROM crdt_snapshots WHERE id = $1")
        .bind(keyed_id)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(orphan_keys_with(pool, &keyed_key).await, 1);

    let before = support::rows(pool, "crdt_snapshot_orphan_keys", org).await;
    let plain = support::insert_snapshot(pool, &Snap::new(org, asset, "working", 4)).await;
    sqlx::query("DELETE FROM crdt_snapshots WHERE id = $1")
        .bind(plain)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(
        support::rows(pool, "crdt_snapshot_orphan_keys", org).await,
        before
    );

    // A key is set once: changing it, or moving the snapshot back to pg, is refused and queues
    // nothing.
    let moved = Snap::new(org, asset, "checkpoint", 9).in_s3();
    let moved_key = moved.key.clone().unwrap_or_default();
    let moved_id = support::insert_snapshot(pool, &moved).await;
    let changed = sqlx::query("UPDATE crdt_snapshots SET storage_key = $2 WHERE id = $1")
        .bind(moved_id)
        .bind(format!("crdt-snapshots/{org}/elsewhere.zst"))
        .execute(pool)
        .await;
    support::expect_sqlstate(changed, "23514");
    let back_to_pg = sqlx::query(
        "UPDATE crdt_snapshots SET storage_backend = 'pg', storage_key = NULL WHERE id = $1",
    )
    .bind(moved_id)
    .execute(pool)
    .await;
    support::expect_sqlstate(back_to_pg, "23514");
    assert_eq!(orphan_keys_with(pool, &moved_key).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn snapshot_content_refuses_every_change_with_23514() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let other_org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let other_asset = support::asset(pool, org, owner, "doc").await;
    let snap = support::insert_snapshot(pool, &Snap::new(org, asset, "working", 4)).await;

    let sha = sqlx::query("UPDATE crdt_snapshots SET sha256 = $2 WHERE id = $1")
        .bind(snap)
        .bind(vec![9_u8; 32])
        .execute(pool)
        .await;
    support::expect_sqlstate(sha, "23514");
    let size = sqlx::query("UPDATE crdt_snapshots SET size_bytes = size_bytes + 1 WHERE id = $1")
        .bind(snap)
        .execute(pool)
        .await;
    support::expect_sqlstate(size, "23514");
    let compacted =
        sqlx::query("UPDATE crdt_snapshots SET compacted_seq = compacted_seq + 1 WHERE id = $1")
            .bind(snap)
            .execute(pool)
            .await;
    support::expect_sqlstate(compacted, "23514");
    let generation =
        sqlx::query("UPDATE crdt_snapshots SET generation = generation + 1 WHERE id = $1")
            .bind(snap)
            .execute(pool)
            .await;
    support::expect_sqlstate(generation, "23514");
    let asset_change = sqlx::query("UPDATE crdt_snapshots SET asset_id = $2 WHERE id = $1")
        .bind(snap)
        .bind(other_asset)
        .execute(pool)
        .await;
    support::expect_sqlstate(asset_change, "23514");
    let org_change = sqlx::query("UPDATE crdt_snapshots SET org_id = $2 WHERE id = $1")
        .bind(snap)
        .bind(other_org)
        .execute(pool)
        .await;
    support::expect_sqlstate(org_change, "23514");
    db.finish().await;
}

#[tokio::test]
async fn snapshot_kind_moves_forward_only_and_a_name_needs_named() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let snap = support::insert_snapshot(pool, &Snap::new(org, asset, "working", 4)).await;

    sqlx::query("UPDATE crdt_snapshots SET kind = 'checkpoint' WHERE id = $1")
        .bind(snap)
        .execute(pool)
        .await
        .unwrap();
    let backward = sqlx::query("UPDATE crdt_snapshots SET kind = 'working' WHERE id = $1")
        .bind(snap)
        .execute(pool)
        .await;
    support::expect_sqlstate(backward, "23514");

    sqlx::query("UPDATE crdt_snapshots SET kind = 'named', name = 'Release 1.0' WHERE id = $1")
        .bind(snap)
        .execute(pool)
        .await
        .unwrap();
    let unnamed_back =
        sqlx::query("UPDATE crdt_snapshots SET kind = 'checkpoint', name = NULL WHERE id = $1")
            .bind(snap)
            .execute(pool)
            .await;
    support::expect_sqlstate(unnamed_back, "23514");

    let named_without_name =
        support::try_insert_snapshot(pool, &Snap::new(org, asset, "named", 4)).await;
    support::expect_sqlstate(named_without_name, "23514");
    db.finish().await;
}

#[tokio::test]
async fn tiering_moves_pg_to_s3_with_its_own_key_and_refuses_other_keys() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let other_org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let checkpoint = support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 4)).await;

    sqlx::query("UPDATE crdt_snapshots SET storage_backend = 's3', storage_key = $2 WHERE id = $1")
        .bind(checkpoint)
        .bind(support::storage_key(org, checkpoint))
        .execute(pool)
        .await
        .unwrap();

    // A checkpoint, so only the key-format CHECK can refuse it (a working row in s3 is refused
    // by another CHECK first).
    let checkpoint_s3 = Snap::new(org, asset, "checkpoint", 4).in_s3();
    let wrong_org_key = Snap {
        key: Some(support::storage_key(other_org, checkpoint_s3.id)),
        ..checkpoint_s3
    };
    let result = support::try_insert_snapshot(pool, &wrong_org_key).await;
    support::expect_sqlstate(result, "23514");

    let working = support::insert_snapshot(pool, &Snap::new(org, asset, "working", 4)).await;
    let working_move = sqlx::query(
        "UPDATE crdt_snapshots SET storage_backend = 's3', storage_key = $2 WHERE id = $1",
    )
    .bind(working)
    .bind(support::storage_key(org, working))
    .execute(pool)
    .await;
    support::expect_sqlstate(working_move, "23514");
    db.finish().await;
}

#[tokio::test]
async fn payload_and_update_rows_refuse_every_update_with_23514() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let snap = support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 4)).await;
    support::insert_payload(pool, org, asset, snap, b"abcd").await;
    support::insert_head(
        pool,
        org,
        asset,
        HeadSeed {
            generation: 1,
            last_seq: 1,
            compacted_seq: 0,
            current: None,
        },
    )
    .await;
    support::try_insert_update(pool, org, asset, 1, 1, &support::key_update("a", "1"))
        .await
        .unwrap();

    let payload =
        sqlx::query("UPDATE crdt_snapshot_payloads SET payload = $2 WHERE snapshot_id = $1")
            .bind(snap)
            .bind(b"wxyz".as_slice())
            .execute(pool)
            .await;
    support::expect_sqlstate(payload, "23514");
    let update = sqlx::query("UPDATE crdt_updates SET payload = $2 WHERE asset_id = $1")
        .bind(asset)
        .bind(support::key_update("a", "2"))
        .execute(pool)
        .await;
    support::expect_sqlstate(update, "23514");
    db.finish().await;
}

#[tokio::test]
async fn pinned_blob_cannot_be_deleted_until_its_pin_goes() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let blob = support::blob(pool, org, 512).await;
    let snap = support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 4)).await;
    support::insert_pin(pool, org, asset, snap, blob).await;

    let pinned = sqlx::query("DELETE FROM blobs WHERE id = $1")
        .bind(blob)
        .execute(pool)
        .await;
    support::expect_sqlstate(pinned, "23503");

    sqlx::query("DELETE FROM crdt_snapshot_blob_pins WHERE blob_id = $1")
        .bind(blob)
        .execute(pool)
        .await
        .unwrap();
    let unpinned = sqlx::query("DELETE FROM blobs WHERE id = $1")
        .bind(blob)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(unpinned.rows_affected(), 1);
    db.finish().await;
}

#[tokio::test]
async fn asset_with_a_head_cannot_be_deleted_directly() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    support::insert_head(pool, org, asset, HeadSeed::empty()).await;

    let result = sqlx::query("DELETE FROM workspace_assets WHERE id = $1")
        .bind(asset)
        .execute(pool)
        .await;
    support::expect_sqlstate(result, "23503");
    db.finish().await;
}

/// Whether `options` holds `wanted` exactly as PostgreSQL stores it.
fn has_option(options: &Option<Vec<String>>, wanted: &str) -> bool {
    options
        .as_ref()
        .is_some_and(|list| list.iter().any(|option| option == wanted))
}

#[tokio::test]
async fn storage_parameters_and_payload_storage_follow_section_3() {
    let db = TestDb::new().await;
    let pool = &db.pool;

    let heads: Option<Vec<String>> =
        sqlx::query_scalar("SELECT reloptions FROM pg_class WHERE oid = 'crdt_heads'::regclass")
            .fetch_one(pool)
            .await
            .unwrap();
    assert!(has_option(&heads, "fillfactor=80"), "crdt_heads: {heads:?}");
    assert!(
        has_option(&heads, "autovacuum_vacuum_scale_factor=0.05"),
        "crdt_heads: {heads:?}"
    );

    let updates: Option<Vec<String>> =
        sqlx::query_scalar("SELECT reloptions FROM pg_class WHERE oid = 'crdt_updates'::regclass")
            .fetch_one(pool)
            .await
            .unwrap();
    for wanted in [
        "autovacuum_vacuum_scale_factor=0.01",
        "autovacuum_vacuum_threshold=2000",
        "autovacuum_vacuum_insert_scale_factor=0.05",
        "autovacuum_vacuum_cost_delay=1",
    ] {
        assert!(
            has_option(&updates, wanted),
            "crdt_updates lacks {wanted}: {updates:?}"
        );
    }

    let payloads: Option<Vec<String>> = sqlx::query_scalar(
        "SELECT reloptions FROM pg_class WHERE oid = 'crdt_snapshot_payloads'::regclass",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(
        has_option(&payloads, "autovacuum_vacuum_scale_factor=0.02"),
        "crdt_snapshot_payloads: {payloads:?}"
    );

    // The toast.* settings of the payload table land on its TOAST table.
    let toast: Option<Vec<String>> = sqlx::query_scalar(
        "SELECT t.reloptions FROM pg_class c JOIN pg_class t ON t.oid = c.reltoastrelid \
         WHERE c.oid = 'crdt_snapshot_payloads'::regclass",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(
        has_option(&toast, "autovacuum_vacuum_scale_factor=0.02"),
        "TOAST: {toast:?}"
    );
    assert!(
        has_option(&toast, "autovacuum_vacuum_threshold=100"),
        "TOAST: {toast:?}"
    );

    let storage: String = sqlx::query_scalar(
        "SELECT attstorage::text FROM pg_attribute \
         WHERE attrelid = 'crdt_snapshot_payloads'::regclass AND attname = 'payload'",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(storage, "e");
    db.finish().await;
}
