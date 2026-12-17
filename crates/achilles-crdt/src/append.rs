//! The append path (plan section 5, items 1 to 5): the batch checks, then one transaction that
//! advances the head under its row lock and inserts the updates with the seqs it took. A failed
//! append drops its transaction, which rolls back the `last_seq` step, so seqs stay gap-free.

use sqlx::PgConnection;
use uuid::Uuid;
use yrs::Update;
use yrs::updates::decoder::Decode;

use crate::config::CrdtConfig;
use crate::error::CrdtError;
use crate::state::UpdateAck;
use crate::store::CrdtStore;

/// Advances the head of one asset at generation `$3` by the count of the batch (`$4` as bigint for
/// `last_seq`, `$5` as integer for `pending_count`) and by its bytes (`$6`). Each parameter has one
/// type, so PostgreSQL infers each one. No row matches when the head is missing or at another
/// generation.
const ADVANCE_HEAD_SQL: &str = "UPDATE crdt_heads SET last_seq = last_seq + $4::bigint, \
     pending_count = pending_count + $5::integer, pending_bytes = pending_bytes + $6::bigint, \
     pending_since = COALESCE(pending_since, now()), dirty_since = COALESCE(dirty_since, now()), \
     last_update_at = now(), updated_at = now() \
     WHERE org_id = $1 AND asset_id = $2 AND generation = $3 RETURNING last_seq";

/// Reads the trash state without a lock. Used on the hot path, where the head row lock already
/// serializes appends.
const ASSET_TRASHED_SQL: &str =
    "SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE org_id = $1 AND id = $2";

/// The same read under `FOR SHARE`. Only the first append of an asset takes it, before the head
/// insert whose foreign key needs `FOR KEY SHARE` on the same row.
const ASSET_TRASHED_LOCKED_SQL: &str =
    "SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR SHARE";

/// The organization row, locked before any asset row by the first append. An organization delete
/// locks the organization and then its assets, so the reverse order deadlocks (40P01).
const LOCK_ORGANIZATION_SQL: &str = "SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE";

/// Creates the head row of an asset that has none. A concurrent first append makes this a no-op.
/// No conflict target: the head has two unique keys, `(org_id, asset_id)` and `(asset_id)`, and a
/// target names only one of them. A race on the other key then fails with 23505 instead of doing
/// nothing.
const ENSURE_HEAD_SQL: &str = "INSERT INTO crdt_heads (id, org_id, asset_id) VALUES ($1, $2, $3) \
     ON CONFLICT DO NOTHING";

const HEAD_GENERATION_SQL: &str =
    "SELECT generation FROM crdt_heads WHERE org_id = $1 AND asset_id = $2";

const INSERT_UPDATE_SQL: &str = "INSERT INTO crdt_updates (id, org_id, asset_id, generation, seq, payload) \
     VALUES ($1, $2, $3, $4, $5, $6)";

/// The checks of plan item 1, in the plan's order. They run before any transaction, so a refused
/// batch writes nothing.
pub(crate) fn check_batch(updates: &[&[u8]], config: &CrdtConfig) -> Result<(), CrdtError> {
    if updates.is_empty() {
        return Err(CrdtError::EmptyBatch);
    }
    if updates.len() > config.max_batch_updates {
        return Err(CrdtError::BatchTooLarge);
    }
    if updates.iter().any(|update| update.is_empty()) {
        return Err(CrdtError::EmptyUpdate);
    }
    if updates
        .iter()
        .any(|update| update.len() > config.max_update_bytes)
    {
        return Err(CrdtError::UpdateTooLarge);
    }
    if updates
        .iter()
        .any(|update| Update::decode_v1(update).is_err())
    {
        return Err(CrdtError::InvalidUpdate);
    }
    Ok(())
}

impl CrdtStore {
    /// Appends `updates` to the head of `asset_id` at `expected_generation`, in one transaction.
    /// Returns the seqs the batch took once the commit succeeds.
    pub async fn append_updates(
        &self,
        org_id: Uuid,
        asset_id: Uuid,
        expected_generation: i64,
        updates: &[&[u8]],
    ) -> Result<UpdateAck, CrdtError> {
        check_batch(updates, &self.config)?;
        let count = i32::try_from(updates.len()).map_err(|_| CrdtError::BatchTooLarge)?;
        let bytes = i64::try_from(updates.iter().map(|update| update.len()).sum::<usize>())
            .map_err(|_| CrdtError::UpdateTooLarge)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let last_seq =
            match advance_head(&mut tx, org_id, asset_id, expected_generation, count, bytes).await?
            {
                Some(last) => {
                    // The head matched, so the asset is known. A trash committed since the last
                    // append refuses this one.
                    check_not_trashed(&mut tx, org_id, asset_id, false).await?;
                    last
                }
                None => {
                    // First append of the asset, or a stale generation. The organization row is
                    // locked first, in the order an organization delete uses. A refusal drops the
                    // transaction, so the head created here is rolled back again.
                    if !lock_organization(&mut tx, org_id).await? {
                        return Err(CrdtError::AssetNotFound);
                    }
                    check_not_trashed(&mut tx, org_id, asset_id, true).await?;
                    ensure_head(&mut tx, org_id, asset_id).await?;
                    match advance_head(&mut tx, org_id, asset_id, expected_generation, count, bytes)
                        .await?
                    {
                        Some(last) => last,
                        None => {
                            let current: i64 = sqlx::query_scalar(HEAD_GENERATION_SQL)
                                .bind(org_id)
                                .bind(asset_id)
                                .fetch_one(&mut *tx)
                                .await?;
                            return Err(CrdtError::StaleGeneration { current });
                        }
                    }
                }
            };

        let first_seq = last_seq - i64::from(count) + 1;
        for (seq, payload) in (first_seq..=last_seq).zip(updates.iter()) {
            sqlx::query(INSERT_UPDATE_SQL)
                .bind(Uuid::now_v7())
                .bind(org_id)
                .bind(asset_id)
                .bind(expected_generation)
                .bind(seq)
                .bind(*payload)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(UpdateAck {
            generation: expected_generation,
            first_seq,
            last_seq,
        })
    }
}

/// Takes the seqs of one batch from the head at `generation`. `None` when no head row matches.
async fn advance_head(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    generation: i64,
    count: i32,
    bytes: i64,
) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar(ADVANCE_HEAD_SQL)
        .bind(org_id)
        .bind(asset_id)
        .bind(generation)
        .bind(i64::from(count))
        .bind(count)
        .bind(bytes)
        .fetch_optional(conn)
        .await
}

