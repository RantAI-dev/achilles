//! The concurrency key tests of plan section 6 for PR B: writers, compactions and restore-to-self
//! bumps running together, and the three forced interleavings of prepare and commit. Each test
//! panics in todo!() until slice B lands the bodies. Written by slice TB before the build; do not
//! edit to make a test pass.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use achilles_crdt::{CompactKind, CompactOutcome, CrdtError, CrdtStore, INITIAL_GENERATION};
use sqlx::PgPool;
use tokio::sync::{RwLock, watch};
use uuid::Uuid;

use crate::compaction_support::{
    Writer, append, body_text, doc_asset, head, join, key_names, payload_rows, replay,
    restore_to_self, snapshots, store, update_seqs,
};

const WRITERS: usize = 8;
const UPDATES_PER_WRITER: usize = 200;
const MIN_BUMPS: u32 = 3;

/// One acknowledged update: the generation it was written at, its seq, and the key it set.
#[derive(Debug, Clone)]
struct Ack {
    generation: i64,
    seq: i64,
    key: String,
}

/// Writes `UPDATES_PER_WRITER` updates, each setting its own key. A `StaleGeneration` is retried at
/// the generation it names. Every append runs under the read side of `gate`.
async fn write_all(
    store: Arc<CrdtStore>,
    gate: Arc<RwLock<()>>,
    org: Uuid,
    asset: Uuid,
    writer: usize,
) -> Vec<Ack> {
    let mut doc = Writer::default();
    let mut generation = INITIAL_GENERATION;
    let mut acks = Vec::with_capacity(UPDATES_PER_WRITER);
    for n in 0..UPDATES_PER_WRITER {
        let key = format!("w{writer}-{n}");
        let update = doc.key(&key, "value");
        loop {
            let guard = gate.read().await;
            let result = store
                .append_updates(org, asset, generation, &[update.as_slice()])
                .await;
            drop(guard);
            match result {
                Ok(ack) => {
                    assert_eq!(ack.first_seq, ack.last_seq, "one update per append");
                    acks.push(Ack {
                        generation: ack.generation,
                        seq: ack.first_seq,
                        key: key.clone(),
                    });
                    break;
                }
                Err(CrdtError::StaleGeneration { current }) => generation = current,
                Err(err) => panic!("append failed: {err:?}"),
            }
        }
    }
    acks
}

/// Compacts as a working snapshot and then checkpoints, until `stop` is `true`.
async fn compact_until_stopped(
    store: Arc<CrdtStore>,
    asset: Uuid,
    stop: watch::Receiver<bool>,
) -> u32 {
    let mut rounds = 0;
    loop {
        let stopped = *stop.borrow();
        if stopped {
            return rounds;
        }
        store.compact(asset, CompactKind::Working).await.unwrap();
        store.checkpoint(asset).await.unwrap();
        rounds += 1;
        tokio::task::yield_now().await;
    }
}

