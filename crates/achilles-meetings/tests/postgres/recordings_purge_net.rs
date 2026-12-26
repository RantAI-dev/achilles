//! PostgreSQL tests for the second net of the purge, which finds leftovers in object storage
//! that no purge row names, and for the loop that runs the net and the passes.

use std::time::Duration;

use achilles_meetings::recordings_for_test::{
    PurgeTimings, ReasonRule, purge_second_net_once_with, recording_output_key,
    run_recording_purge_with_timings, to_failed,
};
use achilles_meetings::{
    RecordingEndReason, RecordingStatus, SecondNetReport, purge_once, purge_second_net_once,
};
use sqlx::PgPool;
use tokio::sync::watch;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{
    composed_recording, composing_recording, purge_of, run_composing_to_failed, rust_recording_in,
};
use crate::recordings_purge_support::{
    CallKind, FakePurgeStore, LogLines, StoreCall, ago, left_of, log_key, long_ago, pass,
    plain_key, purge_deps, ready_recording, seed_leftovers,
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

/// The same, but its file was being checked when it failed, so it owns the name of compose run
/// `fence`.
async fn ended_with_file_without_row(pool: &PgPool, fix: &RecordingFixture, fence: i64) -> Uuid {
    let rec = composed_recording(pool, fix, fence).await;
    let mut tx = achilles_db::begin_request(pool).await.unwrap();
    assert!(
        to_failed(
            &mut tx,
            rec,
            RecordingEndReason::ProcessingFailed,
            ReasonRule::Override,
        )
        .await
        .unwrap()
    );
    tx.commit().await.unwrap();
    forget_purge_row(pool, rec).await;
    let owned: Option<String> =
        sqlx::query_scalar("SELECT storage_key FROM meeting_recordings WHERE id = $1")
            .bind(rec)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(owned, Some(recording_output_key(fix.org_id, rec, fence)));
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
async fn an_upload_under_the_name_of_its_own_file_alone_gives_a_ready_recording_no_row() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let org = fix.org_id;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    let mut recordings = Vec::new();
    for _ in 0..4 {
        let (rec, _) = ready_recording(&db.pool, &fix, 2).await;
        forget_purge_row(&db.pool, rec).await;
        let owned = recording_output_key(org, rec, 2);
        store.put(&owned);
        store.open_upload(&owned, "same-run");
        recordings.push(rec);
    }
    let [alone, with_log, with_log_upload, with_other_run] = recordings[..] else {
        panic!("four recordings");
    };
    store.open_upload(&recording_output_key(org, alone, 2), "same-run-again");
    store.put(&log_key(org, with_log, 1, 0));
    store.open_upload(&log_key(org, with_log_upload, 1, 0), "log-upload");
    // Listed before the upload under the name of the file.
    store.open_upload(&recording_output_key(org, with_other_run, 1), "earlier-run");
    // The purge ends such an upload of a failed recording once its day is over.
    let failed = ended_with_file_without_row(&db.pool, &fix, 1).await;
    store.open_upload(&recording_output_key(org, failed, 1), "run");

    let report = purge_second_net_once(&deps).await.unwrap();
    assert_eq!((report.found, report.armed, report.held_back), (5, 4, 0));
    assert_eq!(purge_of(&db.pool, alone).await, None);
    for rec in [with_log, with_log_upload, with_other_run, failed] {
        assert!(purge_of(&db.pool, rec).await.is_some(), "{rec}");
    }

    // The pass takes what is left over and keeps each file with its uploads. The upload of the
    // failed recording waits.
    let report = pass(&deps).await;
    assert_eq!((report.rows, report.deleted, report.aborted), (4, 1, 2));
    assert!(store.has_upload(&recording_output_key(org, failed, 1)));
    for rec in recordings {
        let owned = recording_output_key(org, rec, 2);
        assert!(store.has_object(&owned) && store.has_upload(&owned));
        assert!(!store.was_removed(&owned));
    }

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

const HOUR: Duration = Duration::from_secs(60 * 60);
const MINUTE: Duration = Duration::from_secs(60);

#[tokio::test]
async fn an_unknown_recording_gets_its_row_only_when_all_of_it_is_more_than_96_hours_old() {
    let db = TestDb::new().await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);
    let org = Uuid::now_v7();
    let old = ago(96 * HOUR + MINUTE);
    let young = ago(96 * HOUR - MINUTE);

    // Every recording has two old objects and two old uploads. Of each one but the first, one
    // more thing is young or comes without a time.
    let recordings = [(); 7].map(|()| Uuid::now_v7());
    for rec in recordings {
        store.put_at(&log_key(org, rec, 1, 0), old);
        store.put_at(&log_key(org, rec, 1, 1), old);
        store.open_upload_at(&log_key(org, rec, 1, 2), "log", old);
        store.open_upload_at(&recording_output_key(org, rec, 1), "run", old);
    }
    let [
        all_old,
        young_object,
        young_log_upload,
        young_run_upload,
        undated_object,
        undated_upload,
        young_elsewhere,
    ] = recordings;
    store.put_at(&log_key(org, young_object, 2, 0), young);
    store.open_upload_at(&log_key(org, young_log_upload, 2, 0), "log", young);
    store.open_upload_at(
        &recording_output_key(org, young_run_upload, 2),
        "run",
        young,
    );
    store.put_at(&log_key(org, undated_object, 2, 0), None);
    store.open_upload_at(&recording_output_key(org, undated_upload, 2), "run", None);
    // Its young object lies under another organization.
    store.put_at(&log_key(Uuid::now_v7(), young_elsewhere, 1, 0), young);

    let report = purge_second_net_once(&deps).await.unwrap();
    // The last recording counts under each of its two organizations.
    assert_eq!(
        (
            report.found,
            report.armed,
            report.held_back,
            report.failed_calls
        ),
        (8, 1, 7, 0)
    );
    assert!(purge_of(&db.pool, all_old).await.is_some());
    for rec in &recordings[1..] {
        assert_eq!(purge_of(&db.pool, *rec).await, None, "no row for {rec}");
    }

    // The limit is a setting: with a shorter one the young things are old, the undated never.
    let timings = PurgeTimings {
        unknown_min_age: 95 * HOUR,
        ..PurgeTimings::DEFAULT
    };
    let report = purge_second_net_once_with(&deps, timings).await.unwrap();
    assert_eq!((report.armed, report.held_back), (4, 2));
    for rec in [undated_object, undated_upload] {
        assert_eq!(purge_of(&db.pool, rec).await, None, "no row for {rec}");
    }

    db.finish().await;
}

#[tokio::test]
async fn a_failed_listing_holds_back_every_unknown_recording_of_the_run() {
    let db = TestDb::new().await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);
    let org = Uuid::now_v7();
    let [by_log, by_upload] = [(); 2].map(|()| Uuid::now_v7());
    store.put_at(&log_key(org, by_log, 1, 0), long_ago());
    store.open_upload_at(&recording_output_key(org, by_upload, 1), "run", long_ago());

    // The recordings that the listings which worked did find.
    for (kind, found) in [(CallKind::List, 1), (CallKind::ListUploads, 2)] {
        store.fail_next(kind, 1);
        let report = purge_second_net_once(&deps).await.unwrap();
        assert_eq!(
            (
                report.found,
                report.armed,
                report.held_back,
                report.failed_calls
            ),
            (found, 0, found, 1),
            "{kind:?}"
        );
        for rec in [by_log, by_upload] {
            assert_eq!(purge_of(&db.pool, rec).await, None, "{kind:?}");
        }
    }

    let report = purge_second_net_once(&deps).await.unwrap();
    assert_eq!((report.armed, report.held_back), (2, 0));

    db.finish().await;
}

