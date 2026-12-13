//! Recovery of exhausted calendar notices: a notice that failed its ten
//! tries completes once the fault ends and recovery runs it, and a
//! `LinkRemoved` or idle `NotStored` notice run by the job handler defers to
//! an unfinished `EventCancelled` notice for the same meeting.

use achilles_auth::OrgRole;
use achilles_core::meetings::{
    CalendarNotice, KIND_CALENDAR_NOTICE, MeetingEnd, not_stored_dedupe_key,
};
use achilles_db::jobs::{
    JobOutcome, NewScheduledJob, recover_failed_jobs, run_due_job, run_due_jobs_for_org,
    schedule_job,
};
use achilles_meetings::MeetingError;
use sqlx::PgPool;
use tokio::sync::watch;
use uuid::Uuid;

use super::calendar_notice_support::{
    meeting_cancelled_ms, meeting_status, notice_registry, now_ms, participants,
};
use super::cancel_live::{Fixture, single_fixture};
use crate::pg::TestDb;
use crate::support::caller;

fn notice(meeting_id: Uuid, ended: Option<MeetingEnd>) -> CalendarNotice {
    CalendarNotice { meeting_id, ended }
}

fn cancelled(last_attendee_ids: Option<Vec<Uuid>>) -> Option<MeetingEnd> {
    Some(MeetingEnd::EventCancelled { last_attendee_ids })
}

async fn unlink(pool: &PgPool, event_id: Uuid) {
    sqlx::query("UPDATE calendar_events SET conference = NULL WHERE id = $1")
        .bind(event_id)
        .execute(pool)
        .await
        .unwrap();
}

async fn remove_event_attendee(pool: &PgPool, event_id: Uuid, user: Uuid) {
    sqlx::query("DELETE FROM calendar_event_attendees WHERE event_id = $1 AND user_id = $2")
        .bind(event_id)
        .bind(user)
        .execute(pool)
        .await
        .unwrap();
}

/// Inserts one notice row in a chosen state, as a calendar writer and later
/// failures would have left it, and returns its id.
#[allow(clippy::too_many_arguments, reason = "test row builder")]
async fn insert_notice_state(
    pool: &PgPool,
    org: Uuid,
    notice: &CalendarNotice,
    run_at_ms: i64,
    status: &str,
    attempts: i32,
    last_error: Option<&str>,
    created_ago_secs: i64,
    updated_ago_secs: i64,
) -> Uuid {
    let mut conn = pool.acquire().await.unwrap();
    let id = schedule_job(
        &mut conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id: org,
            kind: KIND_CALENDAR_NOTICE.to_owned(),
            run_at_ms,
            payload: serde_json::to_value(notice).unwrap(),
            dedupe_key: Some(format!("{}:{}", notice.meeting_id, Uuid::now_v7())),
        },
    )
    .await
    .unwrap();
    drop(conn);
    sqlx::query(
        "UPDATE scheduled_jobs SET status = $2, attempts = $3, last_error = $4, \
                created_at = now() - ($5 * interval '1 second'), \
                updated_at = now() - ($6 * interval '1 second') \
         WHERE id = $1",
    )
    .bind(id)
    .bind(status)
    .bind(attempts)
    .bind(last_error)
    .bind(created_ago_secs)
    .bind(updated_ago_secs)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// `(status, attempts, last_error)` of one notice row.
