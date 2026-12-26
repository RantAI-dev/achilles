//! PostgreSQL tests for the purge of what a `rust` recording leaves in object storage: its raw
//! log, the files of compose runs nobody owns and open uploads, for a recording that ended or was
//! deleted alone, with its meeting or with its organization. The store is an in-memory fake.

use std::time::Duration;

use achilles_meetings::recordings_for_test::{
    composing_to_failed, lock_recording, recording_output_key,
};
use achilles_meetings::{HashOutcome, PurgeReport, RecordingStatus, hash_once, purge_once};
use sqlx::PgPool;
use uuid::Uuid;

use crate::calendar_notice_support::wait_for_blocked;
use crate::pg::TestDb;
use crate::recordings_composing_support::{
    add_log_object, assert_purge_written_again, claim_hash_attempt, composed_recording,
    composing_recording, purge_of, run_composing_to_failed, run_processing_to_composing,
    rust_recording_in,
};
use crate::recordings_hash_support::{FakeRecordingBlobStore, make_deps};
use crate::recordings_purge_support::{
    CallKind, FakePurgeStore, StoreCall, left_of, log_key, log_prefix, make_due, next_turn_in_secs,
    output_prefix, pass, plain_key, purge_deps, ready_recording, reclaim_jobs_of, seed_leftovers,
    written_hours_ago,
};
use crate::recordings_support::{insert_ready_blob, setup_live_meeting};

const NOTHING: Vec<String> = Vec::new();

async fn delete_recording(pool: &PgPool, recording_id: Uuid) {
    let deleted = sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(recording_id)
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(deleted.rows_affected(), 1);
}

/// A purge row for a recording that has not ended. Nothing in the product writes one.
async fn insert_purge_row(pool: &PgPool, org_id: Uuid, recording_id: Uuid) {
    sqlx::query("INSERT INTO meeting_recording_purges (recording_id, org_id) VALUES ($1, $2)")
        .bind(recording_id)
        .bind(org_id)
        .execute(pool)
        .await
        .unwrap();
}

/// Pass count and empty count of a purge row that is still there.
async fn counts(pool: &PgPool, recording_id: Uuid) -> (i32, i32) {
    let purge = purge_of(pool, recording_id)
        .await
        .expect("the purge row is still there");
    (purge.passes, purge.empty_passes)
}

#[tokio::test]
async fn a_deleted_composing_recording_leaves_nothing_and_its_row_follows_the_schedule() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    let rec = composing_recording(&db.pool, &fix).await;
    seed_leftovers(&store, fix.org_id, rec);

    // A recording that is still being put together has no purge row, so nothing is listed.
    assert_eq!(pass(&deps).await, PurgeReport::default());
    assert!(store.calls().is_empty());

    delete_recording(&db.pool, rec).await;

    let report = pass(&deps).await;
    assert_eq!(
        (
            report.rows,
            report.deleted,
            report.aborted,
            report.failed_calls
        ),
        (1, 5, 2, 0)
    );
    assert_eq!(left_of(&store, fix.org_id, rec), NOTHING);
    assert_eq!(counts(&db.pool, rec).await, (1, 0));
    let wait = next_turn_in_secs(&db.pool, rec).await;
    assert!((50.0..=60.0).contains(&wait), "first wait: {wait}");

    // Until its turn the row is left alone.
    assert_eq!(pass(&deps).await.rows, 0);
    assert_eq!(counts(&db.pool, rec).await, (1, 0));

    // The later passes find nothing. They wait 5 and 30 minutes, 2, 8 and 24 hours, then a day.
    for (passes, wait_secs) in [
        (2, 300.0),
        (3, 1_800.0),
        (4, 7_200.0),
        (5, 28_800.0),
        (6, 86_400.0),
        (7, 86_400.0),
        (8, 86_400.0),
    ] {
        make_due(&db.pool, rec).await;
        let report = pass(&deps).await;
        assert_eq!((report.rows, report.removed_rows), (1, 0), "pass {passes}");
        assert_eq!(counts(&db.pool, rec).await, (passes, passes - 1));
        let wait = next_turn_in_secs(&db.pool, rec).await;
        assert!(
            (wait_secs - 10.0..=wait_secs).contains(&wait),
            "wait after pass {passes}: {wait}"
        );
    }

    // Seven empty passes in a row, but the row was written less than 24 hours ago.
    written_hours_ago(&db.pool, rec, 23).await;
    make_due(&db.pool, rec).await;
    assert_eq!(pass(&deps).await.removed_rows, 0);
    assert_eq!(counts(&db.pool, rec).await, (9, 8));

    written_hours_ago(&db.pool, rec, 1).await;
    make_due(&db.pool, rec).await;
    let report = pass(&deps).await;
    assert_eq!((report.rows, report.removed_rows), (1, 1));
    assert_eq!(purge_of(&db.pool, rec).await, None);

    db.finish().await;
}