#[tokio::test]
async fn the_age_of_the_objects_does_not_matter_for_a_recording_of_the_database() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    for modified_ms in [ago(Duration::ZERO), long_ago(), None] {
        let failed = ended_without_row(&db.pool, &fix).await;
        let (ready, _) = ready_recording(&db.pool, &fix, 1).await;
        forget_purge_row(&db.pool, ready).await;
        let misfiled = ended_without_row(&db.pool, &fix).await;
        let composing = composing_recording(&db.pool, &fix).await;
        for rec in [failed, ready, composing] {
            store.put_at(&log_key(fix.org_id, rec, 1, 0), modified_ms);
        }
        store.put_at(&log_key(Uuid::now_v7(), misfiled, 1, 0), modified_ms);

        let report = purge_second_net_once(&deps).await.unwrap();
        assert_eq!(
            (report.armed, report.held_back),
            (2, 0),
            "time {modified_ms:?}"
        );
        for rec in [failed, ready] {
            assert!(purge_of(&db.pool, rec).await.is_some(), "{modified_ms:?}");
        }
        for rec in [misfiled, composing] {
            assert_eq!(purge_of(&db.pool, rec).await, None, "{modified_ms:?}");
        }
    }

    db.finish().await;
}

#[tokio::test]
async fn the_log_line_of_a_run_says_how_many_recordings_it_held_back() {
    let db = TestDb::new().await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);
    let recordings = [(); 3].map(|()| Uuid::now_v7());
    for rec in recordings {
        store.put(&log_key(Uuid::now_v7(), rec, 1, 0));
    }

    let lines = LogLines::default();
    let guard = lines.keep();
    let message = "recording purge second net finished";
    let (_shutdown_tx, shutdown_rx) = watch::channel(false);
    let written = async {
        while lines.with(message).is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::select! {
        () = run_recording_purge_with_timings(deps, PurgeTimings::DEFAULT, shutdown_rx) => {
            panic!("the loop runs until shutdown")
        }
        written = tokio::time::timeout(Duration::from_secs(20), written) => {
            written.expect("the run writes its line");
        }
    }
    drop(guard);

    let line = lines.with(message).concat();
    for field in ["found=3 ", "armed=0 ", "held_back=3 "] {
        assert!(line.contains(field), "{field} in {line}");
    }
    assert!(!line.contains("recording-logs/"), "{line}");
    for rec in recordings {
        assert!(!line.contains(&rec.to_string()), "{line}");
    }

    db.finish().await;
}

