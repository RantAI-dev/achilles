#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Compaction on blobs uploaded in parts: one that is still arriving or being checked keeps the
//! snapshot waiting for its pin, a failed one does not.

#[path = "acceptance/compaction_support.rs"]
#[allow(
    dead_code,
    reason = "shared with the acceptance target, which uses the rest"
)]
mod compaction_support;
#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "acceptance/support.rs"]
#[allow(
    dead_code,
    reason = "shared with the acceptance target, which uses the rest"
)]
mod support;
#[path = "../../achilles-blobs/tests/support/unready.rs"]
mod unready;

use achilles_crdt::{CompactKind, CompactOutcome};
use uuid::Uuid;

use compaction_support::{Writer, append, doc_asset, head, pins_of, store};
use unready::{Unready, unready_blob};

#[tokio::test]
async fn compaction_waits_for_a_verifying_blob_and_not_for_a_failed_one() {
    for (kind, waits) in [
        (Unready::Pending, true),
        (Unready::Verifying, true),
        (Unready::Failed, false),
    ] {
        let (db, org, asset) = doc_asset().await;
        let user = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, 'Writer', 'test-hash', 'active')",
        )
        .bind(user)
        .execute(&db.pool)
        .await
        .unwrap();
        let blob = unready_blob(&db.pool, org, user, kind).await;
        let store = store(&db.pool);
        let mut writer = Writer::default();
        append(&store, org, asset, 1, &[writer.blob_entry("video", blob)]).await;

        let snapshot = match store.compact(asset, CompactKind::Working).await.unwrap() {
            CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
            other => panic!("{kind:?}: expected Compacted, got {other:?}"),
        };
        assert!(pins_of(&db.pool, snapshot).await.is_empty(), "{kind:?}");
        let pins_incomplete = head(&db.pool, asset).await.unwrap().pins_incomplete;
        assert_eq!(pins_incomplete, waits, "{kind:?}");

        // The repin of a blob that is not ready yet changes nothing.
        let outcome = store.compact(asset, CompactKind::Working).await.unwrap();
        assert_eq!(outcome, CompactOutcome::NothingToDo, "{kind:?}");
        let pins_incomplete = head(&db.pool, asset).await.unwrap().pins_incomplete;
        assert_eq!(pins_incomplete, waits, "{kind:?}");

        if kind == Unready::Verifying {
            sqlx::query(
                "UPDATE blobs SET status = 'ready', sha256 = $2, storage_key = 'blobs/video', \
                 uploaded_at = now() WHERE id = $1",
            )
            .bind(blob)
            .bind(vec![7_u8; 32])
            .execute(&db.pool)
            .await
            .unwrap();
            store.compact(asset, CompactKind::Working).await.unwrap();
            assert_eq!(
                pins_of(&db.pool, snapshot).await,
                std::collections::BTreeSet::from([blob])
            );
            assert!(!head(&db.pool, asset).await.unwrap().pins_incomplete);
        }
        db.finish().await;
    }
}
