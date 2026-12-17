//! An organization delete races the first append to one of its assets. The delete locks the
//! organization row, then the asset row through its cascade. The first append locks the asset row
//! `FOR SHARE`, then the organization row through the foreign key of the head it inserts. Opposite
//! orders deadlock (40P01) unless the append takes the organization row first.

use std::sync::Arc;

use achilles_crdt::{CrdtError, CrdtStore, INITIAL_GENERATION};
use tokio::sync::Barrier;

use crate::support::{self, TestDb};

/// Races per run. Each race makes its own organization, asset and head, so every race starts cold.
const RACES: usize = 200;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_and_first_append_never_deadlock() {
    let db = TestDb::new().await;
    let store = Arc::new(CrdtStore::new(db.pool.clone()));
    for race in 0..RACES {
        let org = support::org(&db.pool).await;
        let owner = support::member(&db.pool, org).await;
        let asset = support::asset(&db.pool, org, owner, "doc").await;
        let update = support::key_update("race", &race.to_string());
        let start = Arc::new(Barrier::new(2));

        let append = tokio::spawn({
            let (store, start) = (store.clone(), start.clone());
            async move {
                start.wait().await;
                store
                    .append_updates(org, asset, INITIAL_GENERATION, &[update.as_slice()])
                    .await
            }
        });
        let delete = tokio::spawn({
            let (pool, start) = (db.pool.clone(), start.clone());
            async move {
                start.wait().await;
                sqlx::query("DELETE FROM organizations WHERE id = $1")
                    .bind(org)
                    .execute(&pool)
                    .await
            }
        });
        let append = append.await.expect("append task");
        let delete = delete.await.expect("delete task");

        // The delete always succeeds: it waits for the append, or the append waits for it. The
        // append either lands first, or finds the organization gone and refuses as a missing asset.
        match delete {
            Ok(done) => assert_eq!(done.rows_affected(), 1, "race {race}: the org row"),
            Err(err) => panic!(
                "race {race}: the delete failed with SQLSTATE {:?}: {err}",
                support::sqlstate(&err)
            ),
        }
        match append {
            Ok(_) | Err(CrdtError::AssetNotFound) => {}
            Err(CrdtError::Db(err)) => panic!(
                "race {race}: the append failed with SQLSTATE {:?}: {err}",
                support::sqlstate(&err)
            ),
            Err(other) => panic!("race {race}: the append failed: {other:?}"),
        }
        assert_eq!(
            support::rows(&db.pool, "crdt_heads", org).await,
            0,
            "race {race}"
        );
        assert_eq!(
            support::rows(&db.pool, "crdt_updates", org).await,
            0,
            "race {race}"
        );
    }
    db.finish().await;
}