/// Puts old logs of 20 unknown recordings into the store, which fill ten pages. Their
/// organizations come last in every listing.
fn seed_unknown_at_the_end(store: &FakePurgeStore) -> Vec<Uuid> {
    let recordings: Vec<Uuid> = (0..20).map(|_| Uuid::now_v7()).collect();
    for (n, rec) in (0_u128..).zip(&recordings) {
        store.put_at(
            &log_key(Uuid::from_u128(u128::MAX - n), *rec, 1, 0),
            long_ago(),
        );
    }
    recordings
}

#[tokio::test]
async fn a_run_over_its_time_limit_stops_listing_and_arms_only_what_the_database_knows() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    // Both are on the first page of the logs.
    let unknown = Uuid::now_v7();
    store.put_at(&log_key(Uuid::from_u128(1), unknown, 1, 0), long_ago());
    let ended = ended_without_row(&db.pool, &fix).await;
    store.put(&log_key(fix.org_id, ended, 1, 0));
    seed_unknown_at_the_end(&store);

    // Eleven pages of logs take at least 1.6 seconds.
    store.delay_lists(Duration::from_millis(150));
    let timings = PurgeTimings {
        second_net_limit: Duration::from_millis(400),
        ..PurgeTimings::DEFAULT
    };
    let report = purge_second_net_once_with(&deps, timings).await.unwrap();

    assert!(report.out_of_time);
    assert_eq!((report.armed, report.failed_calls), (1, 0));
    assert!(report.held_back >= 1);
    assert_eq!(report.held_back, report.found - 1);
    assert!(purge_of(&db.pool, ended).await.is_some());
    assert_eq!(purge_of(&db.pool, unknown).await, None);
    // The listing ended before its last page, and no other one began.
    let calls = store.calls();
    assert!(calls.len() < 11, "{calls:?}");
    assert!(
        calls
            .iter()
            .all(|call| matches!(call, StoreCall::List { .. })),
        "{calls:?}"
    );

    // The lock is free, and the pass works on the new row.
    store.delay_lists(Duration::ZERO);
    let report = pass(&deps).await;
    assert_eq!((report.rows, report.deleted), (1, 1));

    // A run with enough time arms the others.
    let report = purge_second_net_once(&deps).await.unwrap();
    assert_eq!(
        (report.out_of_time, report.armed, report.held_back),
        (false, 21, 0)
    );

    db.finish().await;
}

