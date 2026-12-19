//! Real failovers in the middle of calendar writes: a backend ended by a
//! one-shot trigger (`pg_terminate_backend`) during an event save is retried
//! by the save loop, and during an occurrence conference store it still
//! yields exactly one meeting and one cleanup job.

use super::*;

/// Arms a one-shot trigger that ends the caller's backend when an
/// `calendar_events` insert runs, so the statement under test fails on a dead
/// connection for real. The guard is a sequence: its increment is not rolled
/// back with the dying transaction, so the retry runs clean.
async fn arm_event_insert_kill(pool: &PgPool, slug: &str) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE SEQUENCE kill_seq_{slug};
         CREATE FUNCTION kill_once_{slug}() RETURNS trigger AS $fn$
         BEGIN
             IF nextval('kill_seq_{slug}') = 1 THEN
                 PERFORM pg_terminate_backend(pg_backend_pid(), 5000);
             END IF;
             RETURN NEW;
         END $fn$ LANGUAGE plpgsql;
         CREATE TRIGGER kill_{slug} AFTER INSERT ON calendar_events \
         FOR EACH ROW EXECUTE FUNCTION kill_once_{slug}()"
    )))
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_save_whose_connection_is_terminated_mid_insert_retries_and_saves_once() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    arm_event_insert_kill(&db.pool, "savekill").await;

    let saved = w
        .calendar
        .create(
            &w.host,
            timed(
                "Save kill",
                None,
                None,
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        )
        .await
        .unwrap();

    let events: i64 = sqlx::query_scalar("SELECT count(*) FROM calendar_events WHERE org_id = $1")
        .bind(w.org)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        events, 1,
        "the retried save wrote the event exactly once (id {})",
        saved.id
    );
    db.finish().await;
}

#[tokio::test]
async fn a_failed_occurrence_store_then_success_gives_one_meeting_and_one_cleanup_job() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "occstorekill", &[&w.attendee]).await;
    let master = w
        .calendar
        .create(
            &w.host,
            daily_series(Some("team"), Some(team), &[w.attendee.user_id]),
        )
        .await
        .unwrap();
    arm_event_insert_kill(&db.pool, "occstorekill").await;

    let occurrence = w
        .calendar
        .add_occurrence_conference(&w.host, master.id, Some(KEY1))
        .await
        .unwrap();
    let meeting_id = meeting_id_of(&occurrence.conference).expect("own meeting linked");

    let meetings: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(w.org)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        meetings, 1,
        "the failed store and its retry provisioned exactly one meeting"
    );
    let cleanup_jobs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND dedupe_key = $3",
    )
    .bind(w.org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(achilles_core::meetings::not_stored_dedupe_key(meeting_id))
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        cleanup_jobs, 1,
        "the provision scheduled exactly one not-stored cleanup job"
    );
    db.finish().await;
}