async fn notice_state(pool: &PgPool, id: Uuid) -> (String, i32, Option<String>) {
    sqlx::query_as("SELECT status, attempts, last_error FROM scheduled_jobs WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn set_updated_ago(pool: &PgPool, id: Uuid, secs_ago: i64) {
    sqlx::query(
        "UPDATE scheduled_jobs SET updated_at = now() - ($2 * interval '1 second') WHERE id = $1",
    )
    .bind(id)
    .bind(secs_ago)
    .execute(pool)
    .await
    .unwrap();
}

async fn recover(pool: &PgPool) -> achilles_db::jobs::RunReport {
    let (_tx, rx) = watch::channel(false);
    recover_failed_jobs(pool, &notice_registry(), &rx)
        .await
        .unwrap()
}

/// Makes every write to `meetings` fail, as a broken deploy or a constraint
/// landing mid-flight would.
async fn block_meeting_writes(pool: &PgPool) {
    sqlx::raw_sql(
        "CREATE OR REPLACE FUNCTION fail_meeting_writes() RETURNS trigger AS $fn$ \
             BEGIN RAISE EXCEPTION 'meeting writes are blocked'; END; $fn$ LANGUAGE plpgsql; \
         CREATE TRIGGER achilles_block_meeting_writes \
             BEFORE INSERT OR UPDATE ON meetings \
             FOR EACH ROW EXECUTE FUNCTION fail_meeting_writes();",
    )
    .execute(pool)
    .await
    .unwrap();
}

async fn unblock_meeting_writes(pool: &PgPool) {
    sqlx::raw_sql(
        "DROP TRIGGER IF EXISTS achilles_block_meeting_writes ON meetings; \
         DROP FUNCTION IF EXISTS fail_meeting_writes();",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Runs one pending notice through the sweeper path until it is exhausted:
/// ten tries, with the row made due again before each.
async fn exhaust_notice(pool: &PgPool, id: Uuid) {
    for attempt in 1..=10 {
        sqlx::query("UPDATE scheduled_jobs SET run_at = now() WHERE id = $1")
            .bind(id)
            .execute(pool)
            .await
            .unwrap();
        let outcome = run_due_job(pool, &notice_registry()).await.unwrap();
        if attempt < 10 {
            assert_eq!(outcome, Some(JobOutcome::Retried), "try {attempt}");
        } else {
            assert_eq!(outcome, Some(JobOutcome::Failed), "try {attempt}");
        }
    }
    let (status, attempts, _) = notice_state(pool, id).await;
    assert_eq!((status.as_str(), attempts), ("failed", 10));
}

/// Makes an exhausted row due for recovery: failing for about two minutes in
/// total, last failure 61 seconds ago (past the one-minute wait).
async fn make_recoverable_due(pool: &PgPool, id: Uuid) {
    sqlx::query(
        "UPDATE scheduled_jobs \
         SET created_at = now() - interval '2 minutes', \
             updated_at = now() - interval '61 seconds' \
         WHERE id = $1",
    )
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
}

async fn join_live(fx: &Fixture) {
    fx.join_ok(&fx.host_caller()).await;
    assert_eq!(fx.meeting_row().await.status, "live");
}

/// The ticket: an attendee is removed from the event while every meeting
/// write fails, so the notice exhausts its ten tries; the removed person is
/// still a participant (and could still join) until recovery runs the notice
/// after the fault ends, after which the join answers NotFound.
#[tokio::test]
async fn a_notice_exhausted_by_a_fault_recovers_when_the_fault_ends() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    remove_event_attendee(&db.pool, fx.master_id, fx.guest).await;
    let id = insert_notice_state(
        &db.pool,
        fx.org,
        &notice(fx.meeting_id, None),
        now_ms(&db.pool).await - 1_000,
        "pending",
        0,
        None,
        0,
        0,
    )
    .await;

    block_meeting_writes(&db.pool).await;
    exhaust_notice(&db.pool, id).await;
    // The fault is visible: the removed guest is still on the meeting.
    assert!(
        participants(&db.pool, fx.meeting_id)
            .await
            .contains(&fx.guest),
        "removed person still a participant while the fault stands"
    );
    unblock_meeting_writes(&db.pool).await;
    make_recoverable_due(&db.pool, id).await;

    let report = recover(&db.pool).await;

    assert_eq!(report.succeeded, 1);
    assert_eq!(notice_state(&db.pool, id).await.0, "completed");
    let people = participants(&db.pool, fx.meeting_id).await;
    assert!(
        people.contains(&fx.host) && people.contains(&fx.attendee),
        "{people:?}"
    );
    assert!(
        !people.contains(&fx.guest),
        "removed person leaves: {people:?}"
    );
    let err = fx.join_err(&caller(fx.org, fx.guest, OrgRole::Guest)).await;
    assert!(
        matches!(err, MeetingError::NotFound),
        "removed person's join answers NotFound, got {err:?}"
    );
    db.finish().await;
}

/// The same recovery for a whole cancel: the exhausted `EventCancelled`
/// notice ends the idle meeting and stamps it once the fault ends.
#[tokio::test]
async fn a_cancel_notice_exhausted_by_a_fault_recovers() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    unlink(&db.pool, fx.master_id).await;
    let id = insert_notice_state(
        &db.pool,
        fx.org,
        &notice(fx.meeting_id, cancelled(Some(vec![fx.attendee]))),
        now_ms(&db.pool).await - 1_000,
        "pending",
        0,
        None,
        0,
        0,
    )
    .await;

    block_meeting_writes(&db.pool).await;
    exhaust_notice(&db.pool, id).await;
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "idle");
    assert!(
        meeting_cancelled_ms(&db.pool, fx.meeting_id)
            .await
            .is_none()
    );
    unblock_meeting_writes(&db.pool).await;
    make_recoverable_due(&db.pool, id).await;

    let report = recover(&db.pool).await;

    assert_eq!(report.succeeded, 1);
    assert_eq!(notice_state(&db.pool, id).await.0, "completed");
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");
    assert!(
        meeting_cancelled_ms(&db.pool, fx.meeting_id)
            .await
            .is_some()
    );
    let people = participants(&db.pool, fx.meeting_id).await;
    assert!(!people.contains(&fx.guest), "outsider evicted: {people:?}");
    db.finish().await;
}

