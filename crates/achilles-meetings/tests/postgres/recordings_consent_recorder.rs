//! PostgreSQL tests for what a `rust` recording does with the stored answers: the counters of its
//! capture job, the intervals its recorder will read, and the order of the locks.

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_meetings::recordings_for_test::lock_recording;
use achilles_meetings::{
    ConsentDecision, ConsentInput, ControlError, MeetingError, RecordingEndReason, RecordingStatus,
};
use sqlx::PgPool;
use tokio::sync::Barrier;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{
    add_log_object, composing_recording, job_of, rows_of, run_to_composing, rust_recording_in,
};
use crate::recordings_consent_support::{
    Person, admitted, answer, assert_err_code, counters, host, interval, intervals_of, prompt,
    recording_service, stay, stay_on_every_allowed_connection, stored_answers, view_of, withdraw,
};
use crate::recordings_control_support::{control, meta, waiting_recording};
use crate::recordings_support::setup_live_meeting;

/// Gives the capture job a worker, as its claim will.
async fn run_capture_job(pool: &PgPool, recording_id: Uuid) {
    let changed = sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET status = 'running', fence = 1, attempts = 1, owner = 'worker-1', \
             lease_until = now() + interval '1 minute' \
         WHERE recording_id = $1 AND kind = 'capture'",
    )
    .bind(recording_id)
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(changed.rows_affected(), 1);
}

/// Writes one answer by SQL, `at_us` microseconds after the epoch.
async fn store_at(
    pool: &PgPool,
    recording_id: Uuid,
    who: &Person,
    input: ConsentInput,
    at_us: i64,
) {
    sqlx::query(
        "INSERT INTO meeting_recording_consents \
             (id, org_id, recording_id, participant_id, connection_id, revision, decision, \
              source, decided_at) \
         SELECT $1, org_id, id, $3, $4, $5, $6, 'prompt', \
                timestamptz 'epoch' + $7 * interval '1 microsecond' \
         FROM meeting_recordings WHERE id = $2",
    )
    .bind(Uuid::now_v7())
    .bind(recording_id)
    .bind(who.participant_id)
    .bind(&input.connection_id)
    .bind(input.revision)
    .bind(input.decision.as_str())
    .bind(at_us)
    .execute(pool)
    .await
    .unwrap();
}

/// Writes twenty answers of one connection by SQL, revisions 1 to 20. All are a Stay but the
/// newest, which is `newest`.
async fn twenty_answers(
    pool: &PgPool,
    recording_id: Uuid,
    who: &Person,
    connection: &str,
    newest: ConsentDecision,
) {
    for revision in 1..=20 {
        let mut input = stay(connection, revision);
        if revision == 20 {
            input.decision = newest;
        }
        store_at(pool, recording_id, who, input, i64::from(revision)).await;
    }
}

#[tokio::test]
async fn a_stay_raises_the_view_counter_and_a_withdrawal_raises_both() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Starting).await;
    assert_eq!(counters(&db.pool, rec).await, Some((0, 0)));

    let job_before = job_of(&db.pool, rec, "capture").await;
    for (input, expected) in [
        (stay("PA_a", 1), (0, 1)),
        (withdraw("PA_a", 2), (1, 2)),
        (stay("PA_a", 3), (1, 3)),
        (stay("PA_b", 1), (1, 4)),
        (withdraw("PA_b", 2), (2, 5)),
    ] {
        answer(&db.pool, &fix, &ana, rec, input).await.unwrap();
        assert_eq!(counters(&db.pool, rec).await, Some(expected));
    }
    assert_eq!(job_of(&db.pool, rec, "capture").await, job_before);
    assert_eq!(view_of(&db.pool, rec).await.consent_seq, 2);
    db.finish().await;
}

