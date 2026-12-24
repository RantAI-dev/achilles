//! PostgreSQL tests of what the hash worker does with the file of a `rust` recording: a file it
//! gives up on is composed again until the compose deadline and fails from then on, and a good
//! one is ready. An `egress` recording fails as it always did.

use std::sync::Arc;

use achilles_meetings::recordings_for_test::recording_output_key;
use achilles_meetings::{
    HashOutcome, RecordingEndReason, RecordingStatus, RecordingStoreError, VerifiedRecording,
    hash_once,
};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{
    JobState, WORK_TABLES, add_log_object, assert_log_settled, composed_recording, job_of,
    purge_of, rows_in, rows_of, run_composing_to_processing,
};
use crate::recordings_hash_support::{
    FakeRecordingBlobStore, VerifyBehavior, assert_wake_received, make_deps, storage_key_of,
};
use crate::recordings_support::{
    RecordingFixture, create_recording_in_status, recording_status_and_reason, setup_live_meeting,
};

/// Every way in which the hash worker gives up on a file.
#[derive(Clone, Copy, Debug)]
enum GiveUp {
    Missing,
    Invalid,
    EmptyFile,
    RefusedByInsert,
    /// The store did not answer, for the fifth time.
    LastAttempt,
    /// The fifth attempt never came back.
    LostLastAttempt,
}

const ALL: [GiveUp; 6] = [
    GiveUp::Missing,
    GiveUp::Invalid,
    GiveUp::EmptyFile,
    GiveUp::RefusedByInsert,
    GiveUp::LastAttempt,
    GiveUp::LostLastAttempt,
];

impl GiveUp {
    async fn arrange(self, pool: &PgPool, store: &FakeRecordingBlobStore, recording_id: Uuid) {
        let key = storage_key_of(pool, recording_id).await;
        let answer = match self {
            Self::Missing => Err(RecordingStoreError::Missing),
            Self::Invalid => Err(RecordingStoreError::Invalid("not an mp4".to_owned())),
            Self::EmptyFile => Ok(VerifiedRecording {
                size_bytes: 0,
                sha256: [1; 32],
                file_type: achilles_meetings::RecordingFileType::Mp4,
            }),
            Self::RefusedByInsert => {
                store.push_insert_result(
                    &key,
                    Err(RecordingStoreError::Invalid("size changed".to_owned())),
                );
                Ok(FakeRecordingBlobStore::default_verified())
            }
            Self::LastAttempt => {
                sqlx::query("UPDATE meeting_recordings SET processing_attempts = 4 WHERE id = $1")
                    .bind(recording_id)
                    .execute(pool)
                    .await
                    .unwrap();
                Err(RecordingStoreError::Unavailable("s3 503".to_owned()))
            }
            Self::LostLastAttempt => {
                sqlx::query(
                    "UPDATE meeting_recordings \
                     SET processing_attempts = 5, \
                         processing_lease_until = now() - interval '1 second' \
                     WHERE id = $1",
                )
                .bind(recording_id)
                .execute(pool)
                .await
                .unwrap();
                return;
            }
        };
        store.push_verify(&key, VerifyBehavior::Immediate(answer));
    }
}

/// One turn of the hash worker with a store that answers as `case` says.
async fn give_up(pool: &PgPool, recording_id: Uuid, case: GiveUp, label: &str) -> HashOutcome {
    let store = FakeRecordingBlobStore::new();
    case.arrange(pool, &store, recording_id).await;
    let deps = make_deps(pool.clone(), Arc::clone(&store));
    let outbox_wake = deps.outbox_wake.clone().unwrap();
    let outcome = hash_once(&deps).await.unwrap();
    assert_wake_received(&outbox_wake, true, label).await;
    assert!(store.delete_calls().is_empty(), "{label}");
    outcome
}

async fn set_compose(pool: &PgPool, recording_id: Uuid, runs: i32, deadline_in_seconds: i64) {
    sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET fence = $2, attempts = $2, deadline_at = now() + $3 * interval '1 second' \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(recording_id)
    .bind(runs)
    .bind(deadline_in_seconds)
    .execute(pool)
    .await
    .unwrap();
}

