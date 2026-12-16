//! Acceptance items 1 to 8 of plan section 5: the append checks and their order, the head row, the
//! seq and generation of an ack, asset lookups, the trash rule, concurrency, the read path and the
//! snapshot store. Each test needs a PR A body and panics in todo!() until slice A lands it, except
//! the default-value test, which runs real code. Written by slice TA before the build; do not edit
//! to make a test pass.

use std::sync::Arc;

use achilles_crdt::{
    CompactionPolicy, CrdtConfig, CrdtError, CrdtStore, DocState, INITIAL_GENERATION,
    PgSnapshotStore, SnapshotMeta, SnapshotStore, StorageBackend, StoredUpdate, UpdateAck,
};
use sqlx::PgPool;
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::support::{self, HeadSeed, Snap, TestDb};

const MAX_BATCH_UPDATES: usize = 256;
const MAX_UPDATE_BYTES: usize = 1_048_576;

/// A database, an org with one member, and one `doc` asset of that org.
async fn setup() -> (TestDb, Uuid, Uuid) {
    let db = TestDb::new().await;
    let org = support::org(&db.pool).await;
    let owner = support::member(&db.pool, org).await;
    let asset = support::asset(&db.pool, org, owner, "doc").await;
    (db, org, asset)
}

/// (last_seq, pending_count, pending_bytes, pending_since is set, dirty_since is set) of the head.
async fn head_row(pool: &PgPool, asset: Uuid) -> (i64, i64, i64, bool, bool) {
    sqlx::query_as(
        "SELECT last_seq, pending_count::bigint, pending_bytes, pending_since IS NOT NULL, \
         dirty_since IS NOT NULL FROM crdt_heads WHERE asset_id = $1",
    )
    .bind(asset)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[test]
fn default_config_and_policy_hold_the_plan_numbers() {
    let config = CrdtConfig::default();
    assert_eq!(config.max_update_bytes, 1_048_576);
    assert_eq!(config.max_batch_updates, 256);
    assert_eq!(config.max_snapshot_bytes, 268_435_456);
    assert_eq!(config.zstd_level, 3);
    assert_eq!(config.max_commit_attempts, 3);
    assert_eq!(config.policy, CompactionPolicy::default());
    assert_eq!(CompactionPolicy::default().small_snapshot_bytes, 262_144);
    assert_eq!(CompactionPolicy::default().batch_size, 32);
}

#[tokio::test]
async fn empty_batch_is_refused_and_writes_nothing() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let err = store
        .append_updates(org, asset, INITIAL_GENERATION, &[])
        .await
        .expect_err("an empty batch is refused");
    assert!(matches!(err, CrdtError::EmptyBatch), "got {err:?}");
    assert_eq!(support::rows(&db.pool, "crdt_heads", org).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn batch_of_256_is_allowed_and_257_is_refused_before_any_update_check() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let update = support::key_update("k", "v");
    let at_limit: Vec<&[u8]> = vec![update.as_slice(); MAX_BATCH_UPDATES];
    let ack = store
        .append_updates(org, asset, INITIAL_GENERATION, &at_limit)
        .await
        .expect("256 updates are allowed");
    assert_eq!(ack.last_seq - ack.first_seq + 1, 256);

    // The count is checked before the content: the empty update in position 0 does not matter.
    let empty: &[u8] = &[];
    let mut over: Vec<&[u8]> = vec![update.as_slice(); MAX_BATCH_UPDATES + 1];
    over[0] = empty;
    let err = store
        .append_updates(org, asset, INITIAL_GENERATION, &over)
        .await
        .expect_err("257 updates are refused");
    assert!(matches!(err, CrdtError::BatchTooLarge), "got {err:?}");
    db.finish().await;
}

#[tokio::test]
async fn empty_update_is_refused() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let empty: &[u8] = &[];
    let err = store
        .append_updates(org, asset, INITIAL_GENERATION, &[empty])
        .await
        .expect_err("an empty update is refused");
    assert!(matches!(err, CrdtError::EmptyUpdate), "got {err:?}");
    db.finish().await;
}