#[tokio::test]
async fn a_withdrawal_is_taken_until_the_capture_job_ends() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let ben = admitted(&db.pool, &fix, "Ben", OrgRole::Member).await;

    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Stopping).await;
    // The job is still queued.
    answer(&db.pool, &fix, &ben, rec, withdraw("PA_b", 1))
        .await
        .unwrap();
    run_capture_job(&db.pool, rec).await;
    answer(&db.pool, &fix, &ana, rec, withdraw("PA_a", 1))
        .await
        .unwrap();
    assert_err_code(
        answer(&db.pool, &fix, &ana, rec, stay("PA_a", 2)).await,
        ErrorCode::RecordingNotActive,
        409,
    );

    add_log_object(&db.pool, rec, 1, 0).await;
    assert!(run_to_composing(&db.pool, rec, RecordingEndReason::HostStopped, None).await);
    assert_eq!(
        job_of(&db.pool, rec, "capture").await.unwrap().status,
        "done"
    );
    for late in [withdraw("PA_a", 2), stay("PA_a", 2)] {
        assert_err_code(
            answer(&db.pool, &fix, &ana, rec, late).await,
            ErrorCode::RecordingNotActive,
            409,
        );
    }

    // The job alone decides too: a capture that is done while the row still says `stopping`.
    let rec2 = rust_recording_in(&db.pool, &fix, RecordingStatus::Stopping).await;
    for status in ["done", "failed"] {
        sqlx::query(
            "UPDATE meeting_recording_jobs SET status = $2 \
             WHERE recording_id = $1 AND kind = 'capture'",
        )
        .bind(rec2)
        .bind(status)
        .execute(&db.pool)
        .await
        .unwrap();
        assert_err_code(
            answer(&db.pool, &fix, &ana, rec2, withdraw("PA_a", 1)).await,
            ErrorCode::RecordingNotActive,
            409,
        );
    }

    assert_eq!(
        stored_answers(&db.pool, rec).await,
        vec![
            prompt(&ben, "PA_b", 1, "withdraw"),
            prompt(&ana, "PA_a", 1, "withdraw"),
        ]
    );
    assert_eq!(counters(&db.pool, rec).await, Some((2, 2)));
    assert_eq!(counters(&db.pool, rec2).await, Some((0, 0)));
    db.finish().await;
}

#[tokio::test]
async fn a_full_connection_still_takes_the_withdrawal_that_ends_its_stay() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    twenty_answers(&db.pool, rec, &ana, "PA_a", ConsentDecision::Stay).await;
    assert_eq!(view_of(&db.pool, rec).await.intervals[19].to_us, None);

    assert_err_code(
        answer(&db.pool, &fix, &ana, rec, stay("PA_a", 21)).await,
        ErrorCode::Conflict,
        409,
    );
    assert_eq!(counters(&db.pool, rec).await, Some((0, 0)));

    let out = answer(&db.pool, &fix, &ana, rec, withdraw("PA_a", 21))
        .await
        .unwrap();
    assert_eq!(
        (out.decision, out.revision),
        (ConsentDecision::Withdraw, 21)
    );
    assert_eq!(counters(&db.pool, rec).await, Some((1, 1)));
    let view = view_of(&db.pool, rec).await;
    assert_eq!((view.consent_seq, view.intervals.len()), (1, 20));
    assert!(view.intervals.iter().all(|i| i.to_us.is_some()));

    // Nothing more is stored for that connection, and withdrawing again is not an error.
    assert_err_code(
        answer(&db.pool, &fix, &ana, rec, stay("PA_a", 22)).await,
        ErrorCode::Conflict,
        409,
    );
    for revision in [21, 22] {
        assert_eq!(
            answer(&db.pool, &fix, &ana, rec, withdraw("PA_a", revision))
                .await
                .unwrap(),
            out
        );
    }
    assert_eq!(stored_answers(&db.pool, rec).await.len(), 21);
    assert_eq!(counters(&db.pool, rec).await, Some((1, 1)));
    db.finish().await;
}

#[tokio::test]
async fn a_full_connection_that_withdrew_stays_as_it_is() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    twenty_answers(&db.pool, rec, &ana, "PA_a", ConsentDecision::Withdraw).await;

    assert_err_code(
        answer(&db.pool, &fix, &ana, rec, stay("PA_a", 21)).await,
        ErrorCode::Conflict,
        409,
    );
    for revision in [20, 21] {
        let newest = answer(&db.pool, &fix, &ana, rec, withdraw("PA_a", revision))
            .await
            .unwrap();
        assert_eq!(
            (newest.decision, newest.revision),
            (ConsentDecision::Withdraw, 20)
        );
    }
    assert_eq!(stored_answers(&db.pool, rec).await.len(), 20);
    assert_eq!(counters(&db.pool, rec).await, Some((0, 0)));
    db.finish().await;
}