/// When the compose job failed first, and how many seconds after its last write it is due.
async fn first_failed_and_wait(pool: &PgPool, recording_id: Uuid) -> (Option<String>, i64) {
    sqlx::query_as(
        "SELECT first_failed_at::text, extract(epoch FROM next_at - updated_at)::bigint \
         FROM meeting_recording_jobs WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(recording_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn egress_processing(pool: &PgPool, fix: &RecordingFixture) -> Uuid {
    create_recording_in_status(
        pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await
}

#[tokio::test]
async fn a_file_given_up_before_the_deadline_is_composed_again() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    for case in ALL {
        let label = format!("{case:?}");
        let rec = composed_recording(&db.pool, &fix, 1).await;
        let mut first_failed_at = None;
        // The wait grows with the runs so far.
        for (runs, wait_seconds) in [(1, 60), (2, 300), (3, 900), (4, 43_200)] {
            if runs > 1 {
                let key = recording_output_key(fix.org_id, rec, i64::from(runs));
                assert!(
                    run_composing_to_processing(&db.pool, rec, &key, 8192, None)
                        .await
                        .unwrap()
                );
            }
            set_compose(&db.pool, rec, runs, 60).await;
            assert_eq!(
                give_up(&db.pool, rec, case, &label).await,
                HashOutcome::ComposeAgain,
                "{label}"
            );
            assert_eq!(
                recording_status_and_reason(&db.pool, rec).await,
                (
                    RecordingStatus::Composing,
                    Some(RecordingEndReason::HostStopped)
                ),
                "{label}"
            );
            assert_eq!(
                job_of(&db.pool, rec, "compose").await,
                Some(JobState {
                    org_id: fix.org_id,
                    status: "queued".to_owned(),
                    fence: i64::from(runs),
                    attempts: runs,
                    has_owner: false,
                    has_lease: false,
                    last_error: Some("output_rejected".to_owned()),
                    has_first_failed: true,
                    deadline_is_end_plus_72h: Some(false),
                }),
                "{label}"
            );
            let (failed_at, wait) = first_failed_and_wait(&db.pool, rec).await;
            assert_eq!(wait, wait_seconds, "{label}");
            assert_eq!(
                *first_failed_at.get_or_insert(failed_at.clone()),
                failed_at,
                "{label}: the first failure is noted once"
            );
        }
        // The next run needs the key and the log.
        for table in [
            "meeting_recording_log_keys",
            "meeting_recording_log_objects",
        ] {
            assert_eq!(rows_of(&db.pool, table, rec).await, 1, "{label}: {table}");
        }
        assert_eq!(purge_of(&db.pool, rec).await, None, "{label}");
    }
    assert_eq!(rows_in(&db.pool, "blobs").await, 0);

    db.finish().await;
}

#[tokio::test]
async fn a_rejected_file_is_a_full_try_whatever_the_claims_before_it() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let full_tries = |pool: PgPool, rec: Uuid| async move {
        sqlx::query_scalar::<_, i32>(
            "SELECT full_tries FROM meeting_recording_jobs \
             WHERE recording_id = $1 AND kind = 'compose'",
        )
        .bind(rec)
        .fetch_one(&pool)
        .await
        .unwrap()
    };

    // Three claims came to nothing before the run that made this file.
    let rec = composed_recording(&db.pool, &fix, 1).await;
    set_compose(&db.pool, rec, 4, 600).await;
    assert_eq!(
        give_up(&db.pool, rec, GiveUp::Invalid, "first file").await,
        HashOutcome::ComposeAgain
    );
    assert_eq!(first_failed_and_wait(&db.pool, rec).await.1, 60);
    assert_eq!(full_tries(db.pool.clone(), rec).await, 1);

    // The second file is rejected too: the second full try.
    let key = recording_output_key(fix.org_id, rec, 5);
    assert!(
        run_composing_to_processing(&db.pool, rec, &key, 8192, None)
            .await
            .unwrap()
    );
    assert_eq!(
        give_up(&db.pool, rec, GiveUp::Missing, "second file").await,
        HashOutcome::ComposeAgain
    );
    assert_eq!(first_failed_and_wait(&db.pool, rec).await.1, 300);
    assert_eq!(full_tries(db.pool.clone(), rec).await, 2);
    assert_eq!(job_of(&db.pool, rec, "compose").await.unwrap().attempts, 4);

    db.finish().await;
}