#[tokio::test]
async fn a_ready_recording_keeps_its_file_and_loses_its_log_and_its_earlier_runs() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    let (rec, blob_id) = ready_recording(&db.pool, &fix, 2).await;
    let (earlier, owned) = seed_leftovers(&store, fix.org_id, rec);
    store.open_upload(&earlier, "earlier-run");
    store.open_upload(&owned, "same-run");

    let report = pass(&deps).await;
    assert_eq!(
        (
            report.rows,
            report.deleted,
            report.aborted,
            report.failed_calls
        ),
        (1, 4, 3, 0)
    );
    // The file that the row and the blob own stays, and so does an upload under its name.
    assert_eq!(
        left_of(&store, fix.org_id, rec),
        [owned.clone(), format!("upload of {owned}")]
    );
    assert!(!store.was_removed(&owned));
    // The recording is still there, so its blob is in use.
    assert_eq!(report.reclaims, 0);
    assert_eq!(reclaim_jobs_of(&db.pool, blob_id).await, 0);

    // What stays does not count as work: the next pass is an empty one.
    make_due(&db.pool, rec).await;
    pass(&deps).await;
    assert_eq!(counts(&db.pool, rec).await, (2, 1));
    assert!(store.has_object(&owned));

    db.finish().await;
}

#[tokio::test]
async fn names_of_the_other_recorder_are_never_touched() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    let failed = composing_recording(&db.pool, &fix).await;
    assert!(run_composing_to_failed(&db.pool, failed, "deadline_passed").await);
    let gone = composing_recording(&db.pool, &fix).await;
    delete_recording(&db.pool, gone).await;

    let mut kept = Vec::new();
    for rec in [failed, gone] {
        let plain = plain_key(fix.org_id, rec);
        store.put(&plain);
        store.open_upload(&plain, "other-recorder");
        kept.push(plain.clone());
        kept.push(format!("upload of {plain}"));
        // Names that only look like the file of a compose run.
        for ending in ["f000000001.mp4", "f0000000001.mp4.part", "f0000000001.json"] {
            let key = format!("{}{ending}", output_prefix(fix.org_id, rec));
            store.put(&key);
            store.open_upload(&key, "odd");
            kept.push(key.clone());
            kept.push(format!("upload of {key}"));
        }
    }
    kept.sort();

    // Through every pass of both rows, until the rows are gone.
    for _ in 0..2 {
        let report = pass(&deps).await;
        assert_eq!(
            (
                report.rows,
                report.deleted,
                report.aborted,
                report.failed_calls
            ),
            (2, 0, 0, 0)
        );
        for rec in [failed, gone] {
            written_hours_ago(&db.pool, rec, 24).await;
            make_due(&db.pool, rec).await;
        }
    }
    assert_eq!(purge_of(&db.pool, failed).await, None);
    assert_eq!(purge_of(&db.pool, gone).await, None);

    let mut left = left_of(&store, fix.org_id, failed);
    left.extend(left_of(&store, fix.org_id, gone));
    left.sort();
    assert_eq!(left, kept);
    assert!(
        store
            .calls()
            .iter()
            .all(|call| matches!(call, StoreCall::List { .. } | StoreCall::ListUploads { .. })),
        "nothing was deleted or aborted: {:?}",
        store.calls()
    );

    db.finish().await;
}