#[tokio::test]
async fn two_withdrawals_at_once_store_one_row_above_the_limit() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;

    for round in 1..=30_i64 {
        let connection = format!("PA_{round}");
        twenty_answers(&db.pool, rec, &ana, &connection, ConsentDecision::Stay).await;
        let start = Arc::new(Barrier::new(2));
        let mut at_once = tokio::task::JoinSet::new();
        for revision in [21, 22] {
            let svc = recording_service(&db.pool);
            let (who, meeting_id) = (ana.caller.clone(), fix.meeting_id);
            let (input, start) = (withdraw(&connection, revision), Arc::clone(&start));
            at_once.spawn(async move {
                start.wait().await;
                svc.store_consent(&who, meeting_id, rec, &input).await
            });
        }
        // The second one finds the withdrawal of the first and answers that row.
        let first = at_once.join_next().await.unwrap().unwrap().unwrap();
        let second = at_once.join_next().await.unwrap().unwrap().unwrap();
        assert_eq!(first.decision, ConsentDecision::Withdraw);
        assert_eq!(first, second);
        let rows = stored_answers(&db.pool, rec)
            .await
            .into_iter()
            .filter(|row| row.1 == connection)
            .count();
        assert_eq!(rows, 21);
        assert_eq!(counters(&db.pool, rec).await, Some((round, round)));
    }
    db.finish().await;
}

#[tokio::test]
async fn a_withdrawal_may_use_a_revision_that_a_stay_may_not() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;

    answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1_000_000))
        .await
        .unwrap();
    assert_err_code(
        answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1_000_001)).await,
        ErrorCode::InvalidRequest,
        400,
    );
    for revision in [1_000_001, i32::MAX] {
        let stored = answer(&db.pool, &fix, &ana, rec, withdraw("PA_a", revision))
            .await
            .unwrap();
        assert_eq!(
            (stored.decision, stored.revision),
            (ConsentDecision::Withdraw, revision)
        );
    }
    assert_eq!(stored_answers(&db.pool, rec).await.len(), 3);
    db.finish().await;
}

