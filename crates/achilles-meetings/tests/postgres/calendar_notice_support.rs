//! Shared helpers for the durable calendar notice tests: the bound
//! provisioner and registry, notice insertion, and meeting reads.

use std::sync::Arc;
use std::time::Duration;

use achilles_calendar::PgLinkedMeetingReader;
use achilles_core::meetings::{CalendarNotice, ConferenceProvisioner, KIND_CALENDAR_NOTICE};
use achilles_db::jobs::{JobRegistry, NewScheduledJob, schedule_job};
use achilles_meetings::{MeetingsConferenceProvisioner, register_calendar_notice_handler};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

pub(super) const WEB_ORIGIN: &str = "https://work.example.test";

pub(super) fn bound_provisioner(pool: &PgPool) -> Arc<dyn ConferenceProvisioner> {
    Arc::new(
        MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN)
            .with_calendar(Arc::new(PgLinkedMeetingReader::new())),
    )
}

pub(super) fn notice_registry() -> JobRegistry {
    register_calendar_notice_handler(JobRegistry::new(), Arc::new(PgLinkedMeetingReader::new()))
        .unwrap()
}

pub(super) async fn now_ms(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Inserts one notice row the way a calendar writer would (unique dedupe key).
pub(super) async fn insert_notice(
    pool: &PgPool,
    org: Uuid,
    notice: &CalendarNotice,
    run_at_ms: i64,
) {
    let mut conn = pool.acquire().await.unwrap();
    schedule_job(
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
}

pub(super) async fn participants(pool: &PgPool, meeting_id: Uuid) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT user_id FROM meeting_participants WHERE meeting_id = $1 ORDER BY user_id ASC",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

pub(super) async fn meeting_status(pool: &PgPool, meeting_id: Uuid) -> String {
    sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
        .bind(meeting_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub(super) async fn meeting_title(pool: &PgPool, meeting_id: Uuid) -> String {
    sqlx::query_scalar("SELECT title FROM meetings WHERE id = $1")
        .bind(meeting_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub(super) async fn meeting_cancelled_ms(pool: &PgPool, meeting_id: Uuid) -> Option<i64> {
    sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM cancelled_at) * 1000)::bigint \
         FROM meetings WHERE id = $1",
    )
    .bind(meeting_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Waits until a backend other than the excluded ones blocks on `holder_pid`.
pub(super) async fn wait_for_blocked(
    observer: &mut PgConnection,
    holder_pid: i32,
    exclude: &[i32],
    what: &str,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let rows: Vec<(i32, Vec<i32>)> = sqlx::query_as(
            "SELECT blocked.pid, pg_blocking_pids(blocked.pid) FROM pg_stat_activity blocked \
             WHERE blocked.datname = current_database()",
        )
        .fetch_all(&mut *observer)
        .await
        .unwrap();
        if rows
            .iter()
            .any(|(pid, blockers)| !exclude.contains(pid) && blockers.contains(&holder_pid))
        {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {what}; lock waits: {rows:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