#[tokio::test]
async fn a_time_limit_that_passes_during_a_transaction_counts_from_the_next_recording_on() {
    let db = TestDb::new().await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);
    let org = Uuid::now_v7();
    let [first, second] = [1, 2].map(Uuid::from_u128);
    for rec in [first, second] {
        store.put_at(&log_key(org, rec, 1, 0), long_ago());
    }

    // The transaction of the first recording waits for this lock until the limit has passed.
    let mut blocker = db.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE meeting_recording_purges IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let limit = Duration::from_secs(2);
    let timings = PurgeTimings {
        second_net_limit: limit,
        ..PurgeTimings::DEFAULT
    };
    let running =
        tokio::spawn(async move { purge_second_net_once_with(&deps, timings).await.unwrap() });
    tokio::time::sleep(limit + Duration::from_millis(500)).await;
    blocker.commit().await.unwrap();
    let report = running.await.unwrap();

    assert_eq!(
        (
            report.found,
            report.armed,
            report.held_back,
            report.out_of_time
        ),
        (2, 1, 1, true)
    );
    assert!(purge_of(&db.pool, first).await.is_some());
    assert_eq!(purge_of(&db.pool, second).await, None);

    db.finish().await;
}

#[tokio::test]
async fn writing_the_rows_has_a_time_limit_of_its_own_and_the_next_run_does_the_rest() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);
    for _ in 0..3 {
        let ended = ended_without_row(&db.pool, &fix).await;
        store.put(&log_key(fix.org_id, ended, 1, 0));
    }

    // The transaction of the first recording waits for this lock until the limit has passed.
    let mut blocker = db.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE meeting_recording_purges IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let limit = Duration::from_secs(2);
    let timings = PurgeTimings {
        second_net_limit: limit,
        ..PurgeTimings::DEFAULT
    };
    let cut_deps = deps.clone();
    let running = tokio::spawn(async move {
        purge_second_net_once_with(&cut_deps, timings)
            .await
            .unwrap()
    });
    tokio::time::sleep(limit + Duration::from_millis(500)).await;
    // The run is over the limit of its listing and still has the lock: nothing runs beside it.
    assert!(purge_second_net_once(&deps).await.unwrap().skipped_locked);
    assert!(purge_once(&deps).await.unwrap().skipped_locked);
    blocker.commit().await.unwrap();

    let counts = |report: SecondNetReport| {
        (
            report.found,
            report.armed,
            report.held_back,
            report.out_of_time,
        )
    };
    assert_eq!(counts(running.await.unwrap()), (3, 1, 2, true));
    let report = purge_second_net_once(&deps).await.unwrap();
    assert_eq!(counts(report), (3, 2, 0, false));

    db.finish().await;
}

