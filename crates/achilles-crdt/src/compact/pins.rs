//! Blob pins of a snapshot (plan items 13, 21 and 25a). A snapshot pins each blob its content
//! references that is `ready`. The pin is what keeps `blob.reclaim` away (its foreign key answers
//! 23503 while a pin exists), and the upload reservation of the blob is released when it is pinned.

use std::collections::{BTreeMap, BTreeSet};

use achilles_core::workspace_hooks::UploadReservationReleaser;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::CrdtError;

const CLASSIFY_SQL: &str = "SELECT id, status FROM blobs WHERE org_id = $1 AND id = ANY($2)";

const LOCK_READY_SQL: &str =
    "SELECT id FROM blobs WHERE org_id = $1 AND id = ANY($2) ORDER BY id FOR KEY SHARE";

const INSERT_PINS_SQL: &str = "INSERT INTO crdt_snapshot_blob_pins \
     (id, org_id, asset_id, snapshot_id, blob_id) \
     SELECT p.id, $2::uuid, $3::uuid, $4::uuid, p.blob_id \
     FROM UNNEST($1::uuid[], $5::uuid[]) AS p(id, blob_id) \
     ON CONFLICT (snapshot_id, blob_id) DO NOTHING";

const PINS_OF_SQL: &str = "SELECT blob_id FROM crdt_snapshot_blob_pins \
     WHERE org_id = $1 AND snapshot_id = $2";

/// How the blobs a snapshot's content names stand: which are ready to pin, and whether any is
/// still pending.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct BlobStates {
    /// The ready blobs, in id order.
    pub(crate) ready: Vec<Uuid>,
    /// Whether a blob is still `pending` or `verifying`. The head then keeps `pins_incomplete`
    /// (plan item 21).
    pub(crate) pending: bool,
}

/// Reads the status of the blobs `ids` of `org` without a lock (plan item 21). A pending blob and a
/// missing one are skipped and logged. Only a ready blob gets a pin.
pub(crate) async fn classify(
    conn: &mut PgConnection,
    org_id: Uuid,
    ids: &BTreeSet<Uuid>,
) -> Result<BlobStates, CrdtError> {
    if ids.is_empty() {
        return Ok(BlobStates::default());
    }
    let rows: Vec<(Uuid, String)> = sqlx::query_as(CLASSIFY_SQL)
        .bind(org_id)
        .bind(ids.iter().copied().collect::<Vec<Uuid>>())
        .fetch_all(conn)
        .await?;
    let statuses: BTreeMap<Uuid, String> = rows.into_iter().collect();
    let mut states = BlobStates::default();
    for id in ids {
        match statuses.get(id).map(String::as_str) {
            Some("ready") => states.ready.push(*id),
            // `verifying` bytes may still become ready. `failed` never will: it is missing.
            Some("pending" | "verifying") => {
                states.pending = true;
                tracing::warn!(blob_id = %id, "blob is still pending, so it is not pinned yet");
            }
            _ => tracing::warn!(blob_id = %id, "referenced blob is missing, so it is not pinned"),
        }
    }
    Ok(states)
}

/// The blobs the snapshot `snapshot_id` pins.
pub(crate) async fn pinned_blobs(
    conn: &mut PgConnection,
    org_id: Uuid,
    snapshot_id: Uuid,
) -> Result<BTreeSet<Uuid>, CrdtError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(PINS_OF_SQL)
        .bind(org_id)
        .bind(snapshot_id)
        .fetch_all(conn)
        .await?;
    Ok(ids.into_iter().collect())
}

/// Releases the upload reservations of the `ready` blobs, then pins the ones still present. The
/// order is the plan's (item 21): the release runs before any pin row is inserted, so the releaser
/// sees the pins as they were. Returns the blobs pinned.
pub(crate) async fn release_and_pin(
    conn: &mut PgConnection,
    releaser: &dyn UploadReservationReleaser<PgConnection>,
    org_id: Uuid,
    asset_id: Uuid,
    snapshot_id: Uuid,
    ready: &[Uuid],
) -> Result<BTreeSet<Uuid>, CrdtError> {
    let present = release_and_lock(conn, releaser, org_id, ready).await?;
    let ids: Vec<Uuid> = present.iter().copied().collect();
    insert_pins(conn, org_id, asset_id, snapshot_id, &ids).await?;
    Ok(present)
}

/// Releases the upload reservations of the `ready` blobs, then locks them `FOR KEY SHARE` in id
/// order, which keeps a concurrent blob delete from slipping between the check and the pin. Returns
/// the blobs still present.
pub(crate) async fn release_and_lock(
    conn: &mut PgConnection,
    releaser: &dyn UploadReservationReleaser<PgConnection>,
    org_id: Uuid,
    ready: &[Uuid],
) -> Result<BTreeSet<Uuid>, CrdtError> {
    releaser.release_pinned(&mut *conn, org_id, ready).await?;
    if ready.is_empty() {
        return Ok(BTreeSet::new());
    }
    let locked: Vec<Uuid> = sqlx::query_scalar(LOCK_READY_SQL)
        .bind(org_id)
        .bind(ready.to_vec())
        .fetch_all(conn)
        .await?;
    let present: BTreeSet<Uuid> = locked.into_iter().collect();
    for id in ready.iter().filter(|id| !present.contains(id)) {
        tracing::warn!(blob_id = %id, "blob disappeared before it was pinned");
    }
    Ok(present)
}

/// Inserts the pin rows of `snapshot_id` for blobs that [`release_and_lock`] returned.
pub(crate) async fn insert_pins(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    snapshot_id: Uuid,
    blob_ids: &[Uuid],
) -> Result<(), CrdtError> {
    if blob_ids.is_empty() {
        return Ok(());
    }
    let row_ids: Vec<Uuid> = blob_ids.iter().map(|_| Uuid::now_v7()).collect();
    sqlx::query(INSERT_PINS_SQL)
        .bind(row_ids)
        .bind(org_id)
        .bind(asset_id)
        .bind(snapshot_id)
        .bind(blob_ids.to_vec())
        .execute(conn)
        .await?;
    Ok(())
}

/// Schedules `blob.reclaim` for each blob that `old` pins and `new` does not (plan item 21). It runs
/// no check for other pins. Under READ COMMITTED such a check can race: two concurrent compactions
/// could each see the other's pin and schedule nothing. Instead the job goes out for every dropped
/// pin, and a blob that another snapshot still pins stays: the pin's foreign key makes the delete
/// fail with 23503 while the pin exists.
///
/// A blob that an update with `seq > L` brings back is safe to drop here. That update stays in
/// `crdt_updates`, so the next compaction merges it and pins the blob again. The 24 h reclaim grace
/// (`BLOB_RECLAIM_GRACE_SECS`) is the time that compaction has to run, and the worker compacts
/// pending updates long before the grace ends.
pub(crate) async fn reclaim_dropped(
    conn: &mut PgConnection,
    org_id: Uuid,
    old: &BTreeSet<Uuid>,
    new: &BTreeSet<Uuid>,
) -> Result<(), CrdtError> {
    for blob_id in old.difference(new) {
        achilles_blobs::schedule_blob_reclaim(&mut *conn, org_id, *blob_id).await?;
    }
    Ok(())
}
