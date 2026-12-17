//! The rules a copy head starts under (W4-21 B6): fresh counters and timestamps, whatever the
//! source head held.

use achilles_crdt::{CompactKind, CompactOutcome, CrdtDuplicateHook, INITIAL_GENERATION};
use sqlx::PgPool;
use uuid::Uuid;

use crate::compaction_support::{self, Writer, append, doc_asset};
use crate::duplicate::duplicate;

/// The fresh-head fields of `asset` (B6) in one SQL read: whether `last_update_at` is set, the
/// compaction failure count, and whether `next_compaction_at`, `last_compacted_at` and
/// `last_checkpoint_at` are set.
async fn fresh_head_fields(pool: &PgPool, asset: Uuid) -> (bool, i64, bool, bool, bool) {
    sqlx::query_as(
        "SELECT last_update_at IS NOT NULL, compaction_failures::bigint, \
         next_compaction_at IS NOT NULL, last_compacted_at IS NOT NULL, \
         last_checkpoint_at IS NOT NULL FROM crdt_heads WHERE asset_id = $1",
    )
    .bind(asset)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn the_head_of_a_copy_starts_fresh() {
    let (db, org, source) = doc_asset().await;
    let store = compaction_support::store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text("one")],
    )
    .await;
    assert!(matches!(
        store.compact(source, CompactKind::Working).await.unwrap(),
        CompactOutcome::Compacted { .. }
    ));
    append(
        &store,
        org,
        source,
        INITIAL_GENERATION,
        &[writer.text(" two")],
    )
    .await;
    // Non-default source values a copy must not inherit.
    let dirty_source = "UPDATE crdt_heads SET compaction_failures = 3, \
         next_compaction_at = now() + interval '1 hour' WHERE org_id = $1 AND asset_id = $2";
    sqlx::query(dirty_source)
        .bind(org)
        .bind(source)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(fresh_head_fields(&db.pool, source).await.1, 3);

    let with_updates = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    assert_eq!(
        fresh_head_fields(&db.pool, with_updates).await,
        (true, 0, false, false, false),
        "last_update_at set, the rest fresh"
    );

    assert!(matches!(
        store.compact(source, CompactKind::Working).await.unwrap(),
        CompactOutcome::Compacted { .. }
    ));
    sqlx::query(dirty_source)
        .bind(org)
        .bind(source)
        .execute(&db.pool)
        .await
        .unwrap();
    let without_updates = duplicate(&db.pool, &CrdtDuplicateHook::default(), org, source)
        .await
        .unwrap();
    assert_eq!(
        fresh_head_fields(&db.pool, without_updates).await,
        (false, 0, false, false, false),
        "no updates copied, so last_update_at stays NULL too"
    );
    db.finish().await;
}