/// Refuses a missing or trashed asset. `locked` reads it `FOR SHARE`.
async fn check_not_trashed(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    locked: bool,
) -> Result<(), CrdtError> {
    let sql = if locked {
        ASSET_TRASHED_LOCKED_SQL
    } else {
        ASSET_TRASHED_SQL
    };
    let trashed: Option<bool> = sqlx::query_scalar(sql)
        .bind(org_id)
        .bind(asset_id)
        .fetch_optional(conn)
        .await?;
    match trashed {
        None => Err(CrdtError::AssetNotFound),
        Some(true) => Err(CrdtError::AssetTrashed),
        Some(false) => Ok(()),
    }
}

/// Locks the organization row. `false` when the organization is already gone.
async fn lock_organization(conn: &mut PgConnection, org_id: Uuid) -> Result<bool, sqlx::Error> {
    let locked: Option<Uuid> = sqlx::query_scalar(LOCK_ORGANIZATION_SQL)
        .bind(org_id)
        .fetch_optional(conn)
        .await?;
    Ok(locked.is_some())
}

async fn ensure_head(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(ENSURE_HEAD_SQL)
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(asset_id)
        .execute(conn)
        .await
        .map(|_| ())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use yrs::{Doc, Map, Transact};

    use super::*;

    fn valid_update() -> Vec<u8> {
        let doc = Doc::new();
        let map = doc.get_or_insert_map("body");
        let mut txn = doc.transact_mut();
        map.insert(&mut txn, "key", "value");
        txn.encode_update_v1()
    }

    #[test]
    fn empty_batch_is_refused_first() {
        let err = check_batch(&[], &CrdtConfig::default()).expect_err("empty");
        assert!(matches!(err, CrdtError::EmptyBatch), "got {err:?}");
    }

    #[test]
    fn batch_count_is_checked_before_any_update() {
        let config = CrdtConfig {
            max_batch_updates: 2,
            ..CrdtConfig::default()
        };
        let empty: &[u8] = &[];
        let update = valid_update();
        let batch: Vec<&[u8]> = vec![empty, update.as_slice(), update.as_slice()];
        let err = check_batch(&batch, &config).expect_err("three updates over a limit of two");
        assert!(matches!(err, CrdtError::BatchTooLarge), "got {err:?}");
    }

    #[test]
    fn empty_update_is_refused_before_size_and_decoding() {
        let empty: &[u8] = &[];
        let garbage = vec![0xff_u8; 16];
        let batch: Vec<&[u8]> = vec![garbage.as_slice(), empty];
        let err = check_batch(&batch, &CrdtConfig::default()).expect_err("an empty update");
        assert!(matches!(err, CrdtError::EmptyUpdate), "got {err:?}");
    }

    #[test]
    fn size_limit_is_inclusive_and_checked_before_decoding() {
        let config = CrdtConfig::default();
        let over = vec![0xff_u8; config.max_update_bytes + 1];
        let err = check_batch(&[over.as_slice()], &config).expect_err("one byte over");
        assert!(matches!(err, CrdtError::UpdateTooLarge), "got {err:?}");

        // Exactly the limit passes the size check, and then decoding refuses the garbage.
        let at_limit = vec![0xff_u8; config.max_update_bytes];
        let err = check_batch(&[at_limit.as_slice()], &config).expect_err("garbage");
        assert!(matches!(err, CrdtError::InvalidUpdate), "got {err:?}");
    }

    #[test]
    fn a_yjs_update_passes_and_garbage_is_invalid() {
        let config = CrdtConfig::default();
        let update = valid_update();
        check_batch(&[update.as_slice()], &config).expect("a Yjs v1 update is valid");

        let garbage = vec![0xff_u8; 16];
        let err = check_batch(&[garbage.as_slice()], &config).expect_err("not a Yjs update");
        assert!(matches!(err, CrdtError::InvalidUpdate), "got {err:?}");
    }
}