#[tokio::test]
async fn a_repeat_is_still_answered_after_the_capture_job_ended() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    let stayed = answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1))
        .await
        .unwrap();
    let left = answer(&db.pool, &fix, &ana, rec, withdraw("PA_b", 1))
        .await
        .unwrap();
    run_capture_job(&db.pool, rec).await;
    add_log_object(&db.pool, rec, 1, 0).await;
    assert!(run_to_composing(&db.pool, rec, RecordingEndReason::HostStopped, None).await);

    for (repeat, first) in [(stay("PA_a", 1), stayed), (withdraw("PA_b", 1), left)] {
        assert_eq!(
            answer(&db.pool, &fix, &ana, rec, repeat).await.unwrap(),
            first
        );
    }
    for new in [stay("PA_a", 2), withdraw("PA_a", 2)] {
        assert_err_code(
            answer(&db.pool, &fix, &ana, rec, new).await,
            ErrorCode::RecordingNotActive,
            409,
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn the_view_holds_an_interval_for_each_stay_of_each_connection() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    let empty = view_of(&db.pool, rec).await;
    assert_eq!((empty.consent_seq, empty.intervals.len()), (0, 0));
    assert!(empty.server_now_us > 0);

    // Two tabs, one of which takes its answer back.
    answer(&db.pool, &fix, &ana, rec, stay("PA_tab1", 1))
        .await
        .unwrap();
    answer(&db.pool, &fix, &ana, rec, stay("PA_tab2", 1))
        .await
        .unwrap();
    answer(&db.pool, &fix, &ana, rec, withdraw("PA_tab1", 2))
        .await
        .unwrap();
    assert_eq!(
        intervals_of(&db.pool, rec).await,
        vec![
            interval(&ana, "PA_tab1", false),
            interval(&ana, "PA_tab2", true),
        ]
    );
    // Staying again opens a second interval after the first.
    answer(&db.pool, &fix, &ana, rec, stay("PA_tab1", 3))
        .await
        .unwrap();
    // Somebody who joins late and only refuses is in no interval.
    let late = admitted(&db.pool, &fix, "Late", OrgRole::Member).await;
    answer(&db.pool, &fix, &late, rec, withdraw("PA_late", 1))
        .await
        .unwrap();

    let view = view_of(&db.pool, rec).await;
    assert_eq!(view.consent_seq, 2);
    let tab1: Vec<_> = view
        .intervals
        .iter()
        .filter(|i| i.connection_id == "PA_tab1")
        .collect();
    assert_eq!((view.intervals.len(), tab1.len()), (3, 2));
    let ended = tab1[0].to_us.unwrap();
    assert!(tab1[0].from_us < ended && ended < tab1[1].from_us);
    assert_eq!(tab1[1].to_us, None);
    assert!(
        view.intervals
            .iter()
            .all(|i| i.from_us < view.server_now_us)
    );
    assert!(empty.server_now_us < tab1[0].from_us);
    db.finish().await;
}

/// What the call of the worker hands out, as (identity, connection, still open).
async fn read_by_worker(pool: &PgPool, recording_id: Uuid) -> Vec<(String, String, bool)> {
    let view = control(pool).consents(recording_id, 1).await.unwrap();
    assert_eq!(
        view.consent_seq,
        view_of(pool, recording_id).await.consent_seq
    );
    view.intervals
        .into_iter()
        .map(|i| (i.identity, i.connection_id, i.to_us.is_none()))
        .collect()
}

#[tokio::test]
async fn the_worker_of_a_recording_reads_the_stays_of_that_recording_only() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let ben = admitted(&db.pool, &fix, "Ben", OrgRole::Member).await;

    // An earlier recording of the same meeting. Ana stayed in it, on the connection she still has.
    let earlier = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    answer(&db.pool, &fix, &ana, earlier, stay("PA_ana", 1))
        .await
        .unwrap();
    add_log_object(&db.pool, earlier, 1, 0).await;
    assert!(run_to_composing(&db.pool, earlier, RecordingEndReason::HostStopped, None).await);

    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    run_capture_job(&db.pool, rec).await;
    assert!(read_by_worker(&db.pool, rec).await.is_empty());

    answer(&db.pool, &fix, &ben, rec, stay("PA_ben", 1))
        .await
        .unwrap();
    assert_eq!(
        read_by_worker(&db.pool, rec).await,
        vec![interval(&ben, "PA_ben", true)]
    );
    answer(&db.pool, &fix, &ana, rec, stay("PA_ana", 1))
        .await
        .unwrap();
    answer(&db.pool, &fix, &ben, rec, withdraw("PA_ben", 2))
        .await
        .unwrap();
    let mut read = read_by_worker(&db.pool, rec).await;
    read.sort();
    let mut want = vec![
        interval(&ana, "PA_ana", true),
        interval(&ben, "PA_ben", false),
    ];
    want.sort();
    assert_eq!(read, want);
    let view = control(&db.pool).consents(rec, 1).await.unwrap();
    let [taken_back] = view.withdrawals.as_slice() else {
        panic!("{:?}", view.withdrawals);
    };
    let bens = view.intervals.iter().find(|i| i.to_us.is_some()).unwrap();
    assert_eq!(
        (&taken_back.identity, taken_back.connection_id.as_str()),
        (&bens.identity, "PA_ben")
    );
    assert_eq!(Some(taken_back.at_us), bens.to_us);
    assert!(!taken_back.is_before_stay);
    db.finish().await;
}

#[tokio::test]
async fn an_object_filtered_before_a_withdrawal_needs_the_new_view() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let ctl = control(&db.pool);
    let rec = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1))
        .await
        .unwrap();
    let old = ctl.consents(rec, 1).await.unwrap();
    assert_eq!(old.intervals.len(), 1);
    assert_eq!(old.intervals[0].to_us, None);
    ctl.record_log_object(rec, 1, meta(0), old.consent_seq)
        .await
        .unwrap();

    answer(&db.pool, &fix, &ana, rec, withdraw("PA_a", 2))
        .await
        .unwrap();
    assert_eq!(
        ctl.record_log_object(rec, 1, meta(1), old.consent_seq)
            .await,
        Err(ControlError::ConsentChanged)
    );
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", rec).await,
        1
    );

    let new = ctl.consents(rec, 1).await.unwrap();
    assert!(new.consent_seq > old.consent_seq);
    assert_eq!(new.intervals.len(), 1);
    assert!(new.intervals[0].to_us.is_some());
    ctl.record_log_object(rec, 1, meta(2), new.consent_seq)
        .await
        .unwrap();
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_log_objects", rec).await,
        2
    );
    db.finish().await;
}