#[tokio::test]
async fn a_listing_that_ended_in_time_stays_complete_while_the_rows_are_written() {
    let db = TestDb::new().await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);
    // Two recordings the database does not know, old by the store's times.
    let org_id = Uuid::now_v7();
    for _ in 0..2 {
        store.put_at(&log_key(org_id, Uuid::now_v7(), 1, 0), long_ago());
    }

    // The three listings take half of the limit. The first row then waits for this lock until
    // the run as a whole is over the limit, with most of its own time for the rows left.
    store.delay_lists(Duration::from_millis(500));
    let mut blocker = db.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE meeting_recording_purges IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let limit = Duration::from_secs(3);
    let timings = PurgeTimings {
        second_net_limit: limit,
        ..PurgeTimings::DEFAULT
    };
    let running =
        tokio::spawn(async move { purge_second_net_once_with(&deps, timings).await.unwrap() });
    tokio::time::sleep(limit + Duration::from_millis(500)).await;
    blocker.commit().await.unwrap();

    let all_armed = SecondNetReport {
        found: 2,
        armed: 2,
        ..SecondNetReport::default()
    };
    assert_eq!(running.await.unwrap(), all_armed);

    db.finish().await;
}

#[tokio::test]
async fn after_a_run_over_its_time_limit_the_passes_go_on_and_the_next_run_comes_after_the_retry() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    // A deleted recording with a row, which only the passes work on.
    let rec = composing_recording(&db.pool, &fix).await;
    seed_leftovers(&store, fix.org_id, rec);
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec)
        .execute(&db.pool)
        .await
        .unwrap();
    let unknown = seed_unknown_at_the_end(&store);

    store.delay_lists(Duration::from_millis(60));
    let timings = PurgeTimings {
        poll_interval: Duration::from_millis(20),
        second_net_retry: Duration::from_millis(50),
        second_net_limit: Duration::from_millis(200),
        ..PurgeTimings::DEFAULT
    };
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let running = tokio::spawn(run_recording_purge_with_timings(deps, timings, shutdown_rx));

    tokio::time::timeout(Duration::from_secs(20), async {
        while !left_of(&store, fix.org_id, rec).is_empty() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the passes remove the leftovers");
    for rec in &unknown {
        assert_eq!(purge_of(&db.pool, *rec).await, None, "no row for {rec}");
    }

    // A later run gets through all listings, long before the daily interval is over.
    store.delay_lists(Duration::ZERO);
    tokio::time::timeout(Duration::from_secs(20), async {
        while !store.left_under("").is_empty() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("a later run arms the unknown recordings");

    shutdown_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .expect("the loop stops on shutdown")
        .unwrap();

    db.finish().await;
}

#[tokio::test]
async fn a_run_over_its_time_limit_logs_one_warning_with_the_limit_and_its_counts() {
    let db = TestDb::new().await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);
    let unknown = seed_unknown_at_the_end(&store);

    // Ten pages take at least 3 seconds. The next run would come after the retry of ten minutes.
    store.delay_lists(Duration::from_millis(300));
    let timings = PurgeTimings {
        poll_interval: Duration::from_millis(10),
        second_net_limit: Duration::from_secs(1),
        ..PurgeTimings::DEFAULT
    };
    let lines = LogLines::default();
    let guard = lines.keep();
    let message = "recording purge second net";
    let (_shutdown_tx, shutdown_rx) = watch::channel(false);
    let written = async {
        while lines.with(message).is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Some more turns, which do not run the second net again.
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    tokio::select! {
        () = run_recording_purge_with_timings(deps, timings, shutdown_rx) => {
            panic!("the loop runs until shutdown")
        }
        written = tokio::time::timeout(Duration::from_secs(20), written) => {
            written.expect("the run writes its line");
        }
    }
    drop(guard);

    let lines = lines.with(message);
    assert_eq!(lines.len(), 1, "{lines:?}");
    let line = lines.concat();
    assert!(line.starts_with("WARN "), "{line}");
    for part in [
        "recording purge second net was cut by its time limit",
        "limit_secs=1 ",
        "found=",
        "armed=0 ",
        "held_back=",
        "failed_calls=0 ",
    ] {
        assert!(line.contains(part), "{part} in {line}");
    }
    assert!(!line.contains("recording-logs/"), "{line}");
    for rec in unknown {
        assert!(!line.contains(&rec.to_string()), "{line}");
    }

    db.finish().await;
}
