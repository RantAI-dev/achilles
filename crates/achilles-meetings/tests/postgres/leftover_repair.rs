//! PostgreSQL tests for the startup leftover-meeting repair pass (`leftover_repair.rs`):
//! batching, failing halfway and retrying, stopping on shutdown, live/idle handling,
//! concurrent passes, and skipping in-flight `NotStored` provisions.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_calendar::PgLinkedMeetingReader;
use achilles_core::meetings::{
    BoxFuture, CalendarNotice, ConferenceError, KIND_CALENDAR_NOTICE, LeftoverMeeting,
    LeftoverMeetingFinder, LinkedMeeting, LinkedMeetingReader, MeetingEnd, not_stored_dedupe_key,
};
use achilles_db::jobs::{
    JobRegistry, NewScheduledJob, recover_failed_jobs, run_due_jobs_for_org, schedule_job,
};
use achilles_meetings::{
    CreateMeetingInput, EndReason, MediaPlane, MeetingError, MeetingService, MeetingStatus,
    register_calendar_notice_handler, repair_leftover_meetings_with_batch,
    run_leftover_repair_every,
};
use sqlx::{PgConnection, PgPool, Row};
use tokio::sync::{Barrier, Notify, watch};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

struct PgTestFinder {
    pool: PgPool,
}

impl LeftoverMeetingFinder for PgTestFinder {
    fn find_batch<'a>(
        &'a self,
        after: Option<(Uuid, Uuid)>,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<LeftoverMeeting>, ConferenceError>> {
        Box::pin(async move {
            let rows = match after {
                None => {
                    sqlx::query(
                        "SELECT m.org_id, m.id, m.calendar_event_id \
                         FROM meetings m \
                         WHERE m.calendar_event_id IS NOT NULL \
                           AND m.org_id IS NOT NULL \
                           AND m.kind = 'scheduled' \
                           AND m.status <> 'ended' \
                           AND m.cancelled_at IS NULL \
                           AND NOT EXISTS ( \
                               SELECT 1 FROM calendar_events e \
                               WHERE e.org_id = m.org_id AND e.id = m.calendar_event_id \
                           ) \
                         ORDER BY m.org_id ASC, m.calendar_event_id ASC \
                         LIMIT $1",
                    )
                    .bind(limit)
                    .fetch_all(&self.pool)
                    .await
                }
                Some((after_org, after_event)) => {
                    sqlx::query(
                        "SELECT m.org_id, m.id, m.calendar_event_id \
                         FROM meetings m \
                         WHERE m.calendar_event_id IS NOT NULL \
                           AND m.org_id IS NOT NULL \
                           AND m.kind = 'scheduled' \
                           AND m.status <> 'ended' \
                           AND m.cancelled_at IS NULL \
                           AND (m.org_id, m.calendar_event_id) > ($1, $2) \
                           AND NOT EXISTS ( \
                               SELECT 1 FROM calendar_events e \
                               WHERE e.org_id = m.org_id AND e.id = m.calendar_event_id \
                           ) \
                         ORDER BY m.org_id ASC, m.calendar_event_id ASC \
                         LIMIT $3",
                    )
                    .bind(after_org)
                    .bind(after_event)
                    .bind(limit)
                    .fetch_all(&self.pool)
                    .await
                }
            }
            .map_err(|err| ConferenceError::Internal {
                retry: achilles_db::retry_class(&err),
                message: err.to_string(),
            })?;

            Ok(rows
                .into_iter()
                .map(|r| LeftoverMeeting {
                    org_id: r.get("org_id"),
                    meeting_id: r.get("id"),
                    calendar_event_id: r.get("calendar_event_id"),
                })
                .collect())
        })
    }
}

struct FlakyFinder {
    inner: PgTestFinder,
    fail_first: AtomicUsize,
}