#[tokio::test]
async fn a_withdrawal_above_the_limit_leaves_the_recorders_view_as_it_was() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let ctl = control(&db.pool);
    let rec = waiting_recording(&db.pool, &fix).await;
    ctl.claim_capture("worker-a").await.unwrap().unwrap();
    stay_on_every_allowed_connection(&db.pool, &fix, &ana, rec).await;

    let rows = stored_answers(&db.pool, rec).await;
    let before = ctl.consents(rec, 1).await.unwrap();
    assert_eq!(before.intervals.len(), 50);

    answer(&db.pool, &fix, &ana, rec, withdraw("PA_51", 1))
        .await
        .unwrap();
    let after = ctl.consents(rec, 1).await.unwrap();
    assert!(after.intervals.iter().all(|i| i.connection_id != "PA_51"));

    // The Stays on the other connections hold as before.
    assert_eq!(after.intervals, before.intervals);
    assert_eq!(after.consent_seq, before.consent_seq);
    assert_eq!(stored_answers(&db.pool, rec).await, rows);
    for n in 1..=50 {
        let repeated = stay(&format!("PA_{n}"), 1);
        let newest = answer(&db.pool, &fix, &ana, rec, repeated).await.unwrap();
        assert_eq!(
            (newest.decision, newest.revision),
            (ConsentDecision::Stay, 1)
        );
    }
    db.finish().await;
}

/// Writes the answers `of` a recording once more under another organization, which no code does.
/// Their revisions are `above` higher and `connection` replaces the connection when it is given.
async fn copy_to_other_org(pool: &PgPool, of: Uuid, above: i32, connection: Option<&str>) {
    let other = setup_live_meeting(pool, false).await;
    let copied = sqlx::query(
        "INSERT INTO meeting_recording_consents \
             (id, org_id, recording_id, participant_id, connection_id, revision, decision, \
              source, decided_at) \
         SELECT gen_random_uuid(), $2, recording_id, participant_id, \
                COALESCE($4, connection_id), revision + $3, decision, source, decided_at \
         FROM meeting_recording_consents WHERE recording_id = $1",
    )
    .bind(of)
    .bind(other.org_id)
    .bind(above)
    .bind(connection)
    .execute(pool)
    .await
    .unwrap();
    assert!(copied.rows_affected() > 0, "an answer to copy");
}

#[tokio::test]
async fn an_answer_of_another_organization_is_not_the_newest_one() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1))
        .await
        .unwrap();
    copy_to_other_org(&db.pool, rec, 8, None).await;

    let stored = answer(&db.pool, &fix, &ana, rec, withdraw("PA_a", 2))
        .await
        .unwrap();
    assert_eq!(
        (stored.decision, stored.revision),
        (ConsentDecision::Withdraw, 2)
    );
    db.finish().await;
}

#[tokio::test]
async fn answers_of_another_organization_do_not_count_toward_the_limit() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    for revision in 1..=10 {
        store_at(
            &db.pool,
            rec,
            &ana,
            stay("PA_a", revision),
            i64::from(revision),
        )
        .await;
    }
    copy_to_other_org(&db.pool, rec, 10, None).await;

    let stored = answer(&db.pool, &fix, &ana, rec, stay("PA_a", 21))
        .await
        .unwrap();
    assert_eq!(stored.revision, 21);
    db.finish().await;
}

#[tokio::test]
async fn the_view_leaves_out_the_answers_of_another_organization() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    run_capture_job(&db.pool, rec).await;
    answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1))
        .await
        .unwrap();
    copy_to_other_org(&db.pool, rec, 0, Some("PA_other")).await;

    assert_eq!(
        read_by_worker(&db.pool, rec).await,
        vec![interval(&ana, "PA_a", true)]
    );
    db.finish().await;
}