#[tokio::test]
async fn a_failed_recording_keeps_the_file_it_owns_for_a_day() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    // The file of run 1 was rejected, and the recording failed while it waited for run 2.
    let rec = composed_recording(&db.pool, &fix, 1).await;
    let claim = claim_hash_attempt(&db.pool, rec).await;
    assert!(run_processing_to_composing(&db.pool, rec, claim, Duration::from_secs(60)).await);
    assert!(run_composing_to_failed(&db.pool, rec, "deadline_passed").await);
    let owned = recording_output_key(fix.org_id, rec, 1);
    store.put(&owned);
    store.open_upload(&owned, "same-run");
    store.put(&log_key(fix.org_id, rec, 1, 0));

    let report = pass(&deps).await;
    assert_eq!((report.deleted, report.aborted), (1, 0));
    assert!(store.has_object(&owned) && store.has_upload(&owned));

    // A file that is still to go keeps the pass from counting as empty, also with an old row.
    written_hours_ago(&db.pool, rec, 48).await;
    for passes in [2, 3] {
        make_due(&db.pool, rec).await;
        let report = pass(&deps).await;
        assert_eq!(
            (report.deleted, report.aborted, report.removed_rows),
            (0, 0, 0)
        );
        assert_eq!(counts(&db.pool, rec).await, (passes, 0));
    }
    assert!(store.has_object(&owned) && store.has_upload(&owned));

    // A day after it ended, the failed recording no longer owns its file.
    sqlx::query(
        "UPDATE meeting_recordings \
         SET started_at = started_at - interval '25 hours', \
             ended_at = ended_at - interval '25 hours' \
         WHERE id = $1",
    )
    .bind(rec)
    .execute(&db.pool)
    .await
    .unwrap();
    make_due(&db.pool, rec).await;
    let report = pass(&deps).await;
    assert_eq!((report.deleted, report.aborted), (1, 1));
    assert_eq!(left_of(&store, fix.org_id, rec), NOTHING);
    assert_eq!(counts(&db.pool, rec).await, (4, 0));

    db.finish().await;
}

#[tokio::test]
async fn a_recording_that_is_not_over_keeps_everything_even_with_a_purge_row() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    for status in [
        RecordingStatus::Starting,
        RecordingStatus::Recording,
        RecordingStatus::Stopping,
        RecordingStatus::Composing,
        RecordingStatus::Processing,
    ] {
        let rec = match status {
            RecordingStatus::Composing => composing_recording(&db.pool, &fix).await,
            RecordingStatus::Processing => composed_recording(&db.pool, &fix, 3).await,
            active => rust_recording_in(&db.pool, &fix, active).await,
        };
        seed_leftovers(&store, fix.org_id, rec);
        let stored = left_of(&store, fix.org_id, rec);
        insert_purge_row(&db.pool, fix.org_id, rec).await;

        // Also with a row that is old enough to go, and through more than one pass.
        written_hours_ago(&db.pool, rec, 48).await;
        for passes in [1, 2, 3] {
            make_due(&db.pool, rec).await;
            let report = pass(&deps).await;
            assert_eq!(
                (
                    report.rows,
                    report.deleted,
                    report.aborted,
                    report.failed_calls,
                    report.removed_rows
                ),
                (1, 0, 0, 0, 0),
                "{status:?}"
            );
            assert_eq!(left_of(&store, fix.org_id, rec), stored, "{status:?}");
            assert_eq!(counts(&db.pool, rec).await, (passes, 0), "{status:?}");
        }

        // Its end writes the row again, so the next pass works without a wait.
        let (removed, left) = match status {
            RecordingStatus::Composing => {
                assert!(run_composing_to_failed(&db.pool, rec, "deadline_passed").await);
                ((5, 2), NOTHING)
            }
            RecordingStatus::Processing => {
                // Its file and an open upload under the name of the file stay.
                let owned = recording_output_key(fix.org_id, rec, 3);
                store.put(&owned);
                let hash_deps = make_deps(db.pool.clone(), FakeRecordingBlobStore::new());
                assert_eq!(hash_once(&hash_deps).await.unwrap(), HashOutcome::Ready);
                ((5, 1), vec![owned.clone(), format!("upload of {owned}")])
            }
            _active => {
                delete_recording(&db.pool, rec).await;
                ((5, 2), NOTHING)
            }
        };
        let report = pass(&deps).await;
        assert_eq!((report.deleted, report.aborted), removed, "{status:?}");
        assert_eq!(left_of(&store, fix.org_id, rec), left, "{status:?}");
    }

    db.finish().await;
}