#[tokio::test]
async fn update_size_limit_is_inclusive_and_checked_before_decoding() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let over = vec![0xff_u8; MAX_UPDATE_BYTES + 1];
    let err = store
        .append_updates(org, asset, INITIAL_GENERATION, &[over.as_slice()])
        .await
        .expect_err("one byte over the limit is refused");
    assert!(matches!(err, CrdtError::UpdateTooLarge), "got {err:?}");

    // Exactly the limit passes the size check. These bytes are no Yjs update, so decoding refuses
    // them with InvalidUpdate, not UpdateTooLarge.
    let at_limit = vec![0xff_u8; MAX_UPDATE_BYTES];
    let err = store
        .append_updates(org, asset, INITIAL_GENERATION, &[at_limit.as_slice()])
        .await
        .expect_err("garbage is refused");
    assert!(matches!(err, CrdtError::InvalidUpdate), "got {err:?}");
    db.finish().await;
}

#[tokio::test]
async fn bytes_that_are_not_a_yjs_update_are_invalid_and_nothing_is_written() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let garbage = vec![0xff_u8; 16];
    let err = store
        .append_updates(org, asset, INITIAL_GENERATION, &[garbage.as_slice()])
        .await
        .expect_err("garbage is refused");
    assert!(matches!(err, CrdtError::InvalidUpdate), "got {err:?}");
    assert_eq!(support::rows(&db.pool, "crdt_heads", org).await, 0);
    assert_eq!(support::rows(&db.pool, "crdt_updates", org).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn first_append_creates_the_head_and_acks_seq_one() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let update = support::key_update("first", "1");
    let ack = store
        .append_updates(org, asset, INITIAL_GENERATION, &[update.as_slice()])
        .await
        .expect("a valid update appends");
    assert_eq!(
        ack,
        UpdateAck {
            generation: 1,
            first_seq: 1,
            last_seq: 1
        }
    );
    let (last_seq, count, bytes, pending, dirty) = head_row(&db.pool, asset).await;
    assert_eq!(last_seq, 1);
    assert_eq!(count, 1);
    assert_eq!(bytes, i64::try_from(update.len()).unwrap());
    assert!(
        pending && dirty,
        "the first append sets pending_since and dirty_since"
    );
    db.finish().await;
}

#[tokio::test]
async fn batches_take_contiguous_seqs_in_batch_order() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let a = support::key_update("a", "1");
    let b = support::key_update("b", "2");
    let c = support::key_update("c", "3");
    let first = store
        .append_updates(
            org,
            asset,
            INITIAL_GENERATION,
            &[a.as_slice(), b.as_slice(), c.as_slice()],
        )
        .await
        .expect("a batch appends");
    assert_eq!((first.first_seq, first.last_seq), (1, 3));

    let d = support::key_update("d", "4");
    let e = support::key_update("e", "5");
    let second = store
        .append_updates(
            org,
            asset,
            INITIAL_GENERATION,
            &[d.as_slice(), e.as_slice()],
        )
        .await
        .expect("a second batch appends");
    assert_eq!((second.first_seq, second.last_seq), (4, 5));
    assert_eq!(head_row(&db.pool, asset).await.0, 5);

    let stored: Vec<(i64, i64, Vec<u8>)> = sqlx::query_as(
        "SELECT seq, generation, payload FROM crdt_updates WHERE org_id = $1 AND asset_id = $2 \
         ORDER BY seq",
    )
    .bind(org)
    .bind(asset)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    let expected: Vec<(i64, i64, Vec<u8>)> = [&a, &b, &c, &d, &e]
        .into_iter()
        .zip(1_i64..)
        .map(|(payload, seq)| (seq, INITIAL_GENERATION, payload.clone()))
        .collect();
    assert_eq!(
        stored, expected,
        "each row keeps its batch position and the head's generation"
    );
    db.finish().await;
}

