//! A calendar notice whose settle waits on a locked meeting row gives up after
//! one 5 s lock wait instead of hanging: on the request path the write still
//! succeeds and the durable row stays pending for the job runner, and in the
//! job runner the row is retried with one more attempt. Ordering comes from the
//! held row lock held until each answer arrives, never from a sleep.

use std::time::Duration;

use achilles_calendar::UpdateEvent;
use achilles_core::meetings::{CalendarNotice, KIND_CALENDAR_NOTICE};
use achilles_db::jobs::run_due_jobs_for_org;
use sqlx::PgPool;
use uuid::Uuid;

use super::calendar_notice_support::{insert_notice, meeting_title, notice_registry, now_ms};
use super::cancel_live::single_fixture;
use crate::pg::TestDb;

/// Holds the meeting row lock from the test until the returned transaction commits.
async fn lock_meeting_row(
    pool: &PgPool,
    meeting_id: Uuid,
) -> sqlx::Transaction<'_, sqlx::Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(meeting_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx
}

/// `(status, attempts)` of the newest notice row for this meeting.
async fn notice_row(pool: &PgPool, org: Uuid, meeting_id: Uuid) -> (String, i32) {
    sqlx::query_as(
        "SELECT status, attempts FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND payload ->> 'meetingId' = $3 \
         ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(meeting_id.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn event_title(pool: &PgPool, event_id: Uuid) -> String {
    sqlx::query_scalar("SELECT title FROM calendar_events WHERE id = $1")
        .bind(event_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The request path: a title edit commits, its immediate notice try times out
/// on the locked meeting row, and the durable row delivers the rename later.
#[tokio::test]
async fn request_notice_try_times_out_and_the_job_runner_delivers() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let old_title = meeting_title(&db.pool, fx.meeting_id).await;
    let mut failures: Vec<String> = Vec::new();

    let blocker = lock_meeting_row(&db.pool, fx.meeting_id).await;
    let update = fx.calendar.update(
        &fx.calendar_caller,
        fx.master_id,
        UpdateEvent {
            title: Some(Some("Renamed by owner".to_owned())),
            ..Default::default()
        },
    );
    match tokio::time::timeout(Duration::from_secs(20), update).await {
        Ok(Ok(ev)) => {
            if ev.title != "Renamed by owner" {
                failures.push(format!("request path: answered title {:?}", ev.title));
            }
        }
        Ok(Err(err)) => failures.push(format!("request path: update failed: {err:?}")),
        Err(_elapsed) => {
            failures.push("request path: update hung past 20s on the locked meeting".to_owned())
        }
    }
    if event_title(&db.pool, fx.master_id).await != "Renamed by owner" {
        failures.push("request path: event title was not saved".to_owned());
    }
    if meeting_title(&db.pool, fx.meeting_id).await != old_title {
        failures.push("request path: meeting title changed while its row was locked".to_owned());
    }
    let (status, _attempts) = notice_row(&db.pool, fx.org, fx.meeting_id).await;
    if status != "pending" {
        failures.push(format!(
            "request path: notice row is {status} after the timed-out try (expected pending)"
        ));
    }

    blocker.commit().await.unwrap();

    // The retry is due a few seconds out; advancing past it claims the same row.
    let report = run_due_jobs_for_org(
        &db.pool,
        &notice_registry(),
        fx.org,
        Some(KIND_CALENDAR_NOTICE),
        3_600,
        10,
    )
    .await
    .unwrap();
    if report.succeeded != 1 {
        failures.push(format!(
            "request path: job run succeeded {} (expected 1)",
            report.succeeded
        ));
    }
    if meeting_title(&db.pool, fx.meeting_id).await != "Renamed by owner" {
        failures.push("request path: meeting title did not follow the event".to_owned());
    }
    let (status, _attempts) = notice_row(&db.pool, fx.org, fx.meeting_id).await;
    if status != "completed" {
        failures.push(format!(
            "request path: notice row is {status} after delivery (expected completed)"
        ));
    }

    db.finish().await;
    assert!(
        failures.is_empty(),
        "notice lock-wait failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}

/// The job path: a due notice that meets the locked meeting row is retried
/// with one more attempt, then delivers once the lock is released.
#[tokio::test]
async fn job_notice_lock_wait_is_retried_not_lost() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let old_title = meeting_title(&db.pool, fx.meeting_id).await;
    sqlx::query("UPDATE calendar_events SET title = 'Renamed in calendar' WHERE id = $1")
        .bind(fx.master_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let notice = CalendarNotice {
        meeting_id: fx.meeting_id,
        ended: None,
    };
    insert_notice(&db.pool, fx.org, &notice, now_ms(&db.pool).await - 1_000).await;
    let mut failures: Vec<String> = Vec::new();

    let blocker = lock_meeting_row(&db.pool, fx.meeting_id).await;
    let registry = notice_registry();
    let run = run_due_jobs_for_org(
        &db.pool,
        &registry,
        fx.org,
        Some(KIND_CALENDAR_NOTICE),
        0,
        10,
    );
    match tokio::time::timeout(Duration::from_secs(30), run).await {
        Ok(Ok(report)) => {
            if report.retried != 1 || report.succeeded != 0 {
                failures.push(format!(
                    "job path: first run retried {} succeeded {} (expected 1 and 0)",
                    report.retried, report.succeeded
                ));
            }
        }
        Ok(Err(err)) => failures.push(format!("job path: first run failed: {err}")),
        Err(_elapsed) => failures.push("job path: first run hung past 30s".to_owned()),
    }
    let (status, attempts) = notice_row(&db.pool, fx.org, fx.meeting_id).await;
    if status != "pending" || attempts != 1 {
        failures.push(format!(
            "job path: notice row is {status} with {attempts} attempts (expected pending with 1)"
        ));
    }
    if meeting_title(&db.pool, fx.meeting_id).await != old_title {
        failures.push("job path: meeting title changed while its row was locked".to_owned());
    }

    blocker.commit().await.unwrap();

    let report = run_due_jobs_for_org(
        &db.pool,
        &notice_registry(),
        fx.org,
        Some(KIND_CALENDAR_NOTICE),
        3_600,
        10,
    )
    .await
    .unwrap();
    if report.succeeded != 1 {
        failures.push(format!(
            "job path: second run succeeded {} (expected 1)",
            report.succeeded
        ));
    }
    if meeting_title(&db.pool, fx.meeting_id).await != "Renamed in calendar" {
        failures.push("job path: meeting title did not follow the event".to_owned());
    }
    let (status, _attempts) = notice_row(&db.pool, fx.org, fx.meeting_id).await;
    if status != "completed" {
        failures.push(format!(
            "job path: notice row is {status} after delivery (expected completed)"
        ));
    }

    db.finish().await;
    assert!(
        failures.is_empty(),
        "notice lock-wait failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}