/// A row an older server failed at attempt 1 because it did not know the
/// notice kind recovers like an exhausted one.
#[tokio::test]
async fn a_notice_row_failed_for_an_unknown_kind_recovers() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    remove_event_attendee(&db.pool, fx.master_id, fx.guest).await;
    let id = insert_notice_state(
        &db.pool,
        fx.org,
        &notice(fx.meeting_id, None),
        now_ms(&db.pool).await - 1_000,
        "failed",
        1,
        Some("unknown job kind: meetings.calendar_notice"),
        7_200,
        7_200,
    )
    .await;

    let report = recover(&db.pool).await;

    assert_eq!(report.succeeded, 1);
    assert_eq!(notice_state(&db.pool, id).await.0, "completed");
    let people = participants(&db.pool, fx.meeting_id).await;
    assert!(
        !people.contains(&fx.guest),
        "removed person leaves: {people:?}"
    );
    db.finish().await;
}

/// Inserts the two exhausted notices of the deferral scenario on a live,
/// unlinked meeting: `LinkRemoved` due now and `EventCancelled` recoverable
/// but not yet due, or the other way round when `cancel_first` holds.
async fn deferral_fixture(pool: &PgPool, fx: &Fixture, cancel_first: bool) -> (Uuid, Uuid) {
    join_live(fx).await;
    unlink(pool, fx.master_id).await;
    let (cancel_updated, removed_updated) = if cancel_first {
        (7_200, 10)
    } else {
        (10, 7_200)
    };
    let cancel_id = insert_notice_state(
        pool,
        fx.org,
        &notice(fx.meeting_id, cancelled(Some(vec![fx.attendee]))),
        now_ms(pool).await - 1_000,
        "failed",
        10,
        Some("boom"),
        7_200,
        cancel_updated,
    )
    .await;
    let removed_id = insert_notice_state(
        pool,
        fx.org,
        &notice(fx.meeting_id, Some(MeetingEnd::LinkRemoved)),
        now_ms(pool).await - 1_000,
        "failed",
        10,
        Some("boom"),
        7_200,
        removed_updated,
    )
    .await;
    (cancel_id, removed_id)
}