#[tokio::test]
async fn unknown_or_foreign_asset_is_asset_not_found_and_no_head_is_written() {
    let (db, org, _asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let update = support::key_update("k", "v");

    let err = store
        .append_updates(
            org,
            Uuid::now_v7(),
            INITIAL_GENERATION,
            &[update.as_slice()],
        )
        .await
        .expect_err("an unknown asset is refused");
    assert!(matches!(err, CrdtError::AssetNotFound), "got {err:?}");

    let other_org = support::org(&db.pool).await;
    let other_owner = support::member(&db.pool, other_org).await;
    let foreign = support::asset(&db.pool, other_org, other_owner, "doc").await;
    let err = store
        .append_updates(org, foreign, INITIAL_GENERATION, &[update.as_slice()])
        .await
        .expect_err("another org's asset is refused");
    assert!(matches!(err, CrdtError::AssetNotFound), "got {err:?}");
    assert_eq!(support::rows(&db.pool, "crdt_heads", org).await, 0);
    assert_eq!(support::rows(&db.pool, "crdt_heads", other_org).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn append_to_a_trashed_asset_is_refused_and_creates_no_head() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    support::trash(&db.pool, org, asset).await;
    let update = support::key_update("k", "v");
    let err = store
        .append_updates(org, asset, INITIAL_GENERATION, &[update.as_slice()])
        .await
        .expect_err("a trashed asset takes no update");
    assert!(matches!(err, CrdtError::AssetTrashed), "got {err:?}");
    assert_eq!(support::rows(&db.pool, "crdt_heads", org).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn trash_after_the_first_append_rolls_the_next_append_back() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let first = support::key_update("first", "1");
    store
        .append_updates(org, asset, INITIAL_GENERATION, &[first.as_slice()])
        .await
        .expect("the first append lands");
    support::trash(&db.pool, org, asset).await;
    let second = support::key_update("second", "2");
    let err = store
        .append_updates(org, asset, INITIAL_GENERATION, &[second.as_slice()])
        .await
        .expect_err("the trashed asset refuses the second append");
    assert!(matches!(err, CrdtError::AssetTrashed), "got {err:?}");
    assert_eq!(
        head_row(&db.pool, asset).await.0,
        1,
        "the rolled-back append took no seq"
    );
    db.finish().await;
}

#[tokio::test]
async fn stale_generation_is_refused_and_writes_nothing() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let update = support::key_update("k", "v");
    store
        .append_updates(org, asset, INITIAL_GENERATION, &[update.as_slice()])
        .await
        .expect("the first append lands");
    let err = store
        .append_updates(org, asset, 2, &[update.as_slice()])
        .await
        .expect_err("generation 2 is stale");
    assert!(
        matches!(err, CrdtError::StaleGeneration { current: 1 }),
        "got {err:?}"
    );
    assert_eq!(head_row(&db.pool, asset).await.0, 1);

    // An asset with no head: the refusal leaves no head behind either.
    let owner = support::member(&db.pool, org).await;
    let no_head = support::asset(&db.pool, org, owner, "doc").await;
    let err = store
        .append_updates(org, no_head, 2, &[update.as_slice()])
        .await
        .expect_err("generation 2 is stale for a new head");
    assert!(
        matches!(err, CrdtError::StaleGeneration { current: 1 }),
        "got {err:?}"
    );
    assert_eq!(support::rows(&db.pool, "crdt_heads", org).await, 1);
    db.finish().await;
}

#[tokio::test]
async fn eight_writers_with_25_single_appends_each_ack_seqs_1_to_200() {
    let (db, org, asset) = setup().await;
    let store = Arc::new(CrdtStore::new(db.pool.clone()));
    let mut writers = JoinSet::new();
    for writer in 0..8 {
        let store = Arc::clone(&store);
        writers.spawn(async move {
            let mut seqs = Vec::with_capacity(25);
            for i in 0..25 {
                let update = support::key_update(&format!("w{writer}-{i}"), "v");
                let ack = store
                    .append_updates(org, asset, INITIAL_GENERATION, &[update.as_slice()])
                    .await
                    .expect("a single update appends");
                assert_eq!(ack.first_seq, ack.last_seq, "one update takes one seq");
                seqs.push(ack.first_seq);
            }
            seqs
        });
    }
    let mut acked = Vec::new();
    while let Some(joined) = writers.join_next().await {
        match joined {
            Ok(seqs) => acked.extend(seqs),
            Err(err) => match err.try_into_panic() {
                Ok(panic) => std::panic::resume_unwind(panic),
                Err(err) => panic!("a writer task failed: {err}"),
            },
        }
    }
    acked.sort_unstable();
    assert_eq!(acked, (1..=200).collect::<Vec<i64>>());
    db.finish().await;
}

#[tokio::test]
async fn load_state_of_an_asset_without_a_head_is_empty() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let state = store
        .load_state(org, asset)
        .await
        .expect("an asset without a head loads");
    assert_eq!(
        state,
        DocState {
            generation: 1,
            last_seq: 0,
            compacted_seq: 0,
            current_snapshot_id: None,
            snapshot: None,
            updates: Vec::new(),
        }
    );
    db.finish().await;
}

#[tokio::test]
async fn load_state_refuses_missing_and_foreign_assets_and_allows_trashed_ones() {
    let (db, org, asset) = setup().await;
    let store = CrdtStore::new(db.pool.clone());
    let err = store
        .load_state(org, Uuid::now_v7())
        .await
        .expect_err("an unknown asset is refused");
    assert!(matches!(err, CrdtError::AssetNotFound), "got {err:?}");

    let other_org = support::org(&db.pool).await;
    let other_owner = support::member(&db.pool, other_org).await;
    let foreign = support::asset(&db.pool, other_org, other_owner, "doc").await;
    let err = store
        .load_state(org, foreign)
        .await
        .expect_err("another org's asset is refused");
    assert!(matches!(err, CrdtError::AssetNotFound), "got {err:?}");

    support::trash(&db.pool, org, asset).await;
    store
        .load_state(org, asset)
        .await
        .expect("a trashed asset still loads");
    db.finish().await;
}

#[tokio::test]
async fn load_state_returns_the_snapshot_and_the_updates_after_it_in_order() {
    let (db, org, asset) = setup().await;
    let pool = &db.pool;
    let raw = support::key_update("base", "snapshot");
    let compressed = zstd::bulk::compress(&raw, 3).expect("zstd compresses the snapshot");
    let mut snap = Snap::new(
        org,
        asset,
        "checkpoint",
        i64::try_from(compressed.len()).unwrap(),
    );
    snap.generation = 2;
    snap.compacted_seq = 1;
    snap.sha256 = support::sha256(&compressed);
    let snap_id = support::insert_snapshot(pool, &snap).await;
    support::insert_payload(pool, org, asset, snap_id, &compressed).await;
    support::insert_head(
        pool,
        org,
        asset,
        HeadSeed {
            generation: 2,
            last_seq: 3,
            compacted_seq: 1,
            current: Some(snap_id),
        },
    )
    .await;

    let u1 = support::key_update("u1", "1");
    let u2 = support::key_update("u2", "2");
    let u3 = support::key_update("u3", "3");
    let earlier = support::key_update("old", "0");
    support::try_insert_update(pool, org, asset, 2, 1, &u1)
        .await
        .unwrap();
    support::try_insert_update(pool, org, asset, 2, 2, &u2)
        .await
        .unwrap();
    support::try_insert_update(pool, org, asset, 2, 3, &u3)
        .await
        .unwrap();
    // An update of an earlier generation is not the head's, so it is not returned.
    support::try_insert_update(pool, org, asset, 1, 5, &earlier)
        .await
        .unwrap();

    let store = CrdtStore::new(db.pool.clone());
    let state = store.load_state(org, asset).await.expect("the state loads");
    assert_eq!(state.generation, 2);
    assert_eq!(state.last_seq, 3);
    assert_eq!(state.compacted_seq, 1);
    assert_eq!(state.current_snapshot_id, Some(snap_id));
    assert_eq!(state.snapshot, Some(raw));
    assert_eq!(
        state.updates,
        vec![
            StoredUpdate {
                seq: 2,
                payload: u2
            },
            StoredUpdate {
                seq: 3,
                payload: u3
            },
        ]
    );
    db.finish().await;
}

#[tokio::test]
async fn snapshot_store_round_trips_the_stored_bytes() {
    let (db, org, asset) = setup().await;
    let pool = &db.pool;
    let bytes = b"stored snapshot bytes".to_vec();
    let size = i64::try_from(bytes.len()).unwrap();
    let mut snap = Snap::new(org, asset, "checkpoint", size);
    snap.sha256 = support::sha256(&bytes);
    let id = support::insert_snapshot(pool, &snap).await;
    let meta = SnapshotMeta {
        id,
        org_id: org,
        asset_id: asset,
        size_bytes: size,
        sha256: support::sha256(&bytes),
        storage_backend: StorageBackend::Pg,
        storage_key: None,
    };
    let mut conn = pool.acquire().await.unwrap();
    PgSnapshotStore
        .put(&mut conn, &meta, &bytes)
        .await
        .expect("put stores the bytes");
    let back = PgSnapshotStore
        .get(&mut conn, &meta)
        .await
        .expect("get returns them");
    assert_eq!(back, bytes);
    drop(conn);
    assert_eq!(support::rows(pool, "crdt_snapshot_payloads", org).await, 1);
    db.finish().await;
}

#[tokio::test]
async fn snapshot_store_reports_s3_and_missing_payloads_as_unavailable() {
    let (db, org, asset) = setup().await;
    let pool = &db.pool;
    let s3 = Snap::new(org, asset, "checkpoint", 4).in_s3();
    let s3_meta = SnapshotMeta {
        id: s3.id,
        org_id: org,
        asset_id: asset,
        size_bytes: 4,
        sha256: [7; 32],
        storage_backend: StorageBackend::S3,
        storage_key: s3.key.clone(),
    };
    support::insert_snapshot(pool, &s3).await;
    let mut conn = pool.acquire().await.unwrap();
    let err = PgSnapshotStore
        .get(&mut conn, &s3_meta)
        .await
        .expect_err("an s3 snapshot has no PostgreSQL payload");
    assert!(matches!(err, CrdtError::SnapshotUnavailable), "got {err:?}");

    let no_payload = Snap::new(org, asset, "checkpoint", 4);
    let pg_meta = SnapshotMeta {
        id: no_payload.id,
        org_id: org,
        asset_id: asset,
        size_bytes: 4,
        sha256: [7; 32],
        storage_backend: StorageBackend::Pg,
        storage_key: None,
    };
    support::insert_snapshot(pool, &no_payload).await;
    let err = PgSnapshotStore
        .get(&mut conn, &pg_meta)
        .await
        .expect_err("a snapshot without a payload row is unavailable");
    assert!(matches!(err, CrdtError::SnapshotUnavailable), "got {err:?}");
    drop(conn);
    db.finish().await;
}

#[tokio::test]
async fn snapshot_store_refuses_bytes_that_do_not_match_their_metadata() {
    let (db, org, asset) = setup().await;
    let pool = &db.pool;
    let stored = b"payload bytes".to_vec();
    let size = i64::try_from(stored.len()).unwrap();

    // The row's digest is of other bytes than the payload holds.
    let mut wrong_digest = Snap::new(org, asset, "checkpoint", size);
    wrong_digest.sha256 = support::sha256(b"other bytes");
    let id = support::insert_snapshot(pool, &wrong_digest).await;
    support::insert_payload(pool, org, asset, id, &stored).await;
    let meta = SnapshotMeta {
        id,
        org_id: org,
        asset_id: asset,
        size_bytes: size,
        sha256: support::sha256(b"other bytes"),
        storage_backend: StorageBackend::Pg,
        storage_key: None,
    };
    let mut conn = pool.acquire().await.unwrap();
    let err = PgSnapshotStore
        .get(&mut conn, &meta)
        .await
        .expect_err("a digest mismatch is corrupt");
    assert!(matches!(err, CrdtError::SnapshotCorrupt), "got {err:?}");

    // The row's length is one byte longer than the payload.
    let mut wrong_size = Snap::new(org, asset, "checkpoint", size + 1);
    wrong_size.sha256 = support::sha256(&stored);
    let id = support::insert_snapshot(pool, &wrong_size).await;
    support::insert_payload(pool, org, asset, id, &stored).await;
    let meta = SnapshotMeta {
        id,
        org_id: org,
        asset_id: asset,
        size_bytes: size + 1,
        sha256: support::sha256(&stored),
        storage_backend: StorageBackend::Pg,
        storage_key: None,
    };
    let err = PgSnapshotStore
        .get(&mut conn, &meta)
        .await
        .expect_err("a length mismatch is corrupt");
    assert!(matches!(err, CrdtError::SnapshotCorrupt), "got {err:?}");
    drop(conn);
    db.finish().await;
}

#[tokio::test]
async fn builder_config_limits_are_applied_to_appends() {
    let (db, org, asset) = setup().await;
    let config = CrdtConfig {
        max_batch_updates: 2,
        ..CrdtConfig::default()
    };
    let store = CrdtStore::new(db.pool.clone()).with_config(config);
    let a = support::key_update("a", "1");
    let b = support::key_update("b", "2");
    let c = support::key_update("c", "3");
    let err = store
        .append_updates(
            org,
            asset,
            INITIAL_GENERATION,
            &[a.as_slice(), b.as_slice(), c.as_slice()],
        )
        .await
        .expect_err("the configured limit of 2 refuses three updates");
    assert!(matches!(err, CrdtError::BatchTooLarge), "got {err:?}");
    db.finish().await;
}