#[tokio::test]
async fn a_file_given_up_after_the_deadline_fails_the_recording() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    for case in ALL {
        let label = format!("{case:?}");
        let rec = composed_recording(&db.pool, &fix, 1).await;
        set_compose(&db.pool, rec, 1, -1).await;
        assert_eq!(
            give_up(&db.pool, rec, case, &label).await,
            HashOutcome::Failed,
            "{label}"
        );
        assert_eq!(
            recording_status_and_reason(&db.pool, rec).await,
            (
                RecordingStatus::Failed,
                Some(RecordingEndReason::ProcessingFailed)
            ),
            "{label}"
        );
        let compose = job_of(&db.pool, rec, "compose").await.unwrap();
        assert_eq!(
            (compose.status.as_str(), compose.last_error),
            ("done", None),
            "{label}: the run itself had ended well"
        );
        assert_log_settled(&db.pool, rec, 1, &label).await;
    }

    db.finish().await;
}

#[tokio::test]
async fn an_egress_file_given_up_fails_at_once_and_touches_no_job() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    for case in ALL {
        let label = format!("{case:?}");
        let rec = egress_processing(&db.pool, &fix).await;
        assert_eq!(
            give_up(&db.pool, rec, case, &label).await,
            HashOutcome::Failed,
            "{label}"
        );
        assert_eq!(
            recording_status_and_reason(&db.pool, rec).await,
            (
                RecordingStatus::Failed,
                Some(RecordingEndReason::ProcessingFailed)
            ),
            "{label}"
        );
    }
    for table in WORK_TABLES {
        assert_eq!(rows_in(&db.pool, table).await, 0, "{table}");
    }

    db.finish().await;
}

#[tokio::test]
async fn a_store_that_does_not_answer_is_asked_again_before_the_file_is_given_up() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec = composed_recording(&db.pool, &fix, 1).await;
    let key = storage_key_of(&db.pool, rec).await;
    let store = FakeRecordingBlobStore::new();
    store.push_verify(
        &key,
        VerifyBehavior::Immediate(Err(RecordingStoreError::Unavailable("s3 503".to_owned()))),
    );
    let deps = make_deps(db.pool.clone(), store);

    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Retried);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await.0,
        RecordingStatus::Processing
    );
    let compose = job_of(&db.pool, rec, "compose").await.unwrap();
    assert_eq!(
        (compose.status.as_str(), compose.has_first_failed),
        ("done", false)
    );

    db.finish().await;
}

#[tokio::test]
async fn a_good_file_after_a_rejected_one_is_ready_and_leaves_only_the_purge_row() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let rec = composed_recording(&db.pool, &fix, 1).await;
    add_log_object(&db.pool, rec, 1, 1).await;
    assert_eq!(
        give_up(&db.pool, rec, GiveUp::Invalid, "first file").await,
        HashOutcome::ComposeAgain
    );
    let key = recording_output_key(fix.org_id, rec, 2);
    assert!(
        run_composing_to_processing(&db.pool, rec, &key, 8192, None)
            .await
            .unwrap()
    );

    let store = FakeRecordingBlobStore::new();
    let deps = make_deps(db.pool.clone(), Arc::clone(&store));
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Ready);
    assert_eq!(store.verify_calls()[0].0, key);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec).await,
        (
            RecordingStatus::Ready,
            Some(RecordingEndReason::HostStopped)
        )
    );
    assert_log_settled(&db.pool, rec, 1, "ready").await;
    assert_eq!(
        job_of(&db.pool, rec, "compose").await.unwrap().status,
        "done"
    );

    db.finish().await;
}