#[tokio::test]
async fn a_recording_that_ends_while_its_row_is_counted_is_due_again_at_once() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    let rec = composing_recording(&db.pool, &fix).await;
    seed_leftovers(&store, fix.org_id, rec);
    insert_purge_row(&db.pool, fix.org_id, rec).await;
    let before = purge_of(&db.pool, rec).await.unwrap();

    // The recording has failed in a transaction that is not committed. The pass still sees it
    // composing, and then waits for the purge row, which that transaction has written.
    let mut end = db.pool.begin().await.unwrap();
    let end_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *end)
        .await
        .unwrap();
    lock_recording(&mut end, rec).await.unwrap();
    assert!(
        composing_to_failed(&mut end, rec, "deadline_passed")
            .await
            .unwrap()
    );
    let running = {
        let deps = deps.clone();
        tokio::spawn(async move { pass(&deps).await })
    };
    let mut observer = db.pool.acquire().await.unwrap();
    wait_for_blocked(&mut observer, end_pid, &[], "the pass to count its row").await;
    drop(observer);
    end.commit().await.unwrap();

    let report = running.await.unwrap();
    assert_eq!(
        (report.rows, report.settled_rows, report.rearmed_rows),
        (1, 0, 1)
    );
    assert!(store.calls().is_empty(), "{:?}", store.calls());
    assert_purge_written_again(&db.pool, rec, &before, "ended during the pass").await;

    let report = pass(&deps).await;
    assert_eq!((report.deleted, report.aborted), (5, 2));
    assert_eq!(left_of(&store, fix.org_id, rec), NOTHING);

    db.finish().await;
}

#[tokio::test]
async fn an_object_that_arrives_after_the_delete_goes_in_a_later_pass() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    add_log_object(&db.pool, rec, 1, 0).await;
    store.put(&log_key(fix.org_id, rec, 1, 0));
    delete_recording(&db.pool, rec).await;

    assert_eq!(pass(&deps).await.deleted, 1);
    make_due(&db.pool, rec).await;
    pass(&deps).await;
    assert_eq!(counts(&db.pool, rec).await, (2, 1));

    // A worker that did not hear of the delete in time finishes two uploads and opens a third.
    let late_log = log_key(fix.org_id, rec, 1, 1);
    let late_file = recording_output_key(fix.org_id, rec, 1);
    store.put(&late_log);
    store.put(&late_file);
    store.open_upload(&log_key(fix.org_id, rec, 1, 2), "late");

    // The row is old enough to go, and one more empty pass would have removed it.
    written_hours_ago(&db.pool, rec, 48).await;
    make_due(&db.pool, rec).await;
    let report = pass(&deps).await;
    assert_eq!(
        (report.deleted, report.aborted, report.removed_rows),
        (2, 1, 0)
    );
    assert_eq!(left_of(&store, fix.org_id, rec), NOTHING);
    assert_eq!(counts(&db.pool, rec).await, (3, 0));

    // It takes two empty passes in a row again.
    make_due(&db.pool, rec).await;
    assert_eq!(pass(&deps).await.removed_rows, 0);
    assert_eq!(counts(&db.pool, rec).await, (4, 1));
    make_due(&db.pool, rec).await;
    assert_eq!(pass(&deps).await.removed_rows, 1);
    assert_eq!(purge_of(&db.pool, rec).await, None);

    db.finish().await;
}

