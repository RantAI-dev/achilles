//! Items 11a and 11b of the W4-2c plan, the CRDT side of the Workspace storage ledger. 11a: a blob
//! that a CRDT snapshot pins and that has a `workspace_blob_refs` row counts once, in the ledger, so
//! the CRDT contributor leaves it out while both exist (Decision 14), in either order. 11b: a CRDT
//! compaction that pins a reserved, ready blob releases that reservation through
//! `PgUploadReservationReleaser`, and a compaction that names no reserved blob takes no lock on
//! `workspace_org_storage`. Written by slice A's test author before the build; do not edit to make a
//! test pass.

use std::time::Duration;

use achilles_core::workspace_hooks::StorageQuotaContributor;
use achilles_crdt::{CompactKind, CrdtQuotaContributor};
use achilles_workspace::storage::PgUploadReservationReleaser;
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::compaction_support::{Writer, append, doc_asset, pin_rows, store};
use crate::support::{self, Snap};

/// The org's `crdt` contributor bytes.
async fn crdt_used(pool: &PgPool, org: Uuid) -> u64 {
    let mut conn = pool.acquire().await.unwrap();
    CrdtQuotaContributor
        .used_bytes(&mut *conn, org)
        .await
        .unwrap()
}

/// A `workspace_blob_refs` row for `blob`: one live reference, as an attached Drive file holds.
async fn attach(pool: &PgPool, org: Uuid, blob: Uuid, size: i64) {
    sqlx::query(
        "INSERT INTO workspace_blob_refs (org_id, blob_id, size_bytes, live_ref_count, trashed_ref_count) \
         VALUES ($1, $2, $3, 1, 0)",
    )
    .bind(org)
    .bind(blob)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
}

async fn detach(pool: &PgPool, org: Uuid, blob: Uuid) {
    sqlx::query("DELETE FROM workspace_blob_refs WHERE org_id = $1 AND blob_id = $2")
        .bind(org)
        .bind(blob)
        .execute(pool)
        .await
        .unwrap();
}

/// The bytes of the snapshot `pin` writes: the smallest size `crdt_snapshots` allows. CRDT counts
/// snapshot bytes as well as pinned blobs, so the expected values below add these.
const SNAPSHOT_BYTES: u64 = 1;

/// Pins `blob` to a working snapshot of `asset` of `SNAPSHOT_BYTES` bytes; returns nothing, the pin
/// is the fact under test.
pub async fn pin(pool: &PgPool, org: Uuid, asset: Uuid, blob: Uuid) {
    let snapshot = support::insert_snapshot(pool, &Snap::new(org, asset, "working", 1)).await;
    support::insert_pin(pool, org, asset, snapshot, blob).await;
}

#[tokio::test]
async fn a_pinned_blob_with_a_refs_row_is_left_out_of_crdt_once_pin_comes_first() {
    let db = support::TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let blob = support::blob(pool, org, 500).await;
    let before = crdt_used(pool, org).await;

    pin(pool, org, asset, blob).await;
    assert_eq!(
        crdt_used(pool, org).await,
        before + SNAPSHOT_BYTES + 500,
        "a pinned blob counts once"
    );

    attach(pool, org, blob, 500).await;
    assert_eq!(
        crdt_used(pool, org).await,
        before + SNAPSHOT_BYTES,
        "a pinned blob with a refs row is counted in the ledger, not by CRDT"
    );

    detach(pool, org, blob).await;
    assert_eq!(
        crdt_used(pool, org).await,
        before + SNAPSHOT_BYTES + 500,
        "CRDT counts the blob again once its refs row is gone"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_pinned_blob_with_a_refs_row_is_left_out_of_crdt_once_refs_comes_first() {
    let db = support::TestDb::new().await;
    let pool = &db.pool;
    let org = support::org(pool).await;
    let owner = support::member(pool, org).await;
    let asset = support::asset(pool, org, owner, "doc").await;
    let blob = support::blob(pool, org, 500).await;
    let before = crdt_used(pool, org).await;

    attach(pool, org, blob, 500).await;
    assert_eq!(
        crdt_used(pool, org).await,
        before,
        "an attached blob is not CRDT bytes"
    );

    pin(pool, org, asset, blob).await;
    assert_eq!(
        crdt_used(pool, org).await,
        before + SNAPSHOT_BYTES,
        "a pin added after the refs row is not counted by CRDT; the ledger counts the blob"
    );

    detach(pool, org, blob).await;
    assert_eq!(
        crdt_used(pool, org).await,
        before + SNAPSHOT_BYTES + 500,
        "CRDT counts the blob again once its refs row is gone"
    );
    db.finish().await;
}

/// Reserves `blob` for `size` bytes with plain SQL, as the guard does: the org row gets the bytes and
/// the reservation row expires an hour from now.
pub async fn reserve_row(pool: &PgPool, org: Uuid, blob: Uuid, size: i64) {
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + EXCLUDED.reserved_bytes",
    )
    .bind(org)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + interval '1 hour')",
    )
    .bind(org)
    .bind(blob)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
}

/// The org's `reserved_bytes`, or zero when it has no row.
async fn reserved_bytes(pool: &PgPool, org: Uuid) -> i64 {
    let row: Option<i64> =
        sqlx::query_scalar("SELECT reserved_bytes FROM workspace_org_storage WHERE org_id = $1")
            .bind(org)
            .fetch_optional(pool)
            .await
            .unwrap();
    row.unwrap_or(0)
}

/// How many reservation rows name `blob`.
async fn reservations_of(pool: &PgPool, org: Uuid, blob: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Locks the org's ledger row `FOR UPDATE` in a transaction the caller keeps open, as a request
/// holding it would.
async fn hold_org_row(pool: &PgPool, org: Uuid) -> Transaction<'static, Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING",
    )
    .bind(org)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(org)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx
}

#[tokio::test]
async fn a_compaction_that_pins_a_reserved_ready_blob_releases_its_reservation() {
    let (db, org, asset) = doc_asset().await;
    let pool = &db.pool;
    let blob = support::blob(pool, org, 100).await;
    reserve_row(pool, org, blob, 100).await;
    let store =
        store(pool).with_reservation_releaser(std::sync::Arc::new(PgUploadReservationReleaser));
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.blob_entry("picture", blob)]).await;

    store.compact(asset, CompactKind::Working).await.unwrap();

    assert_eq!(
        pin_rows(pool, org).await,
        1,
        "the compaction pinned the blob"
    );
    assert_eq!(
        reserved_bytes(pool, org).await,
        0,
        "its 100 reserved bytes are released"
    );
    assert_eq!(reservations_of(pool, org, blob).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn a_compaction_that_names_no_reserved_blob_takes_no_lock_on_the_org_row() {
    let (db, org, asset) = doc_asset().await;
    let pool = &db.pool;
    let unreserved = support::blob(pool, org, 100).await;
    let mut writer = Writer::default();
    let store =
        store(pool).with_reservation_releaser(std::sync::Arc::new(PgUploadReservationReleaser));
    append(
        &store,
        org,
        asset,
        1,
        &[writer.blob_entry("picture", unreserved)],
    )
    .await;
    let holder = hold_org_row(pool, org).await;

    // The compaction must finish while another transaction holds the org row.
    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        store.compact(asset, CompactKind::Working),
    )
    .await;
    holder.rollback().await.unwrap();

    outcome
        .expect("the compaction waited for workspace_org_storage with no reservation to release")
        .unwrap();
    assert_eq!(
        pin_rows(pool, org).await,
        1,
        "the compaction still pinned the blob"
    );
    db.finish().await;
}
