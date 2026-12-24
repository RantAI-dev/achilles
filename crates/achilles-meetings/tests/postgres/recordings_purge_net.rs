//! PostgreSQL tests for the second net of the purge, which finds leftovers in object storage
//! that no purge row names, and for the loop that runs the net and the passes.

use std::time::Duration;

use achilles_meetings::recordings_for_test::{
    PurgeTimings, recording_output_key, run_recording_purge_with_timings,
};
use achilles_meetings::{RecordingStatus, purge_second_net_once};
use sqlx::PgPool;
use tokio::sync::watch;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{
    composing_recording, purge_of, run_composing_to_failed, rust_recording_in,
};
use crate::recordings_purge_support::{
    CallKind, FakePurgeStore, StoreCall, left_of, log_key, long_ago, pass, plain_key, purge_deps,
    ready_recording, seed_leftovers,
};
use crate::recordings_support::{RecordingFixture, setup_live_meeting};

async fn forget_purge_row(pool: &PgPool, recording_id: Uuid) {
    let deleted = sqlx::query("DELETE FROM meeting_recording_purges WHERE recording_id = $1")
        .bind(recording_id)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(deleted.rows_affected(), 1);
}

/// A recording of the database that failed and whose purge row is lost.
async fn ended_without_row(pool: &PgPool, fix: &RecordingFixture) -> Uuid {
    let rec = composing_recording(pool, fix).await;
    assert!(run_composing_to_failed(pool, rec, "deadline_passed").await);
    forget_purge_row(pool, rec).await;
    rec
}

