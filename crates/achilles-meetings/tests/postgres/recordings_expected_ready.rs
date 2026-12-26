//! PostgreSQL tests for `expectedReadyAt` in the list of recordings.

use achilles_meetings::{MeetingRecording, RecordingStatus};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::composing_recording;
use crate::recordings_consent_support::{host, recording_service};
use crate::recordings_support::{RecordingFixture, setup_live_meeting};

async fn listed(pool: &PgPool, fix: &RecordingFixture, id: Uuid) -> MeetingRecording {
    let host = host(pool, fix).await;
    let page = recording_service(pool)
        .list(&host.caller, fix.meeting_id, None, None)
        .await
        .unwrap();
    page.data.into_iter().find(|r| r.id == id).unwrap()
}

/// Seconds from the database's clock to the expected time.
async fn seconds_to(pool: &PgPool, at: &str) -> f64 {
    sqlx::query_scalar("SELECT extract(epoch FROM ($1::timestamptz - now()))::float8")
        .bind(at)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn run(pool: &PgPool, sql: &'static str, id: Uuid) {
    let done = sqlx::query(sql).bind(id).execute(pool).await.unwrap();
    assert_eq!(done.rows_affected(), 1, "{sql}");
}

#[tokio::test]
async fn a_composing_recording_says_when_its_file_is_expected() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let id = composing_recording(&db.pool, &fix).await;
    run(
        &db.pool,
        "UPDATE meeting_recordings SET duration_seconds = 1500 WHERE id = $1",
        id,
    )
    .await;

    // Just queued: no worker need have been heard from yet.
    let row = listed(&db.pool, &fix, id).await;
    assert_eq!(row.status, RecordingStatus::Composing);
    let at = row.expected_ready_at.unwrap();
    let seconds = seconds_to(&db.pool, &at).await;
    assert!((1490.0..=1500.0).contains(&seconds), "{seconds}");

    // A run that is 10 minutes into the recording has 15 minutes left.
    run(
        &db.pool,
        "UPDATE meeting_recording_jobs \
         SET status = 'running', owner = 'composer-1', progress_ms = 600000, \
             lease_until = now() + interval '2 minutes', updated_at = now() \
         WHERE recording_id = $1 AND kind = 'compose'",
        id,
    )
    .await;
    let at = listed(&db.pool, &fix, id).await.expected_ready_at.unwrap();
    let seconds = seconds_to(&db.pool, &at).await;
    assert!((890.0..=900.0).contains(&seconds), "{seconds}");

    // The worker has not renewed for more than 5 minutes.
    run(
        &db.pool,
        "UPDATE meeting_recording_jobs \
         SET created_at = now() - interval '1 hour', updated_at = now() - interval '6 minutes' \
         WHERE recording_id = $1 AND kind = 'compose'",
        id,
    )
    .await;
    assert_eq!(listed(&db.pool, &fix, id).await.expected_ready_at, None);
}

#[tokio::test]
async fn a_job_past_its_deadline_is_not_waited_for() {
    let db = TestDb::new().await;
    let mut ids = Vec::new();
    for _ in 0..2 {
        let fix = setup_live_meeting(&db.pool, false).await;
        let id = composing_recording(&db.pool, &fix).await;
        run(
            &db.pool,
            "UPDATE meeting_recordings SET duration_seconds = 1500 WHERE id = $1",
            id,
        )
        .await;
        ids.push((fix, id));
    }
    let (_, first) = &ids[0];
    let (fix, second) = &ids[1];
    let wait = async || {
        let at = listed(&db.pool, fix, *second).await.expected_ready_at;
        seconds_to(&db.pool, &at.unwrap()).await
    };
    let seconds = wait().await;
    assert!((2_990.0..=3_000.0).contains(&seconds), "{seconds}");

    // No worker takes the first one any more.
    run(
        &db.pool,
        "UPDATE meeting_recording_jobs SET deadline_at = now() - interval '1 second' \
         WHERE recording_id = $1 AND kind = 'compose'",
        *first,
    )
    .await;
    let seconds = wait().await;
    assert!((1_490.0..=1_500.0).contains(&seconds), "{seconds}");
}