#[tokio::test]
async fn a_failed_store_call_makes_the_pass_count_as_not_empty_and_the_next_one_finishes() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    let rec = composing_recording(&db.pool, &fix).await;
    seed_leftovers(&store, fix.org_id, rec);
    delete_recording(&db.pool, rec).await;

    // One delete and one abort fail. Everything else of the pass is still done.
    store.fail_next(CallKind::Delete, 1);
    store.fail_next(CallKind::Abort, 1);
    let report = pass(&deps).await;
    assert_eq!(
        (report.deleted, report.aborted, report.failed_calls),
        (4, 1, 2)
    );
    assert_eq!(left_of(&store, fix.org_id, rec).len(), 2);
    assert_eq!(counts(&db.pool, rec).await, (1, 0));

    make_due(&db.pool, rec).await;
    let report = pass(&deps).await;
    assert_eq!(
        (report.deleted, report.aborted, report.failed_calls),
        (1, 1, 0)
    );
    assert_eq!(left_of(&store, fix.org_id, rec), NOTHING);

    make_due(&db.pool, rec).await;
    pass(&deps).await;
    assert_eq!(counts(&db.pool, rec).await, (3, 1));

    // A listing that fails finds nothing to delete. The pass still does not count as empty, so
    // the row stays although it is old enough and had an empty pass before.
    written_hours_ago(&db.pool, rec, 48).await;
    for (kind, passes) in [(CallKind::List, 4), (CallKind::ListUploads, 6)] {
        assert_eq!(counts(&db.pool, rec).await, (passes - 1, 1), "{kind:?}");
        make_due(&db.pool, rec).await;
        store.fail_next(kind, 1);
        let report = pass(&deps).await;
        assert_eq!(
            (
                report.deleted,
                report.aborted,
                report.failed_calls,
                report.removed_rows
            ),
            (0, 0, 1, 0),
            "{kind:?}"
        );
        assert_eq!(counts(&db.pool, rec).await, (passes, 0), "{kind:?}");
        // The next pass is an empty one again, the first in a row.
        make_due(&db.pool, rec).await;
        assert_eq!(pass(&deps).await.removed_rows, 0);
    }

    db.finish().await;
}

#[tokio::test]
async fn a_row_written_again_during_a_pass_keeps_what_that_write_gave_it() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    // The pass would count itself on the first row and remove the second: that one is old
    // enough, had an empty pass and has nothing in the store.
    let (counted, _) = ready_recording(&db.pool, &fix, 1).await;
    store.put(&log_key(fix.org_id, counted, 1, 0));
    let (removable, _) = ready_recording(&db.pool, &fix, 1).await;
    sqlx::query(
        "UPDATE meeting_recording_purges \
         SET passes = 5, empty_passes = 1, armed_at = armed_at - interval '48 hours' \
         WHERE recording_id = $1",
    )
    .bind(removable)
    .execute(&db.pool)
    .await
    .unwrap();

    for rec in [counted, removable] {
        make_due(&db.pool, rec).await;
        sqlx::query(
            "UPDATE meeting_recording_purges SET next_at = now() + interval '1 hour' \
             WHERE recording_id <> $1",
        )
        .bind(rec)
        .execute(&db.pool)
        .await
        .unwrap();
        let before = purge_of(&db.pool, rec).await.unwrap();

        // The pass has read the row and waits in its first listing.
        let gate = store.gate_next(CallKind::List);
        let running = {
            let deps = deps.clone();
            tokio::spawn(async move { purge_once(&deps).await.unwrap() })
        };
        gate.wait_entered().await;
        // The recording is deleted meanwhile, which writes the row again.
        delete_recording(&db.pool, rec).await;
        gate.release();
        let report = running.await.unwrap();

        assert_eq!(
            (
                report.rows,
                report.settled_rows,
                report.rearmed_rows,
                report.removed_rows
            ),
            (1, 0, 1, 0)
        );
        assert_purge_written_again(&db.pool, rec, &before, "written again").await;
    }

    // The next pass works on both rows as the delete left them.
    make_due(&db.pool, counted).await;
    let report = pass(&deps).await;
    assert_eq!(
        (report.rows, report.settled_rows, report.rearmed_rows),
        (2, 2, 0)
    );
    assert_eq!(counts(&db.pool, counted).await, (1, 1));
    assert_eq!(counts(&db.pool, removable).await, (1, 1));

    db.finish().await;
}