/// A failed `LinkRemoved` recovered before the unfinished `EventCancelled`
/// leaves the live call running; the cancel then stamps it, and the call
/// ends for good when the host closes it.
#[tokio::test]
async fn a_recovered_link_removed_defers_to_the_unfinished_cancel() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let (cancel_id, removed_id) = deferral_fixture(&db.pool, &fx, false).await;

    let report = recover(&db.pool).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(notice_state(&db.pool, removed_id).await.0, "completed");
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "live");
    assert!(
        meeting_cancelled_ms(&db.pool, fx.meeting_id)
            .await
            .is_none()
    );

    set_updated_ago(&db.pool, cancel_id, 7_200).await;
    let report = recover(&db.pool).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(notice_state(&db.pool, cancel_id).await.0, "completed");
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "live");
    assert!(
        meeting_cancelled_ms(&db.pool, fx.meeting_id)
            .await
            .is_some()
    );

    fx.svc()
        .end_meeting(&fx.host_caller(), fx.meeting_id)
        .await
        .unwrap();
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");
    db.finish().await;
}

/// A cancel notice that still waits for its next ordinary try holds the recovered `LinkRemoved`
/// back in the same way as a failed one.
#[tokio::test]
async fn a_recovered_link_removed_defers_to_a_pending_cancel() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let (cancel_id, removed_id) = deferral_fixture(&db.pool, &fx, false).await;
    sqlx::query(
        "UPDATE scheduled_jobs SET status = 'pending', attempts = 3, run_at = now() + interval '1 hour' \
         WHERE id = $1",
    )
    .bind(cancel_id)
    .execute(&db.pool)
    .await
    .unwrap();

    assert_eq!(recover(&db.pool).await.succeeded, 1);
    assert_eq!(notice_state(&db.pool, removed_id).await.0, "completed");
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "live");
    db.finish().await;
}

/// The same pair in the other order: the cancel stamps the live call first,
/// and the `LinkRemoved` recovered afterwards does not end it early. Without
/// a cancel notice at all, `LinkRemoved` ends the call at once.
#[tokio::test]
async fn a_recovered_cancel_first_still_lets_the_call_run_on() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let (cancel_id, removed_id) = deferral_fixture(&db.pool, &fx, true).await;

    let report = recover(&db.pool).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(notice_state(&db.pool, cancel_id).await.0, "completed");
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "live");
    assert!(
        meeting_cancelled_ms(&db.pool, fx.meeting_id)
            .await
            .is_some()
    );

    set_updated_ago(&db.pool, removed_id, 7_200).await;
    let report = recover(&db.pool).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(notice_state(&db.pool, removed_id).await.0, "completed");
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "live");

    fx.svc()
        .end_meeting(&fx.host_caller(), fx.meeting_id)
        .await
        .unwrap();
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");

    // No cancel notice anywhere: LinkRemoved ends the live call at once.
    let fx = single_fixture(&db.pool).await;
    join_live(&fx).await;
    unlink(&db.pool, fx.master_id).await;
    let removed_id = insert_notice_state(
        &db.pool,
        fx.org,
        &notice(fx.meeting_id, Some(MeetingEnd::LinkRemoved)),
        now_ms(&db.pool).await - 1_000,
        "failed",
        10,
        Some("boom"),
        7_200,
        7_200,
    )
    .await;
    let report = recover(&db.pool).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(notice_state(&db.pool, removed_id).await.0, "completed");
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");
    db.finish().await;
}

/// An `EventCancelled` that recovery will never run does not hold a
/// recovered `LinkRemoved` back: permanent-prefixed, failed at attempt 1
/// with another error, and older than the recovery span.
#[tokio::test]
async fn a_cancel_recovery_will_never_run_does_not_hold_link_removed_back() {
    let db = TestDb::new().await;
    let day = 86_400_i64;
    let cases: Vec<(i32, &str, i64)> = vec![
        (10, "permanent: never", 7_200),
        (1, "database is gone", 7_200),
        (10, "boom", 8 * day),
    ];
    for (attempts, last_error, age_secs) in cases {
        let fx = single_fixture(&db.pool).await;
        join_live(&fx).await;
        unlink(&db.pool, fx.master_id).await;
        let cancel_id = insert_notice_state(
            &db.pool,
            fx.org,
            &notice(fx.meeting_id, cancelled(None)),
            now_ms(&db.pool).await - 1_000,
            "failed",
            attempts,
            Some(last_error),
            age_secs,
            age_secs,
        )
        .await;
        let removed_id = insert_notice_state(
            &db.pool,
            fx.org,
            &notice(fx.meeting_id, Some(MeetingEnd::LinkRemoved)),
            now_ms(&db.pool).await - 1_000,
            "failed",
            10,
            Some("boom"),
            7_200,
            7_200,
        )
        .await;

        let report = recover(&db.pool).await;

        assert_eq!(
            report.succeeded, 1,
            "case attempts={attempts} error={last_error:?}"
        );
        assert_eq!(notice_state(&db.pool, removed_id).await.0, "completed");
        assert_eq!(notice_state(&db.pool, cancel_id).await.0, "failed");
        assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");
    }
    db.finish().await;
}