async fn purge_org_of(pool: &PgPool, recording_id: Uuid) -> Option<Uuid> {
    sqlx::query_scalar("SELECT org_id FROM meeting_recording_purges WHERE recording_id = $1")
        .bind(recording_id)
        .fetch_optional(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn the_second_net_writes_a_row_for_leftovers_of_ended_and_missing_recordings_only() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let org = fix.org_id;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    // Still captured or put together: their objects are in use.
    let composing = composing_recording(&db.pool, &fix).await;
    // Ended, and their purge rows are lost, as after a restore of an older database.
    let (ready, _) = ready_recording(&db.pool, &fix, 1).await;
    let failed = composing_recording(&db.pool, &fix).await;
    assert!(run_composing_to_failed(&db.pool, failed, "deadline_passed").await);
    let misfiled = composing_recording(&db.pool, &fix).await;
    assert!(run_composing_to_failed(&db.pool, misfiled, "deadline_passed").await);
    for rec in [ready, failed, misfiled] {
        forget_purge_row(&db.pool, rec).await;
    }
    // Ended, and its purge row is at work.
    let (watched, _) = ready_recording(&db.pool, &fix, 1).await;
    sqlx::query(
        "UPDATE meeting_recording_purges SET passes = 3, next_at = now() + interval '1 hour' \
         WHERE recording_id = $1",
    )
    .bind(watched)
    .execute(&db.pool)
    .await
    .unwrap();
    let active = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;

    for rec in [composing, ready, failed, watched, active] {
        store.put(&log_key(org, rec, 1, 0));
    }
    // An ended recording whose name lies under another organization than its own.
    let other_org = Uuid::now_v7();
    store.put(&log_key(other_org, misfiled, 1, 0));
    // Recordings the database does not know: a log, an open log upload, an open upload of a
    // compose run, and an open upload under the other recorder's name.
    let [
        gone_log,
        gone_log_upload,
        gone_run_upload,
        gone_plain_upload,
    ] = [(); 4].map(|()| Uuid::now_v7());
    for seq in 0..3 {
        store.put_at(&log_key(other_org, gone_log, 1, seq), long_ago());
    }
    store.open_upload_at(&log_key(org, gone_log_upload, 1, 0), "log", long_ago());
    store.open_upload_at(
        &recording_output_key(org, gone_run_upload, 4),
        "run",
        long_ago(),
    );
    store.open_upload(&plain_key(org, gone_plain_upload), "other-recorder");
    // Names that are no recording's.
    store.put("recording-logs/readme.txt");
    store.put("recording-logs/not-an-id/also-not/0000000001-000000.mlog");
    store.open_upload(
        &format!("egress/{}/blob-{}.mp4", org.hyphenated(), gone_plain_upload),
        "odd",
    );
    let stored_before = store.left_under("");

    let report = purge_second_net_once(&deps).await.unwrap();
    assert_eq!(
        (report.skipped_locked, report.armed, report.failed_calls),
        (false, 5, 0)
    );

    for (rec, expected_org) in [
        (ready, org),
        (failed, org),
        (gone_log, other_org),
        (gone_log_upload, org),
        (gone_run_upload, org),
    ] {
        let purge = purge_of(&db.pool, rec)
            .await
            .unwrap_or_else(|| panic!("a row for {rec}"));
        assert_eq!((purge.version, purge.passes, purge.is_due), (1, 0, true));
        assert_eq!(purge_org_of(&db.pool, rec).await, Some(expected_org));
    }
    for rec in [composing, active, misfiled, gone_plain_upload] {
        assert_eq!(purge_of(&db.pool, rec).await, None, "no row for {rec}");
    }
    // The row that was there is not written again.
    let purge = purge_of(&db.pool, watched).await.unwrap();
    assert_eq!((purge.version, purge.passes, purge.is_due), (1, 3, false));

    // The net itself only lists.
    assert!(
        store
            .calls()
            .iter()
            .all(|call| matches!(call, StoreCall::List { .. } | StoreCall::ListUploads { .. })),
        "{:?}",
        store.calls()
    );
    assert_eq!(store.left_under(""), stored_before);

    // A second run finds every leftover watched.
    let again = purge_second_net_once(&deps).await.unwrap();
    assert_eq!((again.armed, again.failed_calls), (0, 0));
    assert_eq!(again.found, report.found);

    // The passes then remove what the net found, and nothing of the recordings that go on.
    pass(&deps).await;
    for (rec_org, rec) in [(org, ready), (org, failed), (other_org, gone_log)] {
        assert!(store.left_under(&log_key(rec_org, rec, 1, 0)).is_empty());
    }
    assert!(!store.has_upload(&log_key(org, gone_log_upload, 1, 0)));
    assert!(!store.has_upload(&recording_output_key(org, gone_run_upload, 4)));
    assert!(store.has_upload(&plain_key(org, gone_plain_upload)));
    for rec in [composing, active, watched] {
        assert!(store.has_object(&log_key(org, rec, 1, 0)), "{rec}");
    }
    assert!(store.has_object(&log_key(other_org, misfiled, 1, 0)));

    db.finish().await;
}

#[tokio::test]
async fn a_second_net_with_a_failed_listing_says_so_and_keeps_what_the_others_found() {
    let db = TestDb::new().await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    // Two recordings that ended and whose purge rows are lost.
    let fix = setup_live_meeting(&db.pool, false).await;
    let org = fix.org_id;
    let by_log = ended_without_row(&db.pool, &fix).await;
    let by_upload = ended_without_row(&db.pool, &fix).await;
    store.put(&log_key(org, by_log, 1, 0));
    store.open_upload(&recording_output_key(org, by_upload, 1), "run");

    store.fail_next(CallKind::List, 1);
    let report = purge_second_net_once(&deps).await.unwrap();
    assert_eq!((report.armed, report.failed_calls), (1, 1));
    assert_eq!(purge_of(&db.pool, by_log).await, None);
    assert!(purge_of(&db.pool, by_upload).await.is_some());

    let report = purge_second_net_once(&deps).await.unwrap();
    assert_eq!((report.armed, report.failed_calls), (1, 0));
    assert!(purge_of(&db.pool, by_log).await.is_some());

    db.finish().await;
}

#[tokio::test]
async fn the_loop_runs_the_second_net_on_its_first_turn_and_then_works_on_the_due_rows() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    // A deleted recording with a row, and a log nobody knows.
    let rec = composing_recording(&db.pool, &fix).await;
    seed_leftovers(&store, fix.org_id, rec);
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec)
        .execute(&db.pool)
        .await
        .unwrap();
    let (unknown_org, unknown) = (Uuid::now_v7(), Uuid::now_v7());
    store.put_at(&log_key(unknown_org, unknown, 1, 0), long_ago());

    let timings = PurgeTimings {
        poll_interval: Duration::from_millis(20),
        ..PurgeTimings::DEFAULT
    };
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let running = tokio::spawn(run_recording_purge_with_timings(
        deps.clone(),
        timings,
        shutdown_rx,
    ));

    tokio::time::timeout(Duration::from_secs(20), async {
        while !store.left_under("").is_empty() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the loop removes both leftovers");
    assert!(left_of(&store, fix.org_id, rec).is_empty());
    assert!(purge_of(&db.pool, unknown).await.is_some());

    // Some more turns: the second net does not run again within its day.
    tokio::time::sleep(Duration::from_millis(200)).await;
    shutdown_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .expect("the loop stops on shutdown")
        .unwrap();

    let calls = store.calls();
    assert_eq!(
        calls.first(),
        Some(&StoreCall::List {
            prefix: "recording-logs/".to_owned()
        })
    );
    let whole_bucket_listings = calls
        .iter()
        .filter(|call| matches!(call, StoreCall::ListUploads { prefix } if prefix == "egress/"))
        .count();
    assert_eq!(whole_bucket_listings, 1);

    db.finish().await;
}