#[tokio::test]
async fn a_meeting_and_an_organization_deleted_by_sql_leave_nothing_in_the_store() {
    let db = TestDb::new().await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    let mut doomed = Vec::new();
    for whole_organization in [false, true] {
        let fix = setup_live_meeting(&db.pool, false).await;
        // One recording in each state that holds a log or a file, and one that only failed.
        let composing = composing_recording(&db.pool, &fix).await;
        let processing = composed_recording(&db.pool, &fix, 1).await;
        let failed = composing_recording(&db.pool, &fix).await;
        assert!(run_composing_to_failed(&db.pool, failed, "deadline_passed").await);
        let recording = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
        add_log_object(&db.pool, recording, 1, 0).await;
        for rec in [composing, processing, failed, recording] {
            seed_leftovers(&store, fix.org_id, rec);
            doomed.push((fix.org_id, rec));
        }
        // Only one recording captures at a time, so the first meeting goes before the second
        // one starts its own.
        let (delete, id) = if whole_organization {
            ("DELETE FROM organizations WHERE id = $1", fix.org_id)
        } else {
            ("DELETE FROM meetings WHERE id = $1", fix.meeting_id)
        };
        sqlx::query(delete)
            .bind(id)
            .execute(&db.pool)
            .await
            .unwrap();
    }
    for (_, rec) in &doomed {
        assert!(
            purge_of(&db.pool, *rec).await.is_some(),
            "purge row of {rec}"
        );
    }

    let report = pass(&deps).await;
    assert_eq!((report.rows, report.failed_calls), (8, 0));
    for (org_id, rec) in &doomed {
        assert_eq!(left_of(&store, *org_id, *rec), NOTHING);
    }

    // And the rows go once they are a day old and two passes found nothing.
    for _ in 0..2 {
        for (_, rec) in &doomed {
            written_hours_ago(&db.pool, *rec, 24).await;
            make_due(&db.pool, *rec).await;
        }
        pass(&deps).await;
    }
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_purges")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);

    db.finish().await;
}

#[tokio::test]
async fn the_blob_of_a_ready_recording_that_is_gone_is_handed_to_the_reclaim_once() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    let (rec, blob_id) = ready_recording(&db.pool, &fix, 1).await;
    let owned = recording_output_key(fix.org_id, rec, 1);
    store.put(&owned);
    // A blob of the same organization that is no recording's file.
    let other_blob = insert_ready_blob(&db.pool, fix.org_id).await;

    // While the recording is there, its blob is in use.
    assert_eq!(pass(&deps).await.reclaims, 0);

    // The meeting goes by SQL, and the recording with it. The blob stays behind.
    sqlx::query("DELETE FROM meetings WHERE id = $1")
        .bind(fix.meeting_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let report = pass(&deps).await;
    assert_eq!((report.rows, report.reclaims, report.deleted), (1, 1, 0));
    assert_eq!(reclaim_jobs_of(&db.pool, blob_id).await, 1);

    // Later passes do not hand it over again, and the purge never deletes the file itself.
    for _ in 0..3 {
        make_due(&db.pool, rec).await;
        let report = pass(&deps).await;
        assert_eq!((report.reclaims, report.deleted), (0, 0));
    }
    assert_eq!(reclaim_jobs_of(&db.pool, blob_id).await, 1);
    assert_eq!(reclaim_jobs_of(&db.pool, other_blob).await, 0);
    assert!(store.has_object(&owned));
    assert!(!store.was_removed(&owned));

    db.finish().await;
}