#[tokio::test]
async fn the_highest_revision_wins_whatever_the_order_of_arrival() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let ben = admitted(&db.pool, &fix, "Ben", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;

    // Through the service: the withdrawal overtakes the Stay it follows.
    answer(&db.pool, &fix, &ana, rec, withdraw("PA_a", 2))
        .await
        .unwrap();
    answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1))
        .await
        .unwrap();
    assert_eq!(
        stored_answers(&db.pool, rec).await,
        vec![prompt(&ana, "PA_a", 2, "withdraw")]
    );
    assert_eq!(intervals_of(&db.pool, rec).await, vec![]);

    // The view does not lean on that: it reads rows in any order of arrival.
    let base = 1_800_000_000_000_000;
    for (input, at) in [
        // The Stay came after the withdrawal that follows it, and in the same microsecond.
        (withdraw("late", 2), 10),
        (stay("late", 1), 20),
        (withdraw("same", 2), 10),
        (stay("same", 1), 10),
        // The earliest later answer ends it, not the next number.
        (stay("skip", 1), 10),
        (withdraw("skip", 3), 30),
        (withdraw("skip", 2), 40),
        // A Stay after a Stay: two intervals that touch.
        (stay("twice", 1), 10),
        (stay("twice", 2), 25),
        // The clock was set back after a withdrawal, so the Stay behind it has an earlier time.
        (stay("back", 1), 10),
        (withdraw("back", 2), 60),
        (stay("back", 3), 40),
        (stay("back", 4), 70),
        // The same, and taken back again before the clock had come that far.
        (stay("again", 1), 10),
        (withdraw("again", 2), 60),
        (stay("again", 3), 40),
        (withdraw("again", 4), 50),
        // The same order, but the clock had come far enough, so the second Stay held for a while.
        (stay("held", 1), 10),
        (withdraw("held", 2), 60),
        (stay("held", 3), 40),
        (withdraw("held", 4), 70),
        // A withdrawal and a Stay in the same microsecond do not touch either.
        (stay("both", 1), 10),
        (withdraw("both", 2), 40),
        (stay("both", 3), 40),
        // The clock was set back before the withdrawal, so the Stay it ends holds at no time.
        (stay("gone", 1), 50),
        (withdraw("gone", 2), 20),
        (stay("gone", 3), 30),
    ] {
        store_at(&db.pool, rec, &ben, input, base + at).await;
    }
    let view = view_of(&db.pool, rec).await;
    let bens: Vec<(String, i64, Option<i64>)> = view
        .intervals
        .into_iter()
        .map(|i| {
            assert_eq!(i.identity, ben.participant_id.hyphenated().to_string());
            (i.connection_id, i.from_us - base, i.to_us.map(|t| t - base))
        })
        .collect();
    assert_eq!(
        bens,
        vec![
            ("again".to_owned(), 10, Some(40)),
            ("back".to_owned(), 10, Some(40)),
            ("back".to_owned(), 61, Some(70)),
            ("back".to_owned(), 70, None),
            ("both".to_owned(), 10, Some(40)),
            ("both".to_owned(), 41, None),
            ("gone".to_owned(), 30, None),
            ("held".to_owned(), 10, Some(40)),
            ("held".to_owned(), 61, Some(70)),
            ("skip".to_owned(), 10, Some(30)),
            ("twice".to_owned(), 10, Some(25)),
            ("twice".to_owned(), 25, None),
        ]
    );
    // Every withdrawal has the time of its own row, and says when a Stay before it begins later. The
    // second Stay of "again" has the time 40 and holds from 61, so 50 lies before it.
    let ben = ben.participant_id.hyphenated().to_string();
    let withdrawals: Vec<(&str, i64, bool)> = view
        .withdrawals
        .iter()
        .filter(|w| w.identity == ben)
        .map(|w| (w.connection_id.as_str(), w.at_us - base, w.is_before_stay))
        .collect();
    assert_eq!(
        withdrawals,
        [
            ("again", 60, false),
            ("again", 50, true),
            ("back", 60, false),
            ("both", 40, false),
            ("gone", 20, true),
            ("held", 60, false),
            ("held", 70, false),
            ("late", 10, true),
            ("same", 10, false),
            ("skip", 40, false),
            ("skip", 30, false),
        ]
    );
    db.finish().await;
}