/// An unfinished `EventCancelled` plus a `NotStored` notice run first on an
/// idle meeting: the `NotStored` completes without writing, and the meeting
/// ends stamped once the cancel notice has also run.
#[tokio::test]
async fn a_not_stored_before_the_cancel_defers_on_an_idle_meeting() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    unlink(&db.pool, fx.master_id).await;
    let cancel_id = insert_notice_state(
        &db.pool,
        fx.org,
        &notice(fx.meeting_id, cancelled(None)),
        now_ms(&db.pool).await - 1_000,
        "failed",
        10,
        Some("boom"),
        7_200,
        7_200,
    )
    .await;
    let mut conn = db.pool.acquire().await.unwrap();
    let not_stored_id = schedule_job(
        &mut conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id: fx.org,
            kind: KIND_CALENDAR_NOTICE.to_owned(),
            run_at_ms: now_ms(&db.pool).await - 1_000,
            payload: serde_json::to_value(notice(fx.meeting_id, Some(MeetingEnd::NotStored)))
                .unwrap(),
            dedupe_key: Some(not_stored_dedupe_key(fx.meeting_id)),
        },
    )
    .await
    .unwrap();
    drop(conn);

    let report = run_due_jobs_for_org(
        &db.pool,
        &notice_registry(),
        fx.org,
        Some(KIND_CALENDAR_NOTICE),
        0,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(notice_state(&db.pool, not_stored_id).await.0, "completed");
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "idle");
    assert!(
        meeting_cancelled_ms(&db.pool, fx.meeting_id)
            .await
            .is_none()
    );

    let report = recover(&db.pool).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(notice_state(&db.pool, cancel_id).await.0, "completed");
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");
    assert!(
        meeting_cancelled_ms(&db.pool, fx.meeting_id)
            .await
            .is_some()
    );
    db.finish().await;
}

/// A notice with an invalid payload is permanent at once and recovery never
/// runs it again.
#[tokio::test]
async fn an_invalid_notice_payload_is_never_recovered() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, payload, status, run_at) \
         VALUES ($1, $2, $3, '{\"bogus\":true}'::jsonb, 'pending', now() - interval '1 second')",
    )
    .bind(id)
    .bind(fx.org)
    .bind(KIND_CALENDAR_NOTICE)
    .execute(&db.pool)
    .await
    .unwrap();

    let report = run_due_jobs_for_org(
        &db.pool,
        &notice_registry(),
        fx.org,
        Some(KIND_CALENDAR_NOTICE),
        0,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.failed, 1);
    let (status, attempts, last_error) = notice_state(&db.pool, id).await;
    assert_eq!((status.as_str(), attempts), ("failed", 1));
    assert!(
        last_error
            .as_deref()
            .unwrap_or_default()
            .starts_with("permanent: "),
        "stored error: {last_error:?}"
    );

    sqlx::query("UPDATE scheduled_jobs SET updated_at = now() - interval '2 hours' WHERE id = $1")
        .bind(id)
        .execute(&db.pool)
        .await
        .unwrap();
    let report = recover(&db.pool).await;
    assert_eq!(report.processed, 0);
    let (status, attempts, _) = notice_state(&db.pool, id).await;
    assert_eq!((status.as_str(), attempts), ("failed", 1));
    db.finish().await;
}