/// Every 50 ms, holds the write side of `gate` across a checkpoint and a restore-to-self bump, so
/// the bump happens while compactions are in flight. Runs until `stop` is `true` and at least
/// `MIN_BUMPS` bumps happened. Returns the bump count.
async fn bump_until_stopped(
    pool: PgPool,
    store: Arc<CrdtStore>,
    gate: Arc<RwLock<()>>,
    org: Uuid,
    asset: Uuid,
    stop: watch::Receiver<bool>,
) -> u32 {
    let mut bumps = 0;
    let mut tick = tokio::time::interval(Duration::from_millis(50));
    loop {
        let stopped = *stop.borrow();
        if stopped && bumps >= MIN_BUMPS {
            return bumps;
        }
        tick.tick().await;
        let _write = gate.write().await;
        restore_to_self(&store, &pool, org, asset).await;
        bumps += 1;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn eight_writers_with_compactions_and_restore_bumps_lose_no_acknowledged_update() {
    let (db, org, asset) = doc_asset().await;
    let store = Arc::new(store(&db.pool));
    let gate = Arc::new(RwLock::new(()));
    let (stop_tx, stop_rx) = watch::channel(false);

    let writers: Vec<_> = (0..WRITERS)
        .map(|writer| tokio::spawn(write_all(store.clone(), gate.clone(), org, asset, writer)))
        .collect();
    let compactor = tokio::spawn(compact_until_stopped(store.clone(), asset, stop_rx.clone()));
    let bumper = tokio::spawn(bump_until_stopped(
        db.pool.clone(),
        store.clone(),
        gate.clone(),
        org,
        asset,
        stop_rx,
    ));

    let mut acks = Vec::new();
    for writer in writers {
        acks.extend(join(writer).await);
    }
    // A compactor that already panicked has dropped its receiver. The join below reports that panic.
    stop_tx.send(true).ok();
    join(compactor).await;
    let bumps = join(bumper).await;
    assert!(bumps >= MIN_BUMPS, "only {bumps} bumps happened");

    let last = store.compact(asset, CompactKind::Working).await.unwrap();
    assert!(
        matches!(
            last,
            CompactOutcome::Compacted { .. } | CompactOutcome::NothingToDo
        ),
        "the final compaction ran alone: {last:?}"
    );

    assert_eq!(acks.len(), WRITERS * UPDATES_PER_WRITER);
    let state = store.load_state(org, asset).await.unwrap();
    let present = key_names(&replay(&state));
    for ack in &acks {
        assert!(
            present.contains(&ack.key),
            "acknowledged key {} is missing after the bumps",
            ack.key
        );
    }

    let mut by_generation: BTreeMap<i64, Vec<i64>> = BTreeMap::new();
    for ack in &acks {
        by_generation
            .entry(ack.generation)
            .or_default()
            .push(ack.seq);
    }
    for (generation, mut seqs) in by_generation {
        seqs.sort_unstable();
        let expected: Vec<i64> = (1..=i64::try_from(seqs.len()).unwrap()).collect();
        assert_eq!(
            seqs, expected,
            "generation {generation} has a gap or a duplicate"
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn an_append_between_prepare_and_commit_survives_the_merge() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[writer.text("hello "), writer.text("world")],
    )
    .await;
    let prepared = store
        .prepare_compaction(asset, CompactKind::Working)
        .await
        .unwrap();
    append(&store, org, asset, 1, &[writer.text("!")]).await;

    let outcome = store.commit_compaction(prepared).await.unwrap();

    assert!(
        matches!(
            outcome,
            CompactOutcome::Compacted {
                compacted_seq: 2,
                ..
            }
        ),
        "got {outcome:?}"
    );
    let row = head(&db.pool, asset).await.unwrap();
    assert_eq!(
        (row.last_seq, row.compacted_seq, row.pending_count),
        (3, 2, 1)
    );
    assert!(row.pending_since, "seq 3 waits for the next compaction");
    assert_eq!(update_seqs(&db.pool, asset, 1).await, vec![3]);
    let state = store.load_state(org, asset).await.unwrap();
    assert_eq!(state.updates.len(), 1);
    assert_eq!(
        row.pending_bytes,
        i64::try_from(state.updates[0].payload.len()).unwrap()
    );
    assert_eq!(body_text(&replay(&state)), "hello world!");
    db.finish().await;
}

#[tokio::test]
async fn a_generation_bump_between_prepare_and_commit_conflicts_and_changes_nothing() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(&store, org, asset, 1, &[writer.text("one")]).await;
    let prepared = store
        .prepare_compaction(asset, CompactKind::Working)
        .await
        .unwrap();
    // The bump needs last_seq == compacted_seq, so the head is checkpointed first.
    let checkpoint = match store.checkpoint(asset).await.unwrap() {
        CompactOutcome::Compacted { snapshot_id, .. } => snapshot_id,
        other => panic!("expected Compacted, got {other:?}"),
    };
    assert_eq!(restore_to_self(&store, &db.pool, org, asset).await, 2);

    let outcome = store.commit_compaction(prepared).await.unwrap();

    assert_eq!(outcome, CompactOutcome::Conflicted);
    let row = head(&db.pool, asset).await.unwrap();
    assert_eq!(
        (row.generation, row.current_snapshot_id),
        (2, Some(checkpoint))
    );
    assert_eq!(
        snapshots(&db.pool, asset).await.len(),
        1,
        "the conflicted merge wrote no row"
    );
    assert_eq!(payload_rows(&db.pool, asset).await, 1);
    db.finish().await;
}

#[tokio::test]
async fn two_prepares_from_one_state_committed_in_turn_give_one_compacted_and_one_conflicted() {
    let (db, org, asset) = doc_asset().await;
    let store = store(&db.pool);
    let mut writer = Writer::default();
    append(
        &store,
        org,
        asset,
        1,
        &[writer.text("one "), writer.text("two")],
    )
    .await;
    let first = store
        .prepare_compaction(asset, CompactKind::Working)
        .await
        .unwrap();
    let second = store
        .prepare_compaction(asset, CompactKind::Working)
        .await
        .unwrap();

    let won = store.commit_compaction(first).await.unwrap();
    let lost = store.commit_compaction(second).await.unwrap();

    let snapshot_id = match won {
        CompactOutcome::Compacted {
            snapshot_id,
            compacted_seq: 2,
        } => snapshot_id,
        other => panic!("expected the first commit to win, got {other:?}"),
    };
    assert_eq!(lost, CompactOutcome::Conflicted);
    assert_eq!(snapshots(&db.pool, asset).await.len(), 1);
    assert_eq!(payload_rows(&db.pool, asset).await, 1);
    assert_eq!(
        head(&db.pool, asset).await.unwrap().current_snapshot_id,
        Some(snapshot_id)
    );
    db.finish().await;
}