#[tokio::test]
async fn answers_outlive_the_participant_and_go_with_the_recording() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let rec = rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await;
    answer(&db.pool, &fix, &ana, rec, stay("PA_a", 1))
        .await
        .unwrap();
    add_log_object(&db.pool, rec, 1, 0).await;
    assert!(run_to_composing(&db.pool, rec, RecordingEndReason::HostStopped, None).await);

    let gone = sqlx::query("DELETE FROM meeting_participants WHERE id = $1")
        .bind(ana.participant_id)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(gone.rows_affected(), 1);
    assert_eq!(
        stored_answers(&db.pool, rec).await,
        vec![prompt(&ana, "PA_a", 1, "stay")]
    );
    assert_eq!(
        intervals_of(&db.pool, rec).await,
        vec![interval(&ana, "PA_a", true)]
    );

    recording_service(&db.pool)
        .delete(&host(&db.pool, &fix).await.caller, fix.meeting_id, rec)
        .await
        .unwrap();
    assert_eq!(
        rows_of(&db.pool, "meeting_recording_consents", rec).await,
        0
    );
    db.finish().await;
}

/// A person answers over and over until the recording is gone or they are. Every answer has to be
/// stored, or refused because the recording ended or one of the two is gone. A deadlock would be an
/// internal failure.
pub(crate) async fn answer_until_gone(
    pool: PgPool,
    person: achilles_meetings::Caller,
    meeting_id: Uuid,
    recording_id: Uuid,
    start: Arc<Barrier>,
) -> u32 {
    let svc = recording_service(&pool);
    start.wait().await;
    let mut stored = 0;
    for n in 0..400 {
        let connection = format!("PA_{}", n / 20);
        let revision = n % 20 + 1;
        let input = if n % 2 == 0 {
            stay(&connection, revision)
        } else {
            withdraw(&connection, revision)
        };
        match svc
            .store_consent(&person, meeting_id, recording_id, &input)
            .await
        {
            Ok(_) => stored += 1,
            Err(MeetingError::NotFound) => return stored,
            Err(err) => {
                let api = ApiError::from(err);
                assert_eq!(
                    api.code(),
                    ErrorCode::RecordingNotActive,
                    "{:?}",
                    api.cause()
                );
            }
        }
    }
    panic!("neither the recording nor the person was ever gone");
}

#[tokio::test]
async fn a_delete_against_answers_never_deadlocks() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = host(&db.pool, &fix).await.caller;
    let ana = admitted(&db.pool, &fix, "Ana", OrgRole::Member).await;
    let ben = admitted(&db.pool, &fix, "Ben", OrgRole::Member).await;
    let mut stored = 0;

    for round in 0..40_u64 {
        // An active recording takes the answers, and only its cascade deletes it. A composing one
        // refuses them after the same locks, and its host deletes it through the service.
        let is_active = round % 2 == 0;
        let rec = if is_active {
            rust_recording_in(&db.pool, &fix, RecordingStatus::Recording).await
        } else {
            composing_recording(&db.pool, &fix).await
        };
        let start = Arc::new(Barrier::new(3));
        let writers: Vec<_> = [&ana, &ben]
            .into_iter()
            .map(|person| {
                tokio::spawn(answer_until_gone(
                    db.pool.clone(),
                    person.caller.clone(),
                    fix.meeting_id,
                    rec,
                    Arc::clone(&start),
                ))
            })
            .collect();

        start.wait().await;
        tokio::time::sleep(Duration::from_millis(round)).await;
        if is_active {
            let mut tx = db.pool.begin().await.unwrap();
            lock_recording(&mut tx, rec).await.unwrap().unwrap();
            sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
                .bind(rec)
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        } else {
            recording_service(&db.pool)
                .delete(&host_c, fix.meeting_id, rec)
                .await
                .unwrap();
        }
        for writer in writers {
            stored += writer.await.unwrap();
        }
        assert_eq!(
            rows_of(&db.pool, "meeting_recording_consents", rec).await,
            0
        );
    }
    assert!(stored > 0, "no answer was stored next to a delete");
    db.finish().await;
}
