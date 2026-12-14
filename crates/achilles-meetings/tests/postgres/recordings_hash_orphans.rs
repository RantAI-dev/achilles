//! PostgreSQL tests for recording orphan key draining, delete races, and late cleanup.

use std::collections::BTreeSet;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_meetings::recordings_for_test::{HashWorkerTimings, drain_orphan_recording_keys_with};
use achilles_meetings::{
    HashOutcome, RecordingStatus, RecordingStoreError, WebhookApplied, WebhookOutcome,
    apply_livekit_webhook_event, drain_orphan_recording_keys, hash_once, run_recording_hash_worker,
};
use serde_json::json;
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tokio::sync::{Notify, watch};

use crate::pg::TestDb;
use crate::recordings_hash_support::{
    FakeRecordingBlobStore, VerifyBehavior, VerifyGate, make_deps, storage_key_of,
    wait_for_blocked_lock_on_current_db,
};
use crate::recordings_support::{
    create_recording_in_status, insert_ready_blob, recording_status_and_reason, setup_live_meeting,
};

#[derive(Clone, Copy)]
enum DeleteTarget {
    Recording,
    Meeting,
    Organization,
}

#[tokio::test]
async fn plan_5b_deleted_before_claim_cleaned_by_worker_for_all_three_targets() {
    let db = TestDb::new().await;
    let store = FakeRecordingBlobStore::new();
    let mut keys = BTreeSet::new();

    for target in [
        DeleteTarget::Recording,
        DeleteTarget::Meeting,
        DeleteTarget::Organization,
    ] {
        let fix = setup_live_meeting(&db.pool, false).await;
        let rec_id = create_recording_in_status(
            &db.pool,
            fix.org_id,
            fix.meeting_id,
            fix.session_number,
            &fix.room_name,
            Some(fix.host_id),
            RecordingStatus::Processing,
        )
        .await;
        keys.insert(storage_key_of(&db.pool, rec_id).await);

        match target {
            DeleteTarget::Recording => {
                sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
                    .bind(rec_id)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
            DeleteTarget::Meeting => {
                sqlx::query("DELETE FROM meetings WHERE id = $1")
                    .bind(fix.meeting_id)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
            DeleteTarget::Organization => {
                sqlx::query("DELETE FROM organizations WHERE id = $1")
                    .bind(fix.org_id)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
        }
    }

    let deps = make_deps(db.pool.clone(), store.clone());
    let (tx_shut, rx_shut) = watch::channel(false);
    let worker = tokio::spawn(run_recording_hash_worker(deps, rx_shut));

    for _ in 0..500 {
        let remaining: i64 =
            sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
                .fetch_one(&db.pool)
                .await
                .unwrap();
        if remaining == 0 {
            break;
        }
        tokio::task::yield_now().await;
    }

    tx_shut.send(true).unwrap();
    worker.await.unwrap();

    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(remaining, 0);
    assert_eq!(
        store.delete_calls().into_iter().collect::<BTreeSet<_>>(),
        keys
    );
    assert!(store.verify_calls().is_empty());
    assert!(store.insert_calls().is_empty());

    db.finish().await;
}

async fn run_uncommitted_delete_during_read_race(pool: &PgPool, target: DeleteTarget) {
    let fix = setup_live_meeting(pool, false).await;
    let rec_id = create_recording_in_status(
        pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let key = storage_key_of(pool, rec_id).await;

    let store = FakeRecordingBlobStore::new();
    let gate = VerifyGate {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
    };
    store.push_verify(
        &key,
        VerifyBehavior::Gated {
            gate: gate.clone(),
            result: Ok(FakeRecordingBlobStore::default_verified()),
        },
    );

    let deps = make_deps(pool.clone(), store.clone());
    let worker = tokio::spawn(async move { hash_once(&deps).await.unwrap() });
    tokio::time::timeout(Duration::from_secs(10), gate.entered.notified())
        .await
        .expect("timed out waiting for the gated store call to start");

    // Hold a real uncommitted delete open across the finish lock acquisition.
    let mut del_tx = pool.begin().await.unwrap();
    match target {
        DeleteTarget::Recording => {
            sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
                .bind(rec_id)
                .execute(&mut *del_tx)
                .await
                .unwrap();
        }
        DeleteTarget::Meeting => {
            sqlx::query("DELETE FROM meetings WHERE id = $1")
                .bind(fix.meeting_id)
                .execute(&mut *del_tx)
                .await
                .unwrap();
        }
        DeleteTarget::Organization => {
            sqlx::query("DELETE FROM organizations WHERE id = $1")
                .bind(fix.org_id)
                .execute(&mut *del_tx)
                .await
                .unwrap();
        }
    }

    gate.release.notify_one();
    wait_for_blocked_lock_on_current_db(pool, false).await;

    del_tx.commit().await.unwrap();

    assert_eq!(worker.await.unwrap(), HashOutcome::Deleted);
    let blobs_for_key: i64 =
        sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
            .bind(&key)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(blobs_for_key, 0);

    let orphan_left: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM meeting_recording_orphan_keys WHERE storage_key = $1",
    )
    .bind(&key)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(orphan_left, 0);
    assert_eq!(store.delete_calls(), vec![key]);

    if !matches!(target, DeleteTarget::Organization) {
        sqlx::query("DELETE FROM organizations WHERE id = $1")
            .bind(fix.org_id)
            .execute(pool)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn plan_5c_uncommitted_delete_during_read_waits_inserts_nothing_and_cleans_orphan() {
    let db = TestDb::new().await;
    for target in [
        DeleteTarget::Recording,
        DeleteTarget::Meeting,
        DeleteTarget::Organization,
    ] {
        run_uncommitted_delete_during_read_race(&db.pool, target).await;
    }
    db.finish().await;
}

#[tokio::test]
async fn orphan_table_skips_used_keys_moves_failed_to_back_and_takes_two_turns_for_25() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    // 1. Key still used by a `meeting_recordings` row.
    let active_rec = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let used_by_rec = storage_key_of(&db.pool, active_rec).await;

    // 2. Key still used by a `blobs` row.
    let blob_id = insert_ready_blob(&db.pool, fix.org_id).await;
    let used_by_blob: String = sqlx::query_scalar("SELECT storage_key FROM blobs WHERE id = $1")
        .bind(blob_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();

    for key in [&used_by_rec, &used_by_blob] {
        sqlx::query("INSERT INTO meeting_recording_orphan_keys (storage_key) VALUES ($1)")
            .bind(key)
            .execute(&db.pool)
            .await
            .unwrap();
    }

    let opts = PgConnectOptions::from_str(&std::env::var("TEST_DATABASE_URL").unwrap())
        .unwrap()
        .database(db.db_name());
    let single_pool = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(opts)
        .await
        .unwrap();
    let store = FakeRecordingBlobStore::new();
    store.set_conn_check_pools(single_pool.clone());
    let deps = make_deps(single_pool.clone(), store.clone());

    assert_eq!(drain_orphan_recording_keys(&deps).await.unwrap(), 2);
    assert!(store.delete_calls().is_empty());
    let orphan_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(orphan_count, 0);

    // 3. 25 orphan keys take two turns (20 then 5), and a failed delete stays and goes to the back.
    let mut keys_25 = Vec::new();
    for i in 0_i32..25 {
        let key = format!("egress/{}/orphan-{i:02}.mp4", fix.org_id.hyphenated());
        sqlx::query(
            "INSERT INTO meeting_recording_orphan_keys (storage_key, updated_at) \
             VALUES ($1, '2026-01-01T00:00:00Z'::timestamptz + ($2 * interval '1 second'))",
        )
        .bind(&key)
        .bind(i)
        .execute(&db.pool)
        .await
        .unwrap();
        keys_25.push(key);
    }

    // Fail only the first key (`orphan-00`) on turn 1; keys 01..=19 must still be deleted (no starvation).
    store.push_delete_result(
        &keys_25[0],
        Err(RecordingStoreError::Unavailable("s3 timeout".to_owned())),
    );
    let removed_turn_1 = drain_orphan_recording_keys(&deps).await.unwrap();
    assert_eq!(removed_turn_1, 19);

    let left_after_turn_1: Vec<String> = sqlx::query_scalar(
        "SELECT storage_key FROM meeting_recording_orphan_keys ORDER BY updated_at ASC, storage_key ASC",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    // Keys 20..=24 come first; failed `orphan-00` moved to the back.
    assert_eq!(
        left_after_turn_1,
        vec![
            keys_25[20].clone(),
            keys_25[21].clone(),
            keys_25[22].clone(),
            keys_25[23].clone(),
            keys_25[24].clone(),
            keys_25[0].clone(),
        ]
    );

    // Turn 2 deletes keys 20..=24 FIRST, and `orphan-00` LAST (6 total).
    let calls_before_turn_2 = store.delete_calls().len();
    let removed_turn_2 = drain_orphan_recording_keys(&deps).await.unwrap();
    assert_eq!(removed_turn_2, 6);
    assert_eq!(
        &store.delete_calls()[calls_before_turn_2..],
        &[
            keys_25[20].clone(),
            keys_25[21].clone(),
            keys_25[22].clone(),
            keys_25[23].clone(),
            keys_25[24].clone(),
            keys_25[0].clone(),
        ]
    );

    // Insert 25 clean keys to prove 25 healthy keys take exactly two turns (20, then 5).
    for i in 0..25 {
        let key = format!("egress/{}/batch-{i:02}.mp4", fix.org_id.hyphenated());
        sqlx::query("INSERT INTO meeting_recording_orphan_keys (storage_key) VALUES ($1)")
            .bind(&key)
            .execute(&db.pool)
            .await
            .unwrap();
    }
    assert_eq!(drain_orphan_recording_keys(&deps).await.unwrap(), 20);
    assert_eq!(drain_orphan_recording_keys(&deps).await.unwrap(), 5);
    assert_eq!(drain_orphan_recording_keys(&deps).await.unwrap(), 0);

    single_pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn late_success_after_failed_and_deleted_recording_deletes_the_file() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let key = storage_key_of(&db.pool, rec_id).await;

    let store = FakeRecordingBlobStore::new();
    let gate = VerifyGate {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
    };
    // Worker 1's read is gated; the queued result is the later run that fails the row.
    store.push_verify(
        &key,
        VerifyBehavior::Gated {
            gate: gate.clone(),
            result: Ok(FakeRecordingBlobStore::default_verified()),
        },
    );
    store.push_verify(
        &key,
        VerifyBehavior::Immediate(Err(RecordingStoreError::Missing)),
    );

    let deps = make_deps(db.pool.clone(), store.clone());
    let worker_deps = deps.clone();
    let worker = tokio::spawn(async move { hash_once(&worker_deps).await.unwrap() });
    tokio::time::timeout(Duration::from_secs(10), gate.entered.notified())
        .await
        .expect("timed out waiting for the gated store call to start");

    // A second run takes the row (expired lease), fails it, and the row is then deleted.
    sqlx::query(
        "UPDATE meeting_recordings SET processing_lease_until = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(rec_id)
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Failed);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Failed
    );
    // The trigger stores only rows deleted while `processing`, so nothing is recorded here.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let orphans: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(orphans, 0);

    // The late worker must still see to its own file: inserted as an orphan, then drained.
    gate.release.notify_one();
    assert_eq!(worker.await.unwrap(), HashOutcome::Deleted);
    assert_eq!(store.delete_calls(), vec![key.clone()]);
    let orphans: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(orphans, 0);
    let blobs_for_key: i64 =
        sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
            .bind(&key)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(blobs_for_key, 0);

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    db.finish().await;
}

#[tokio::test]
async fn late_success_after_ready_and_deleted_recording_keeps_file_blob_stays() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let key = storage_key_of(&db.pool, rec_id).await;

    let store = FakeRecordingBlobStore::new();
    let gate = VerifyGate {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
    };
    store.push_verify(
        &key,
        VerifyBehavior::Gated {
            gate: gate.clone(),
            result: Ok(FakeRecordingBlobStore::default_verified()),
        },
    );
    // The later run that completes while worker 1 is stalled.
    store.push_verify(
        &key,
        VerifyBehavior::Immediate(Ok(FakeRecordingBlobStore::default_verified())),
    );

    let deps = make_deps(db.pool.clone(), store.clone());
    let worker_deps = deps.clone();
    let worker = tokio::spawn(async move { hash_once(&worker_deps).await.unwrap() });
    tokio::time::timeout(Duration::from_secs(10), gate.entered.notified())
        .await
        .expect("timed out waiting for the gated store call to start");

    // A second run takes the row (expired lease) and makes it `ready` with a blob row.
    sqlx::query(
        "UPDATE meeting_recordings SET processing_lease_until = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(rec_id)
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Ready);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Ready
    );

    // The ready row is deleted while its blob row stays: the trigger stores nothing,
    // and the blob row is what must keep the object alive.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let blob_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
        .bind(&key)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(blob_rows, 1);

    gate.release.notify_one();
    assert_eq!(worker.await.unwrap(), HashOutcome::Deleted);
    // The drain's in-use check, not the late worker, decides about the delete.
    assert!(store.delete_calls().is_empty());
    let orphans: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(orphans, 0);
    let blob_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
        .bind(&key)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(blob_rows, 1);

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    db.finish().await;
}

#[tokio::test]
async fn late_egress_ended_after_delete_drains_file_for_all_three_targets() {
    let db = TestDb::new().await;

    for (idx, target) in [
        DeleteTarget::Recording,
        DeleteTarget::Meeting,
        DeleteTarget::Organization,
    ]
    .into_iter()
    .enumerate()
    {
        let fix = setup_live_meeting(&db.pool, false).await;
        let rec_id = create_recording_in_status(
            &db.pool,
            fix.org_id,
            fix.meeting_id,
            fix.session_number,
            &fix.room_name,
            Some(fix.host_id),
            RecordingStatus::Recording,
        )
        .await;
        let key = storage_key_of(&db.pool, rec_id).await;

        match target {
            DeleteTarget::Recording => {
                sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
                    .bind(rec_id)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
            DeleteTarget::Meeting => {
                sqlx::query("DELETE FROM meetings WHERE id = $1")
                    .bind(fix.meeting_id)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
            DeleteTarget::Organization => {
                sqlx::query("DELETE FROM organizations WHERE id = $1")
                    .bind(fix.org_id)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
        }

        // The recorder ends after the rows are gone: the strict key has no recording
        // row, so the webhook stores it as an orphan key.
        let evt = serde_json::to_vec(&json!({
            "id": format!("evt_deleted_recording_{idx}"),
            "event": "egress_ended",
            "egressInfo": {
                "egressId": format!("EG_deleted_recording_{idx}"),
                "roomName": fix.room_name,
                "status": "EGRESS_COMPLETE",
                "fileResults": [{
                    "filename": key,
                    "location": "https://s3.local/late.mp4",
                    "size": 2048
                }]
            }
        }))
        .unwrap();
        let applied = apply_livekit_webhook_event(&db.pool, &evt).await.unwrap();
        assert_eq!(
            applied,
            WebhookApplied {
                outcome: WebhookOutcome::Handled,
                wake_reconcile: false,
                wake_hash: true,
            },
            "case {idx}"
        );

        // One worker turn deletes the late file and empties the orphan table.
        let store = FakeRecordingBlobStore::new();
        let deps = make_deps(db.pool.clone(), store.clone());
        let removed = drain_orphan_recording_keys(&deps).await.unwrap();
        assert_eq!(removed, 1, "case {idx}");
        assert_eq!(store.delete_calls(), vec![key.clone()], "case {idx}");
        let orphans: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(orphans, 0, "case {idx}");
        let blob_rows: i64 =
            sqlx::query_scalar("SELECT count(*) FROM blobs WHERE storage_key = $1")
                .bind(&key)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(blob_rows, 0, "case {idx}");

        sqlx::query("DELETE FROM organizations WHERE id = $1")
            .bind(fix.org_id)
            .execute(&db.pool)
            .await
            .unwrap();
    }
    db.finish().await;
}

#[tokio::test]
async fn drain_delete_timeout_ends_turn_after_moving_key_to_back() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let k_slow = format!("egress/{}/drain-slow.mp4", fix.org_id.hyphenated());
    let k_next1 = format!("egress/{}/drain-next1.mp4", fix.org_id.hyphenated());
    let k_next2 = format!("egress/{}/drain-next2.mp4", fix.org_id.hyphenated());
    for (i, key) in [&k_slow, &k_next1, &k_next2].iter().enumerate() {
        sqlx::query(
            "INSERT INTO meeting_recording_orphan_keys (storage_key, updated_at) \
             VALUES ($1, '2026-01-01T00:00:00Z'::timestamptz + ($2 * interval '1 second'))",
        )
        .bind(key)
        .bind(i as i32)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    let store = FakeRecordingBlobStore::new();
    // The slow key hangs on both turns that reach it.
    store.push_delete_hang(&k_slow, Arc::new(Notify::new()));
    store.push_delete_hang(&k_slow, Arc::new(Notify::new()));
    let deps = make_deps(db.pool.clone(), store.clone());
    let timings = HashWorkerTimings {
        delete_timeout: Duration::from_millis(50),
        ..HashWorkerTimings::DEFAULT
    };

    // Turn 1: the timed-out delete ends the turn after the slow key is moved to the
    // back, so the two newer keys are not tried yet.
    let removed = drain_orphan_recording_keys_with(&deps, timings, None)
        .await
        .unwrap();
    assert_eq!(removed, 0);
    assert_eq!(store.delete_calls(), vec![k_slow.clone()]);
    let left_count: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(left_count, 3);

    // Turn 2: the two newer keys are tried before the slow one, which times out again
    // and stays.
    let removed = drain_orphan_recording_keys_with(&deps, timings, None)
        .await
        .unwrap();
    assert_eq!(removed, 2);
    assert_eq!(
        store.delete_calls(),
        vec![
            k_slow.clone(),
            k_next1.clone(),
            k_next2.clone(),
            k_slow.clone()
        ]
    );
    let left: Vec<String> =
        sqlx::query_scalar("SELECT storage_key FROM meeting_recording_orphan_keys")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(left, vec![k_slow]);

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    db.finish().await;
}

#[tokio::test]
async fn drain_out_of_budget_tries_one_key_and_goes_on_with_the_others_next_turn() {
    let db = TestDb::new().await;
    let keys = ["a", "b", "c"].map(|k| format!("egress/budget/{k}.mp4"));
    for key in &keys {
        sqlx::query("INSERT INTO meeting_recording_orphan_keys (storage_key) VALUES ($1)")
            .bind(key)
            .execute(&db.pool)
            .await
            .unwrap();
    }
    let store = FakeRecordingBlobStore::new();
    let [a, b, _] = &keys;
    store.push_delete_result(a, Err(RecordingStoreError::Unavailable("slow".to_owned())));
    let deps = make_deps(db.pool.clone(), store.clone());
    // A budget of zero is used up after the first key, without any waiting.
    let timings = HashWorkerTimings {
        drain_budget: Duration::ZERO,
        ..HashWorkerTimings::DEFAULT
    };

    for (removed, calls) in [(0, vec![a.clone()]), (1, vec![a.clone(), b.clone()])] {
        let turn = drain_orphan_recording_keys_with(&deps, timings, None).await;
        assert_eq!(turn.unwrap(), removed);
        assert_eq!(store.delete_calls(), calls);
    }
    db.finish().await;
}

#[tokio::test]
async fn drain_shutdown_ends_promptly_during_hung_delete() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let k_slow = format!("egress/{}/drain-shut-slow.mp4", fix.org_id.hyphenated());
    let k_next = format!("egress/{}/drain-shut-next.mp4", fix.org_id.hyphenated());
    for (i, key) in [&k_slow, &k_next].iter().enumerate() {
        sqlx::query(
            "INSERT INTO meeting_recording_orphan_keys (storage_key, updated_at) \
             VALUES ($1, '2026-01-01T00:00:00Z'::timestamptz + ($2 * interval '1 second'))",
        )
        .bind(key)
        .bind(i as i32)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    let store = FakeRecordingBlobStore::new();
    let entered = Arc::new(Notify::new());
    store.push_delete_hang(&k_slow, entered.clone());
    let deps = make_deps(db.pool.clone(), store.clone());
    // A delete timeout an order of magnitude longer than the test: only shutdown may end it.
    let timings = HashWorkerTimings {
        delete_timeout: Duration::from_secs(60),
        ..HashWorkerTimings::DEFAULT
    };
    let (tx_shut, mut rx_shut) = watch::channel(false);
    let drain_deps = deps.clone();
    let drain = tokio::spawn(async move {
        drain_orphan_recording_keys_with(&drain_deps, timings, Some(&mut rx_shut)).await
    });

    tokio::time::timeout(Duration::from_secs(10), entered.notified())
        .await
        .expect("timed out waiting for the gated store call to start");
    tx_shut.send(true).unwrap();
    let removed = tokio::time::timeout(Duration::from_secs(2), drain)
        .await
        .expect("drain must end promptly when shutdown is set")
        .unwrap()
        .unwrap();
    assert_eq!(removed, 0);
    // The hung key was being deleted; it stays, and the next key was never tried.
    assert_eq!(store.delete_calls(), vec![k_slow.clone()]);
    let left: Vec<String> =
        sqlx::query_scalar("SELECT storage_key FROM meeting_recording_orphan_keys")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(left.len(), 2);

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    db.finish().await;
}