#[tokio::test]
async fn a_key_from_outside_the_listed_prefix_is_never_deleted_or_aborted() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    let rec = composing_recording(&db.pool, &fix).await;
    let other = composing_recording(&db.pool, &fix).await;
    store.put(&log_key(fix.org_id, rec, 1, 0));
    delete_recording(&db.pool, rec).await;

    // The store answers the listings of one recording with keys of another one, and with a
    // key of some other part of the bucket.
    let others_log = log_key(fix.org_id, other, 1, 0);
    let others_file = recording_output_key(fix.org_id, other, 1);
    let elsewhere = format!("blobs/{}/{}/1", fix.org_id.hyphenated(), Uuid::now_v7());
    store.list_stray_object(&log_prefix(fix.org_id, rec), &others_log);
    store.list_stray_object(&log_prefix(fix.org_id, rec), &elsewhere);
    store.list_stray_object(&output_prefix(fix.org_id, rec), &others_file);
    store.list_stray_upload(&log_prefix(fix.org_id, rec), &others_log, "others-log");
    store.list_stray_upload(&output_prefix(fix.org_id, rec), &others_file, "others-run");

    for (passes, deleted) in [(1, 1), (2, 0)] {
        let report = pass(&deps).await;
        assert_eq!(
            (report.deleted, report.aborted, report.failed_calls),
            (deleted, 0, 5),
            "pass {passes}"
        );
        // A listing that cannot be trusted never counts as an empty pass.
        assert_eq!(counts(&db.pool, rec).await, (passes, 0));
        make_due(&db.pool, rec).await;
    }

    for key in [&others_log, &others_file, &elsewhere] {
        assert!(store.has_object(key), "{key}");
        assert!(!store.was_removed(key), "{key}");
    }
    assert!(store.has_upload(&others_log) && store.has_upload(&others_file));
    assert_eq!(store.left_under(&log_prefix(fix.org_id, rec)), NOTHING);

    db.finish().await;
}

#[tokio::test]
async fn two_passes_at_once_and_only_the_one_with_the_lock_works() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let store = FakePurgeStore::new();
    let deps = purge_deps(&db.pool, &store);

    let rec = composing_recording(&db.pool, &fix).await;
    seed_leftovers(&store, fix.org_id, rec);
    delete_recording(&db.pool, rec).await;

    // The first pass holds the lock and waits in its first listing.
    let gate = store.gate_next(CallKind::List);
    let first = {
        let deps = deps.clone();
        tokio::spawn(async move { purge_once(&deps).await.unwrap() })
    };
    gate.wait_entered().await;
    let calls_so_far = store.calls().len();

    // A second pass, on a connection of its own, finds the lock taken and does nothing.
    let second = purge_once(&deps).await.unwrap();
    assert_eq!(
        second,
        PurgeReport {
            skipped_locked: true,
            ..PurgeReport::default()
        }
    );
    assert_eq!(store.calls().len(), calls_so_far);
    assert_eq!(counts(&db.pool, rec).await, (0, 0));

    gate.release();
    let report = first.await.unwrap();
    assert!(!report.skipped_locked);
    assert_eq!((report.rows, report.deleted, report.aborted), (1, 5, 2));
    assert_eq!(counts(&db.pool, rec).await, (1, 0));

    // The lock is free again for the next pass.
    make_due(&db.pool, rec).await;
    assert_eq!(pass(&deps).await.rows, 1);

    db.finish().await;
}