impl LeftoverMeetingFinder for FlakyFinder {
    fn find_batch<'a>(
        &'a self,
        after: Option<(Uuid, Uuid)>,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<LeftoverMeeting>, ConferenceError>> {
        Box::pin(async move {
            if self.fail_first.fetch_sub(1, Ordering::SeqCst) > 0 {
                return Err(ConferenceError::Internal {
                    message: "transient listing fault".to_owned(),
                    retry: achilles_core::error::RetryClass::Refused,
                });
            }
            self.inner.find_batch(after, limit).await
        })
    }
}

async fn insert_scheduled_meeting_with_event_id(
    pool: &PgPool,
    org_id: Uuid,
    host_id: Uuid,
    attendee_id: Uuid,
    calendar_event_id: Uuid,
    title: &str,
) -> Uuid {
    let svc = make_service(
        pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let host_c = caller(org_id, host_id, OrgRole::Member);
    let detail = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: title.to_owned(),
                participant_ids: vec![attendee_id.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let meeting_id = detail.meeting.id;
    sqlx::query("UPDATE meetings SET calendar_event_id = $2 WHERE id = $1")
        .bind(meeting_id)
        .bind(calendar_event_id)
        .execute(pool)
        .await
        .unwrap();
    // Clear creation status frame so tests can count only repair-emitted frames.
    sqlx::query("DELETE FROM outbox_events WHERE aggregate_id = $1")
        .bind(meeting_id)
        .execute(pool)
        .await
        .unwrap();
    meeting_id
}

async fn insert_standing_event(pool: &PgPool, org_id: Uuid, organizer_id: Uuid) -> Uuid {
    let event_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO calendar_events ( \
             id, org_id, organizer_id, layer, kind, show_as, visibility, title, is_all_day, \
             start_local, time_zone, duration_minutes, start_at, end_at, sort_at \
         ) VALUES ( \
             $1, $2, $3, 'personal', 'event', 'busy', 'default', 'Standing', false, \
             '2037-05-01 10:00:00', 'UTC', 60, '2037-05-01T10:00:00Z', '2037-05-01T11:00:00Z', '2037-05-01T10:00:00Z' \
         )",
    )
    .bind(event_id)
    .bind(org_id)
    .bind(organizer_id)
    .execute(pool)
    .await
    .unwrap();
    event_id
}

#[tokio::test]
async fn repair_batches_end_idle_stamp_live_skip_not_stored_and_second_start_is_noop() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let att = insert_member(&db.pool, org, "Att", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    // 3 idle leftover meetings (tests batch_limit = 2 pagination across batches).
    let mut idle_ids = Vec::new();
    for i in 0..3 {
        let mid = insert_scheduled_meeting_with_event_id(
            &db.pool,
            org,
            host,
            att,
            Uuid::now_v7(),
            &format!("Leftover {i}"),
        )
        .await;
        idle_ids.push(mid);
    }

    // 1 live leftover meeting.
    let live_id = insert_scheduled_meeting_with_event_id(
        &db.pool,
        org,
        host,
        att,
        Uuid::now_v7(),
        "Live Leftover",
    )
    .await;
    svc.join_meeting(&host_c, live_id).await.unwrap();
    sqlx::query("DELETE FROM outbox_events WHERE aggregate_id = $1")
        .bind(live_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // 1 meeting with a pending NotStored notice (in-flight occurrence provision).
    let in_flight_id = insert_scheduled_meeting_with_event_id(
        &db.pool,
        org,
        host,
        att,
        Uuid::now_v7(),
        "In-Flight Provision",
    )
    .await;
    let mut conn = db.pool.acquire().await.unwrap();
    let payload = serde_json::to_value(achilles_core::meetings::CalendarNotice {
        meeting_id: in_flight_id,
        ended: Some(MeetingEnd::NotStored),
    })
    .unwrap();
    schedule_job(
        &mut conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id: org,
            kind: KIND_CALENDAR_NOTICE.to_owned(),
            run_at_ms: 4_000_000_000_000,
            payload,
            dedupe_key: Some(not_stored_dedupe_key(in_flight_id)),
        },
    )
    .await
    .unwrap();
    drop(conn);

    // 1 standing scheduled meeting, 1 instant meeting.
    let standing_event = insert_standing_event(&db.pool, org, host).await;
    let standing_id = insert_scheduled_meeting_with_event_id(
        &db.pool,
        org,
        host,
        att,
        standing_event,
        "Standing",
    )
    .await;
    let instant_id = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Instant".to_owned(),
                participant_ids: vec![att.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id;

    let finder = PgTestFinder {
        pool: db.pool.clone(),
    };
    let reader = PgLinkedMeetingReader::new();
    let report = repair_leftover_meetings_with_batch(&db.pool, &finder, &reader, 2, None)
        .await
        .unwrap();
    assert!(report.failed.is_empty());
    assert_eq!(report.repaired, 4);

    for mid in &idle_ids {
        let got = svc.get_meeting(&host_c, *mid).await.unwrap();
        assert_eq!(got.meeting.status, MeetingStatus::Ended);
        assert_eq!(got.meeting.end_reason, Some(EndReason::EventCancelled));
        let err = svc.join_meeting(&host_c, *mid).await.unwrap_err();
        assert!(matches!(err, MeetingError::MeetingEnded), "{err:?}");
        let outbox_count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM outbox_events \
             WHERE aggregate_id = $1 AND event_type = 'meeting.status_changed'",
        )
        .bind(mid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(outbox_count, 2, "one frame per participant");
    }

    // Live meeting stays live with cancelled_at stamped, then ends for good on close.
    let live_row = sqlx::query(
        "SELECT status, cancelled_at IS NOT NULL AS stamped, ended_at IS NULL AS open \
         FROM meetings WHERE id = $1",
    )
    .bind(live_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(live_row.get::<String, _>("status"), "live");
    assert!(live_row.get::<bool, _>("stamped"));
    assert!(live_row.get::<bool, _>("open"));
    svc.end_meeting(&host_c, live_id).await.unwrap();
    let closed = svc.get_meeting(&host_c, live_id).await.unwrap();
    assert_eq!(closed.meeting.status, MeetingStatus::Ended);

    // Untouched rows: in-flight NotStored, standing meeting, instant meeting.
    for untouched in [in_flight_id, standing_id, instant_id] {
        let got = svc.get_meeting(&host_c, untouched).await.unwrap();
        assert_eq!(got.meeting.status, MeetingStatus::Idle);
        assert_eq!(got.meeting.end_reason, None);
        let cancelled: Option<String> =
            sqlx::query_scalar("SELECT cancelled_at::text FROM meetings WHERE id = $1")
                .bind(untouched)
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert!(cancelled.is_none());
    }

    // Snapshot updated_at and outbox count, then run a second pass: nothing changes.
    let stamps_before: Vec<(Uuid, Option<String>, Option<String>, String)> = sqlx::query_as(
        "SELECT id, ended_at::text, cancelled_at::text, updated_at::text \
         FROM meetings ORDER BY id ASC",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    let outbox_before: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(&db.pool)
        .await
        .unwrap();

    let report2 = repair_leftover_meetings_with_batch(&db.pool, &finder, &reader, 2, None)
        .await
        .unwrap();
    assert_eq!(report2.repaired, 0);
    assert!(report2.failed.is_empty());

    let stamps_after: Vec<(Uuid, Option<String>, Option<String>, String)> = sqlx::query_as(
        "SELECT id, ended_at::text, cancelled_at::text, updated_at::text \
         FROM meetings ORDER BY id ASC",
    )
    .fetch_all(&db.pool)
    .await
    .unwrap();
    let outbox_after: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(stamps_before, stamps_after);
    assert_eq!(outbox_before, outbox_after);

    db.finish().await;
}

#[tokio::test]
async fn pass_failing_halfway_commits_others_and_retries_until_complete() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let att = insert_member(&db.pool, org, "Att", OrgRole::Member).await;

    let ev1 = Uuid::from_u128(1);
    let ev2 = Uuid::from_u128(2);
    let ev3 = Uuid::from_u128(3);
    let m1 = insert_scheduled_meeting_with_event_id(&db.pool, org, host, att, ev1, "M1").await;
    let m2 = insert_scheduled_meeting_with_event_id(&db.pool, org, host, att, ev2, "M2").await;
    let m3 = insert_scheduled_meeting_with_event_id(&db.pool, org, host, att, ev3, "M3").await;

    // Hold FOR UPDATE on m2 so pass 1 fails on m2 (5 s lock timeout) while m1 and m3 commit.
    let mut hold_tx = db.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(m2)
        .fetch_one(&mut *hold_tx)
        .await
        .unwrap();

    let finder = Arc::new(PgTestFinder {
        pool: db.pool.clone(),
    });
    let reader: Arc<dyn achilles_core::meetings::LinkedMeetingReader<PgConnection>> =
        Arc::new(PgLinkedMeetingReader::new());
    let report =
        repair_leftover_meetings_with_batch(&db.pool, finder.as_ref(), reader.as_ref(), 2, None)
            .await
            .unwrap();
    assert_eq!(report.repaired, 2);
    assert_eq!(report.failed, vec![m2]);

    // m1 and m3 are already ended; m2 is still idle.
    for (id, want_status) in [(m1, "ended"), (m2, "idle"), (m3, "ended")] {
        let status: String = sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
            .bind(id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(status, want_status);
    }

    hold_tx.rollback().await.unwrap();

    // Retry pass (with a transient listing failure first) finishes m2 and exits.
    let flaky = Arc::new(FlakyFinder {
        inner: PgTestFinder {
            pool: db.pool.clone(),
        },
        fail_first: AtomicUsize::new(1),
    });
    let wake = Arc::new(Notify::new());
    let (_tx, rx) = watch::channel(false);
    run_leftover_repair_every(
        db.pool.clone(),
        flaky,
        reader,
        Some(Arc::clone(&wake)),
        Duration::from_millis(20),
        2,
        rx,
    )
    .await;

    let m2_status: String = sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
        .bind(m2)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(m2_status, "ended");

    db.finish().await;
}

#[tokio::test]
async fn concurrent_repair_passes_end_each_meeting_once() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let att = insert_member(&db.pool, org, "Att", OrgRole::Member).await;

    let mut mids = Vec::new();
    for i in 0..4 {
        mids.push(
            insert_scheduled_meeting_with_event_id(
                &db.pool,
                org,
                host,
                att,
                Uuid::now_v7(),
                &format!("Race {i}"),
            )
            .await,
        );
    }

    let barrier = Arc::new(Barrier::new(2));
    let mut handles = Vec::new();
    for _ in 0..2 {
        let b = Arc::clone(&barrier);
        let pool = db.pool.clone();
        handles.push(tokio::spawn(async move {
            let finder = PgTestFinder { pool: pool.clone() };
            let reader = PgLinkedMeetingReader::new();
            b.wait().await;
            let report = repair_leftover_meetings_with_batch(&pool, &finder, &reader, 50, None)
                .await
                .unwrap();
            assert!(report.failed.is_empty());
            report.repaired
        }));
    }
    let mut total_repaired = 0;
    for h in handles {
        total_repaired += h.await.unwrap();
    }
    assert_eq!(total_repaired, mids.len());

    for mid in mids {
        let status: String = sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
            .bind(mid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(status, "ended");
        let frames: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM outbox_events \
             WHERE aggregate_id = $1 AND event_type = 'meeting.status_changed'",
        )
        .bind(mid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(frames, 2, "must emit exactly once per participant");
    }

    db.finish().await;
}

#[tokio::test]
async fn run_leftover_repair_stops_promptly_on_shutdown() {
    let db = TestDb::new().await;
    let flaky = Arc::new(FlakyFinder {
        inner: PgTestFinder {
            pool: db.pool.clone(),
        },
        fail_first: AtomicUsize::new(100),
    });
    let reader: Arc<dyn achilles_core::meetings::LinkedMeetingReader<PgConnection>> =
        Arc::new(PgLinkedMeetingReader::new());
    let (tx, rx) = watch::channel(false);

    let handle = tokio::spawn(run_leftover_repair_every(
        db.pool.clone(),
        flaky,
        reader,
        None,
        Duration::from_secs(30),
        50,
        rx,
    ));
    tokio::time::sleep(Duration::from_millis(50)).await;
    tx.send(true).unwrap();

    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("repair task stops on shutdown without waiting 30 s")
        .unwrap();

    db.finish().await;
}

/// Inserts the calendar event row naming `meeting_id`, so the meeting starts linked.
#[tokio::test]
async fn run_leftover_repair_stops_promptly_while_it_waits_for_a_locked_meeting() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let attendee = insert_member(&db.pool, org, "Att", OrgRole::Member).await;
    let meeting_id = insert_scheduled_meeting_with_event_id(
        &db.pool,
        org,
        host,
        attendee,
        Uuid::now_v7(),
        "Locked",
    )
    .await;

    let mut hold_tx = db.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(meeting_id)
        .execute(&mut *hold_tx)
        .await
        .unwrap();

    let finder = Arc::new(PgTestFinder {
        pool: db.pool.clone(),
    });
    let reader: Arc<dyn LinkedMeetingReader<PgConnection>> = Arc::new(PgLinkedMeetingReader::new());
    let (tx, rx) = watch::channel(false);
    let handle = tokio::spawn(run_leftover_repair_every(
        db.pool.clone(),
        finder,
        reader,
        None,
        Duration::from_secs(30),
        50,
        rx,
    ));
    wait_for_lock_waiter(&db.pool).await;
    tx.send(true).unwrap();

    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("repair task stops on shutdown without waiting out the 5 s lock timeout")
        .unwrap();

    hold_tx.rollback().await.unwrap();
    assert_eq!(
        meeting_status_stamp(&db.pool, meeting_id).await,
        ("idle".to_owned(), false),
        "the interrupted repair is rolled back"
    );
    db.finish().await;
}

/// Returns once a backend of this database waits for a lock. Fails after 4 s, before the
/// repair's own 5 s lock timeout can end the wait.
async fn wait_for_lock_waiter(pool: &PgPool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    loop {
        let is_waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock')",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if is_waiting {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the repair never waited for the locked meeting"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn insert_linking_event(
    pool: &PgPool,
    org_id: Uuid,
    organizer_id: Uuid,
    event_id: Uuid,
    meeting_id: Uuid,
) {
    let conf = serde_json::json!({
        "provider": "achilles",
        "meetingId": meeting_id.to_string(),
        "joinUrl": format!("https://work.example.test/meetings/{meeting_id}"),
    });
    sqlx::query(
        "INSERT INTO calendar_events ( \
             id, org_id, organizer_id, layer, kind, show_as, visibility, title, conference, \
             is_all_day, start_local, time_zone, duration_minutes, start_at, end_at, sort_at \
         ) VALUES ( \
             $1, $2, $3, 'personal', 'event', 'busy', 'default', 'Linked', $4, false, \
             '2037-05-01 10:00:00', 'UTC', 60, '2037-05-01T10:00:00Z', \
             '2037-05-01T11:00:00Z', '2037-05-01T10:00:00Z' \
         )",
    )
    .bind(event_id)
    .bind(org_id)
    .bind(organizer_id)
    .bind(&conf)
    .execute(pool)
    .await
    .unwrap();
}

/// A live scheduled meeting linked to an event that still stands. Returns the
/// service, the meeting id and the event id.
async fn live_linked_meeting(
    pool: &PgPool,
    org: Uuid,
    host: Uuid,
    att: Uuid,
) -> (MeetingService, Uuid, Uuid) {
    let svc = make_service(
        pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let event_id = Uuid::now_v7();
    let meeting_id =
        insert_scheduled_meeting_with_event_id(pool, org, host, att, event_id, "Live Linked").await;
    insert_linking_event(pool, org, host, event_id, meeting_id).await;
    svc.join_meeting(&caller(org, host, OrgRole::Member), meeting_id)
        .await
        .unwrap();
    sqlx::query("DELETE FROM outbox_events WHERE aggregate_id = $1")
        .bind(meeting_id)
        .execute(pool)
        .await
        .unwrap();
    (svc, meeting_id, event_id)
}

/// Schedules one `LinkRemoved` notice for `meeting_id` and returns its job id.
async fn schedule_link_removed(pool: &PgPool, org: Uuid, meeting_id: Uuid) -> Uuid {
    let now_ms: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(pool)
        .await
        .unwrap();
    let mut conn = pool.acquire().await.unwrap();
    schedule_job(
        &mut conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id: org,
            kind: KIND_CALENDAR_NOTICE.to_owned(),
            run_at_ms: now_ms - 1_000,
            payload: serde_json::to_value(CalendarNotice {
                meeting_id,
                ended: Some(MeetingEnd::LinkRemoved),
            })
            .unwrap(),
            dedupe_key: Some(format!("{meeting_id}:{}", Uuid::now_v7())),
        },
    )
    .await
    .unwrap()
}

/// `(status, cancelled_at is set)` of one meeting.
async fn meeting_status_stamp(pool: &PgPool, meeting_id: Uuid) -> (String, bool) {
    let row = sqlx::query(
        "SELECT status, cancelled_at IS NOT NULL AS stamped FROM meetings WHERE id = $1",
    )
    .bind(meeting_id)
    .fetch_one(pool)
    .await
    .unwrap();
    (row.get("status"), row.get("stamped"))
}

fn notice_registry() -> JobRegistry {
    register_calendar_notice_handler(JobRegistry::new(), Arc::new(PgLinkedMeetingReader::new()))
        .unwrap()
}

/// A live meeting whose `LinkRemoved` notice is still pending must be left to
/// that notice: the pass's `EventCancelled` stamp would make the notice do
/// nothing, and the call that should end at once would run on.
#[tokio::test]
async fn pass_leaves_live_meeting_to_its_pending_link_removed_notice() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let att = insert_member(&db.pool, org, "Att", OrgRole::Member).await;
    let (_svc, meeting_id, event_id) = live_linked_meeting(&db.pool, org, host, att).await;

    let job_id = schedule_link_removed(&db.pool, org, meeting_id).await;
    sqlx::query("DELETE FROM calendar_events WHERE org_id = $1 AND id = $2")
        .bind(org)
        .bind(event_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let finder = PgTestFinder {
        pool: db.pool.clone(),
    };
    let reader = PgLinkedMeetingReader::new();
    let report = repair_leftover_meetings_with_batch(&db.pool, &finder, &reader, 50, None)
        .await
        .unwrap();
    assert!(report.failed.is_empty());
    assert_eq!(
        report.repaired, 0,
        "pass must leave the meeting to its notice"
    );
    assert_eq!(
        meeting_status_stamp(&db.pool, meeting_id).await,
        ("live".to_owned(), false),
        "live meeting stays live and unstamped after the pass"
    );

    // The pending notice then runs and ends the call at once.
    let run = run_due_jobs_for_org(
        &db.pool,
        &notice_registry(),
        org,
        Some(KIND_CALENDAR_NOTICE),
        0,
        10,
    )
    .await
    .unwrap();
    assert_eq!(run.succeeded, 1);
    let job_status: String = sqlx::query_scalar("SELECT status FROM scheduled_jobs WHERE id = $1")
        .bind(job_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(job_status, "completed");
    assert_eq!(
        meeting_status_stamp(&db.pool, meeting_id).await.0,
        "ended",
        "the notice ends the meeting"
    );

    db.finish().await;
}

/// The same with a `LinkRemoved` notice that exhausted its tries and that
/// recovery will still run: the pass leaves the meeting to it, and the
/// recovery run ends the call at once.
#[tokio::test]
async fn pass_leaves_live_meeting_to_its_failed_recoverable_link_removed_notice() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let att = insert_member(&db.pool, org, "Att", OrgRole::Member).await;
    let (_svc, meeting_id, event_id) = live_linked_meeting(&db.pool, org, host, att).await;

    let job_id = schedule_link_removed(&db.pool, org, meeting_id).await;
    // Exhausted and recoverable, and long due for recovery: failed ten times
    // with an ordinary error, created and last failed two hours ago.
    sqlx::query(
        "UPDATE scheduled_jobs SET status = 'failed', attempts = 10, last_error = 'boom', \
                created_at = now() - interval '2 hours', \
                updated_at = now() - interval '2 hours' \
         WHERE id = $1",
    )
    .bind(job_id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("DELETE FROM calendar_events WHERE org_id = $1 AND id = $2")
        .bind(org)
        .bind(event_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let finder = PgTestFinder {
        pool: db.pool.clone(),
    };
    let reader = PgLinkedMeetingReader::new();
    let report = repair_leftover_meetings_with_batch(&db.pool, &finder, &reader, 50, None)
        .await
        .unwrap();
    assert!(report.failed.is_empty());
    assert_eq!(
        report.repaired, 0,
        "pass must leave the meeting to its notice"
    );
    assert_eq!(
        meeting_status_stamp(&db.pool, meeting_id).await,
        ("live".to_owned(), false),
        "live meeting stays live and unstamped after the pass"
    );

    // Recovery runs the failed notice again, and it ends the call at once.
    let (_tx, rx) = watch::channel(false);
    let recovered = recover_failed_jobs(&db.pool, &notice_registry(), &rx)
        .await
        .unwrap();
    assert_eq!(recovered.succeeded, 1);
    let job_status: String = sqlx::query_scalar("SELECT status FROM scheduled_jobs WHERE id = $1")
        .bind(job_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(job_status, "completed");
    assert_eq!(
        meeting_status_stamp(&db.pool, meeting_id).await.0,
        "ended",
        "the recovered notice ends the meeting"
    );

    db.finish().await;
}

/// Holds both passes after `pre_row` and before `settle_on` takes `FOR UPDATE`,
/// so both see the meeting idle before either commits.
struct OverlapAtFirstCalendarRead {
    inner: PgLinkedMeetingReader,
    barrier: Arc<Barrier>,
    waited: AtomicBool,
}

impl LinkedMeetingReader<PgConnection> for OverlapAtFirstCalendarRead {
    fn linked<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        calendar_event_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<Option<LinkedMeeting>, ConferenceError>> {
        Box::pin(async move {
            if !self.waited.swap(true, Ordering::SeqCst) {
                self.barrier.wait().await;
            }
            self.inner
                .linked(conn, org_id, calendar_event_id, meeting_id)
                .await
        })
    }
}

/// Two overlapping passes on the same leftover meeting must count one repair
/// total, not one per pass.
#[tokio::test]
async fn overlapping_passes_count_each_repaired_meeting_once() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let att = insert_member(&db.pool, org, "Att", OrgRole::Member).await;
    let _mid =
        insert_scheduled_meeting_with_event_id(&db.pool, org, host, att, Uuid::now_v7(), "Overlap")
            .await;

    let barrier = Arc::new(Barrier::new(2));
    let mut handles = Vec::new();
    for _ in 0..2 {
        let b = Arc::clone(&barrier);
        let pool = db.pool.clone();
        handles.push(tokio::spawn(async move {
            let finder = PgTestFinder { pool: pool.clone() };
            let reader = OverlapAtFirstCalendarRead {
                inner: PgLinkedMeetingReader::new(),
                barrier: b,
                waited: AtomicBool::new(false),
            };
            let report = repair_leftover_meetings_with_batch(&pool, &finder, &reader, 50, None)
                .await
                .unwrap();
            assert!(report.failed.is_empty());
            report.repaired
        }));
    }

    let mut total_repaired = 0;
    for h in handles {
        total_repaired += h.await.unwrap();
    }
    assert_eq!(total_repaired, 1, "one repair must be counted once");

    db.finish().await;
}
