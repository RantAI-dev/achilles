//! Part 1 of the durable calendar notice: the meetings settle (`settle_on` through
//! the job handler and bound `deliver`/`sync_roster`), the `NotStored` provision
//! notice, and the lock ordering against calendar changes and deactivation. Each
//! test inserts its notice row with `schedule_job` and runs it with the org runner,
//! standing in for the calendar writers of part 2. Concurrent steps are ordered
//! with row locks and `pg_blocking_pids` polling, never sleeps-for-ordering.

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{MembershipHook, OrgRole};
use achilles_calendar::PgLinkedMeetingReader;
use achilles_core::meetings::{
    CalendarNotice, ConferenceProvisioner, KIND_CALENDAR_NOTICE, MeetingEnd,
    ProvisionConferenceRequest, not_stored_dedupe_key,
};
use achilles_db::jobs::{
    JobRegistry, NewScheduledJob, RunReport, run_due_jobs_for_org, schedule_job,
};
use achilles_meetings::{
    KIND_REMOVE_PARTICIPANT, MeetingsConferenceProvisioner, MeetingsMembershipHook,
    register_calendar_notice_handler,
};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::cancel_live::{Fixture, run_reap, single_fixture};
use super::occurrence_join::{fixture as series_fixture, series_times};
use crate::pg::TestDb;
use crate::support::{caller, insert_member};

const WEB_ORIGIN: &str = "https://work.example.test";

fn bound_provisioner(pool: &PgPool) -> Arc<dyn ConferenceProvisioner> {
    Arc::new(
        MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN)
            .with_calendar(Arc::new(PgLinkedMeetingReader::new())),
    )
}

fn notice_registry() -> JobRegistry {
    register_calendar_notice_handler(JobRegistry::new(), Arc::new(PgLinkedMeetingReader::new()))
        .unwrap()
}

async fn now_ms(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Inserts one due notice row the way a calendar writer would (unique dedupe key),
/// then runs this org's due notices once.
async fn run_notice(pool: &PgPool, org: Uuid, notice: CalendarNotice) -> RunReport {
    insert_notice(pool, org, &notice, now_ms(pool).await - 1_000).await;
    run_due_jobs_for_org(
        pool,
        &notice_registry(),
        org,
        Some(KIND_CALENDAR_NOTICE),
        0,
        10,
    )
    .await
    .unwrap()
}

async fn insert_notice(pool: &PgPool, org: Uuid, notice: &CalendarNotice, run_at_ms: i64) {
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

fn notice(meeting_id: Uuid, ended: Option<MeetingEnd>) -> CalendarNotice {
    CalendarNotice { meeting_id, ended }
}

async fn participants(pool: &PgPool, meeting_id: Uuid) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT user_id FROM meeting_participants WHERE meeting_id = $1 ORDER BY user_id ASC",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn meeting_status(pool: &PgPool, meeting_id: Uuid) -> String {
    sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
        .bind(meeting_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn meeting_title(pool: &PgPool, meeting_id: Uuid) -> String {
    sqlx::query_scalar("SELECT title FROM meetings WHERE id = $1")
        .bind(meeting_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn meeting_cancelled_ms(pool: &PgPool, meeting_id: Uuid) -> Option<i64> {
    sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM cancelled_at) * 1000)::bigint \
         FROM meetings WHERE id = $1",
    )
    .bind(meeting_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn set_event_title(pool: &PgPool, event_id: Uuid, title: &str) {
    sqlx::query("UPDATE calendar_events SET title = $2 WHERE id = $1")
        .bind(event_id)
        .bind(title)
        .execute(pool)
        .await
        .unwrap();
}

async fn add_event_attendee(pool: &PgPool, org: Uuid, event_id: Uuid, user: Uuid) {
    sqlx::query(
        "INSERT INTO calendar_event_attendees (id, org_id, event_id, user_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(event_id)
    .bind(user)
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

/// Unlinks the meeting the way a calendar write that drops the link does: the
/// standing row no longer names it.
async fn unlink(pool: &PgPool, event_id: Uuid) {
    sqlx::query("UPDATE calendar_events SET conference = NULL WHERE id = $1")
        .bind(event_id)
        .execute(pool)
        .await
        .unwrap();
}

async fn stamp_meeting(pool: &PgPool, meeting_id: Uuid) {
    sqlx::query("UPDATE meetings SET cancelled_at = now() WHERE id = $1")
        .bind(meeting_id)
        .execute(pool)
        .await
        .unwrap();
}

/// Holds the meeting row lock from the test until the returned transaction commits.
async fn lock_meeting_row(
    pool: &PgPool,
    meeting_id: Uuid,
) -> (sqlx::Transaction<'_, sqlx::Postgres>, i32) {
    let mut tx = pool.begin().await.unwrap();
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(meeting_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    (tx, holder_pid)
}

/// Waits until a backend other than the excluded ones blocks on `holder_pid`.
async fn wait_for_blocked(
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

async fn join_live(fx: &Fixture) {
    fx.join_ok(&fx.host_caller()).await;
    assert_eq!(fx.meeting_row().await.status, "live");
}

/// Linked, idle and live: a changed title and people sync onto the meeting, and
/// nobody the calendar dropped stays a participant.
#[tokio::test]
async fn linked_notice_syncs_changed_people_and_title_idle_and_live() {
    let db = TestDb::new().await;
    for live in [false, true] {
        let fx = single_fixture(&db.pool).await;
        let extra = insert_member(&db.pool, fx.org, "Extra", OrgRole::Member).await;
        add_event_attendee(&db.pool, fx.org, fx.master_id, extra).await;
        remove_event_attendee(&db.pool, fx.master_id, fx.guest).await;
        set_event_title(&db.pool, fx.master_id, "Renamed sync").await;
        if live {
            join_live(&fx).await;
            // The guest joined the call; the sync must evict them from it.
            fx.join_ok(&caller(fx.org, fx.guest, OrgRole::Guest)).await;
        }
        let report = run_notice(&db.pool, fx.org, notice(fx.meeting_id, None)).await;
        assert_eq!(report.succeeded, 1, "live={live}");
        assert_eq!(meeting_title(&db.pool, fx.meeting_id).await, "Renamed sync");
        let people = participants(&db.pool, fx.meeting_id).await;
        assert!(people.contains(&fx.host) && people.contains(&fx.attendee));
        assert!(people.contains(&extra), "added person syncs in: {people:?}");
        assert!(
            !people.contains(&fx.guest),
            "removed person leaves: {people:?}"
        );
        assert_eq!(
            meeting_status(&db.pool, fx.meeting_id).await,
            if live { "live" } else { "idle" }
        );
    }
    db.finish().await;
}

/// Linked but stamped: the sync is skipped whole, title and people included,
/// idle and live alike.
#[tokio::test]
async fn linked_notice_on_a_stamped_meeting_changes_nothing() {
    let db = TestDb::new().await;
    for live in [false, true] {
        let fx = single_fixture(&db.pool).await;
        set_event_title(&db.pool, fx.master_id, "Must not apply").await;
        remove_event_attendee(&db.pool, fx.master_id, fx.guest).await;
        if live {
            join_live(&fx).await;
        }
        stamp_meeting(&db.pool, fx.meeting_id).await;
        let before_title = meeting_title(&db.pool, fx.meeting_id).await;
        let before_people = participants(&db.pool, fx.meeting_id).await;
        let report = run_notice(&db.pool, fx.org, notice(fx.meeting_id, None)).await;
        assert_eq!(report.succeeded, 1, "live={live}");
        assert_eq!(meeting_title(&db.pool, fx.meeting_id).await, before_title);
        assert_eq!(participants(&db.pool, fx.meeting_id).await, before_people);
    }
    db.finish().await;
}

/// Unlinked with `ended: None`: nothing happens, stamped or not, idle or live;
/// the write that unlinked it carries its own verdict notice.
#[tokio::test]
async fn unlinked_none_notice_changes_nothing_idle_and_live() {
    let db = TestDb::new().await;
    for (live, stamped) in [(false, false), (true, false), (false, true), (true, true)] {
        let fx = single_fixture(&db.pool).await;
        if live {
            join_live(&fx).await;
        }
        if stamped {
            stamp_meeting(&db.pool, fx.meeting_id).await;
        }
        unlink(&db.pool, fx.master_id).await;
        let before_people = participants(&db.pool, fx.meeting_id).await;
        let report = run_notice(&db.pool, fx.org, notice(fx.meeting_id, None)).await;
        assert_eq!(report.succeeded, 1, "live={live} stamped={stamped}");
        assert_eq!(
            meeting_status(&db.pool, fx.meeting_id).await,
            if live { "live" } else { "idle" }
        );
        assert_eq!(participants(&db.pool, fx.meeting_id).await, before_people);
    }
    db.finish().await;
}

/// Unlinked `LinkRemoved` ends the meeting now, idle or live, unless it is
/// already stamped, in which case a live call runs on untouched.
#[tokio::test]
async fn link_removed_ends_unlinked_meeting_unless_stamped() {
    let db = TestDb::new().await;
    for live in [false, true] {
        let fx = single_fixture(&db.pool).await;
        if live {
            join_live(&fx).await;
        }
        unlink(&db.pool, fx.master_id).await;
        let report = run_notice(
            &db.pool,
            fx.org,
            notice(fx.meeting_id, Some(MeetingEnd::LinkRemoved)),
        )
        .await;
        assert_eq!(report.succeeded, 1, "live={live}");
        assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");
        assert_eq!(
            fx.pending_meeting_jobs(achilles_meetings::KIND_DELETE_ROOM)
                .await,
            if live { 1 } else { 0 }
        );
    }
    for live in [false, true] {
        let fx = single_fixture(&db.pool).await;
        if live {
            join_live(&fx).await;
        }
        stamp_meeting(&db.pool, fx.meeting_id).await;
        unlink(&db.pool, fx.master_id).await;
        let report = run_notice(
            &db.pool,
            fx.org,
            notice(fx.meeting_id, Some(MeetingEnd::LinkRemoved)),
        )
        .await;
        assert_eq!(report.succeeded, 1, "stamped live={live}");
        assert_eq!(
            meeting_status(&db.pool, fx.meeting_id).await,
            if live { "live" } else { "idle" },
            "a stamped meeting is not ended by LinkRemoved"
        );
    }
    db.finish().await;
}

/// `EventCancelled` with a roster: idle ends stamped, live runs on stamped, and
/// in both cases the person outside the last roster is removed (evicted from a
/// live call, unable to rejoin) while nobody outside it is added. Running the
/// notice again changes nothing more.
#[tokio::test]
async fn event_cancelled_with_roster_evicts_outsiders_and_is_idempotent() {
    let db = TestDb::new().await;
    for live in [false, true] {
        let fx = single_fixture(&db.pool).await;
        let outsider = insert_member(&db.pool, fx.org, "Outsider", OrgRole::Member).await;
        // The outsider is a participant (say, added to the meeting earlier) but
        // was not in the event roster just before the cancel.
        add_event_attendee(&db.pool, fx.org, fx.master_id, outsider).await;
        let port = MeetingsConferenceProvisioner::new(fx.pool.clone(), WEB_ORIGIN);
        port.sync_roster(
            fx.meeting_id,
            ProvisionConferenceRequest {
                org_id: fx.org,
                host_user_id: fx.host,
                calendar_event_id: fx.master_id,
                title: "Single sync".to_owned(),
                attendee_user_ids: vec![fx.attendee, fx.guest, outsider],
            },
        )
        .await
        .unwrap();
        if live {
            join_live(&fx).await;
            fx.join_ok(&caller(fx.org, outsider, OrgRole::Member)).await;
        }
        unlink(&db.pool, fx.master_id).await;
        // last roster: attendee only (plus a stranger who must never be added).
        let stranger = insert_member(&db.pool, fx.org, "Stranger", OrgRole::Member).await;
        let cancelled = notice(
            fx.meeting_id,
            Some(MeetingEnd::EventCancelled {
                last_attendee_ids: Some(vec![fx.attendee, stranger]),
            }),
        );
        let report = run_notice(&db.pool, fx.org, cancelled.clone()).await;
        assert_eq!(report.succeeded, 1, "live={live}");
        let people = participants(&db.pool, fx.meeting_id).await;
        assert!(
            people.contains(&fx.host) && people.contains(&fx.attendee),
            "{people:?}"
        );
        assert!(
            !people.contains(&fx.guest),
            "outside last roster: {people:?}"
        );
        assert!(
            !people.contains(&outsider),
            "outside last roster: {people:?}"
        );
        assert!(
            !people.contains(&stranger),
            "never adds anybody: {people:?}"
        );
        assert!(
            meeting_cancelled_ms(&db.pool, fx.meeting_id)
                .await
                .is_some()
        );
        if live {
            assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "live");
            assert_eq!(fx.pending_meeting_jobs(KIND_REMOVE_PARTICIPANT).await, 2);
            // Panics (fails the test) if the evicted outsider can join again.
            fx.join_err(&caller(fx.org, outsider, OrgRole::Member))
                .await;
        } else {
            assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");
        }
        // Twice: same meeting, no new eviction jobs.
        let jobs_before = fx.pending_meeting_jobs(KIND_REMOVE_PARTICIPANT).await;
        let stamp_before = meeting_cancelled_ms(&db.pool, fx.meeting_id).await;
        let report = run_notice(&db.pool, fx.org, cancelled).await;
        assert_eq!(report.succeeded, 1, "second run live={live}");
        assert_eq!(
            fx.pending_meeting_jobs(KIND_REMOVE_PARTICIPANT).await,
            jobs_before
        );
        assert_eq!(
            meeting_cancelled_ms(&db.pool, fx.meeting_id).await,
            stamp_before
        );
        assert_eq!(participants(&db.pool, fx.meeting_id).await, people);
    }
    db.finish().await;
}

/// `EventCancelled` without a roster, and on an already stamped live meeting:
/// no eviction beyond the verdict itself (idle ends, live stamps and runs on).
#[tokio::test]
async fn event_cancelled_without_roster_and_when_stamped() {
    let db = TestDb::new().await;
    for live in [false, true] {
        let fx = single_fixture(&db.pool).await;
        if live {
            join_live(&fx).await;
        }
        unlink(&db.pool, fx.master_id).await;
        let before = participants(&db.pool, fx.meeting_id).await;
        let report = run_notice(
            &db.pool,
            fx.org,
            notice(
                fx.meeting_id,
                Some(MeetingEnd::EventCancelled {
                    last_attendee_ids: None,
                }),
            ),
        )
        .await;
        assert_eq!(report.succeeded, 1, "no roster live={live}");
        assert_eq!(participants(&db.pool, fx.meeting_id).await, before);
        assert_eq!(
            meeting_status(&db.pool, fx.meeting_id).await,
            if live { "live" } else { "ended" }
        );
        assert!(
            meeting_cancelled_ms(&db.pool, fx.meeting_id)
                .await
                .is_some()
        );
    }
    // Already stamped and live: the roster removal still runs, nothing else moves.
    let fx = single_fixture(&db.pool).await;
    join_live(&fx).await;
    stamp_meeting(&db.pool, fx.meeting_id).await;
    let stamp = meeting_cancelled_ms(&db.pool, fx.meeting_id).await;
    unlink(&db.pool, fx.master_id).await;
    let report = run_notice(
        &db.pool,
        fx.org,
        notice(
            fx.meeting_id,
            Some(MeetingEnd::EventCancelled {
                last_attendee_ids: Some(vec![fx.attendee]),
            }),
        ),
    )
    .await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "live");
    assert_eq!(meeting_cancelled_ms(&db.pool, fx.meeting_id).await, stamp);
    let people = participants(&db.pool, fx.meeting_id).await;
    assert!(
        people.contains(&fx.attendee) && !people.contains(&fx.guest),
        "{people:?}"
    );
    db.finish().await;
}

/// `NotStored` on an idle unlinked meeting ends it, stamped or not; on a live
/// one it writes nothing, leaves exactly one pending row due 60 s later, and
/// ends the meeting once the call has closed back to idle. A `LinkRemoved`
/// after the first `NotStored` still ends the live meeting.
#[tokio::test]
async fn not_stored_ends_idle_waits_out_live_and_ends_after_close() {
    let db = TestDb::new().await;
    // Idle, unlinked.
    let fx = single_fixture(&db.pool).await;
    unlink(&db.pool, fx.master_id).await;
    let report = run_notice(
        &db.pool,
        fx.org,
        notice(fx.meeting_id, Some(MeetingEnd::NotStored)),
    )
    .await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");

    // Live, unlinked: reschedules itself, writes nothing to the meeting.
    let fx = single_fixture(&db.pool).await;
    join_live(&fx).await;
    unlink(&db.pool, fx.master_id).await;
    let before_people = participants(&db.pool, fx.meeting_id).await;
    let before_title = meeting_title(&db.pool, fx.meeting_id).await;
    // Insert with the fixed NotStored key, as provision does.
    let mut conn = db.pool.acquire().await.unwrap();
    schedule_job(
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
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "live");
    assert_eq!(participants(&db.pool, fx.meeting_id).await, before_people);
    assert_eq!(meeting_title(&db.pool, fx.meeting_id).await, before_title);
    let pending: Vec<i64> = sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM run_at) * 1000)::bigint FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND status = 'pending' AND dedupe_key = $3",
    )
    .bind(fx.org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(not_stored_dedupe_key(fx.meeting_id))
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(pending.len(), 1, "one pending NotStored row remains");
    let due_in = pending[0] - now_ms(&db.pool).await;
    assert!(
        (50_000..70_000).contains(&due_in),
        "rescheduled about 60 s out, due in {due_in} ms"
    );

    // The call closes back to idle (everybody left, the empty reaper ran).
    sqlx::query(
        "UPDATE meeting_participants SET connected_at = NULL, livekit_sid = NULL \
         WHERE meeting_id = $1",
    )
    .bind(fx.meeting_id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE meetings SET started_at = now() - interval '2 minutes', \
                empty_since = now() - interval '61 seconds' WHERE id = $1",
    )
    .bind(fx.meeting_id)
    .execute(&db.pool)
    .await
    .unwrap();
    run_reap(&fx).await;
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "idle");
    let report = run_due_jobs_for_org(
        &db.pool,
        &notice_registry(),
        fx.org,
        Some(KIND_CALENDAR_NOTICE),
        61,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");

    // LinkRemoved after a NotStored that found the call live still ends it.
    let fx = single_fixture(&db.pool).await;
    join_live(&fx).await;
    unlink(&db.pool, fx.master_id).await;
    let report = run_notice(
        &db.pool,
        fx.org,
        notice(fx.meeting_id, Some(MeetingEnd::NotStored)),
    )
    .await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "live");
    let report = run_notice(
        &db.pool,
        fx.org,
        notice(fx.meeting_id, Some(MeetingEnd::LinkRemoved)),
    )
    .await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");
    db.finish().await;
}

/// A linked notice whose host was deactivated, whose host is now a guest, or
/// whose attendee was deactivated earlier still completes; the removals in it
/// (the deactivated attendee) are applied.
#[tokio::test]
async fn linked_notice_completes_with_deactivated_or_guest_host_and_attendee() {
    let db = TestDb::new().await;
    // Attendee deactivated earlier: still on the calendar roster, removed from
    // the meeting by the sync.
    let fx = single_fixture(&db.pool).await;
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(fx.org)
        .bind(fx.guest)
        .execute(&db.pool)
        .await
        .unwrap();
    let report = run_notice(&db.pool, fx.org, notice(fx.meeting_id, None)).await;
    assert_eq!(report.succeeded, 1);
    let people = participants(&db.pool, fx.meeting_id).await;
    assert!(
        people.contains(&fx.attendee) && !people.contains(&fx.guest),
        "{people:?}"
    );

    // Host deactivated: the title change still applies.
    let fx = single_fixture(&db.pool).await;
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(fx.org)
        .bind(fx.host)
        .execute(&db.pool)
        .await
        .unwrap();
    set_event_title(&db.pool, fx.master_id, "Host gone, title moves").await;
    let report = run_notice(&db.pool, fx.org, notice(fx.meeting_id, None)).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        meeting_title(&db.pool, fx.meeting_id).await,
        "Host gone, title moves"
    );

    // Host now a guest: the title change still applies.
    let fx = single_fixture(&db.pool).await;
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(fx.org)
        .bind(fx.host)
        .execute(&db.pool)
        .await
        .unwrap();
    set_event_title(&db.pool, fx.master_id, "Guest host, title moves").await;
    let report = run_notice(&db.pool, fx.org, notice(fx.meeting_id, None)).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        meeting_title(&db.pool, fx.meeting_id).await,
        "Guest host, title moves"
    );
    db.finish().await;
}

/// A person added to the event between the settle's first calendar read and its
/// meeting lock is picked up by the repeat, and ends a participant.
#[tokio::test]
async fn person_added_before_the_meeting_lock_is_picked_up_by_the_repeat() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let added = insert_member(&db.pool, fx.org, "Late Joiner", OrgRole::Member).await;
    let (holder_tx, holder_pid) = lock_meeting_row(&db.pool, fx.meeting_id).await;
    let mut observer = db.pool.acquire().await.unwrap();
    let observer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *observer)
        .await
        .unwrap();

    let pool = db.pool.clone();
    let org = fx.org;
    let meeting_id = fx.meeting_id;
    let settle = tokio::spawn(async move {
        bound_provisioner(&pool)
            .deliver(org, notice(meeting_id, None))
            .await
    });
    wait_for_blocked(
        &mut observer,
        holder_pid,
        &[holder_pid, observer_pid],
        "the settle to queue on the meeting row",
    )
    .await;
    add_event_attendee(&db.pool, fx.org, fx.master_id, added).await;
    holder_tx.commit().await.unwrap();

    let settled = tokio::time::timeout(Duration::from_secs(20), settle)
        .await
        .expect("settle finished")
        .unwrap();
    settled.unwrap();
    let people = participants(&db.pool, fx.meeting_id).await;
    assert!(
        people.contains(&added),
        "added person must sync in: {people:?}"
    );
    drop(observer);
    db.finish().await;
}

/// The calendar changes between the settle's two reads: an edit deletes the
/// occurrence row while the settle waits on the meeting lock, so the second
/// read finds the meeting unlinked and the older `None` notice empties nobody.
#[tokio::test]
async fn calendar_change_between_reads_does_not_empty_the_meeting() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = crate::support::insert_org(pool, "Org").await;
    let host = insert_member(pool, org, "Host", OrgRole::Member).await;
    let attendee = insert_member(pool, org, "Attendee", OrgRole::Member).await;
    let times = series_times(pool, -1_460, 1_440, 5).await;
    let caller = achilles_calendar::Caller {
        user_id: host,
        org_id: org,
        role: OrgRole::Member,
        request_id: None,
    };
    let provisioner: Arc<dyn ConferenceProvisioner> =
        Arc::new(MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN));
    let calendar = achilles_calendar::EventService::new(pool.clone()).with_conference(provisioner);
    let master = calendar
        .create(
            &caller,
            achilles_calendar::CreateEvent {
                title: "Rotation handover".to_owned(),
                attendee_ids: Some(vec![attendee.to_string()]),
                is_all_day: Some(false),
                start_local: Some(times[0].0.clone()),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(60),
                rrule: Some("FREQ=DAILY;COUNT=5".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let own = calendar
        .add_occurrence_conference(&caller, master.id, Some(&times[1].1))
        .await
        .unwrap();
    let own_meeting: Uuid = own.conference.as_ref().unwrap()["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let before = participants(pool, own_meeting).await;
    assert!(
        before.contains(&host) && before.contains(&attendee),
        "{before:?}"
    );

    let (holder_tx, holder_pid) = lock_meeting_row(pool, own_meeting).await;
    let mut observer = pool.acquire().await.unwrap();
    let observer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *observer)
        .await
        .unwrap();
    let settle_pool = pool.clone();
    let settle = tokio::spawn(async move {
        bound_provisioner(&settle_pool)
            .deliver(org, notice(own_meeting, None))
            .await
    });
    wait_for_blocked(
        &mut observer,
        holder_pid,
        &[holder_pid, observer_pid],
        "the settle to queue on the meeting row",
    )
    .await;
    // The edit deleting the occurrence row commits while the settle waits.
    sqlx::query("DELETE FROM calendar_events WHERE id = $1")
        .bind(own.id)
        .execute(pool)
        .await
        .unwrap();
    holder_tx.commit().await.unwrap();

    let settled = tokio::time::timeout(Duration::from_secs(20), settle)
        .await
        .expect("settle finished")
        .unwrap();
    settled.unwrap();
    assert_eq!(participants(pool, own_meeting).await, before);
    drop(observer);
    db.finish().await;
}

/// A member deactivation in flight and a settle on the same meeting take the
/// same locks in the same order: neither deadlocks, both finish, and the
/// deactivated person ends out of the meeting.
#[tokio::test]
async fn deactivation_in_flight_and_settle_on_same_meeting_both_finish() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let guest_caller = caller(fx.org, fx.guest, OrgRole::Guest);
    fx.join_ok(&fx.host_caller()).await;
    fx.join_ok(&guest_caller).await;

    let mut txd = db.pool.begin().await.unwrap();
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *txd)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE")
        .bind(fx.org)
        .bind(fx.guest)
        .execute(&mut *txd)
        .await
        .unwrap();
    let mut observer = db.pool.acquire().await.unwrap();
    let observer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *observer)
        .await
        .unwrap();

    let pool = db.pool.clone();
    let org = fx.org;
    let meeting_id = fx.meeting_id;
    let settle = tokio::spawn(async move {
        bound_provisioner(&pool)
            .deliver(org, notice(meeting_id, None))
            .await
    });
    wait_for_blocked(
        &mut observer,
        holder_pid,
        &[holder_pid, observer_pid],
        "the settle to queue on the membership row",
    )
    .await;

    sqlx::query(
        "UPDATE org_members SET deactivated_at = now(), updated_at = now() \
         WHERE org_id = $1 AND user_id = $2",
    )
    .bind(fx.org)
    .bind(fx.guest)
    .execute(&mut *txd)
    .await
    .unwrap();
    MeetingsMembershipHook::default()
        .membership_changed(&mut txd, fx.org, fx.guest, false)
        .await
        .unwrap();
    txd.commit().await.expect("deactivation must not deadlock");

    let settled = tokio::time::timeout(Duration::from_secs(20), settle)
        .await
        .expect("settle finished")
        .unwrap();
    settled.expect("settle must not deadlock");
    let people = participants(&db.pool, fx.meeting_id).await;
    assert!(
        !people.contains(&fx.guest) && people.contains(&fx.attendee),
        "{people:?}"
    );
    drop(observer);
    db.finish().await;
}

/// Notices for a missing meeting, another org's meeting, an ended meeting and a
/// deleted event all complete without touching the meeting.
#[tokio::test]
async fn notices_for_missing_other_org_ended_and_deleted_complete() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    // Missing meeting.
    let report = run_notice(&db.pool, fx.org, notice(Uuid::now_v7(), None)).await;
    assert_eq!(report.succeeded, 1);

    // Another org's meeting (the notice row belongs to the other org).
    let other_org = crate::support::insert_org(&db.pool, "Other").await;
    set_event_title(&db.pool, fx.master_id, "Must not apply").await;
    let report = run_notice(&db.pool, other_org, notice(fx.meeting_id, None)).await;
    assert_eq!(report.succeeded, 1);
    assert_ne!(
        meeting_title(&db.pool, fx.meeting_id).await,
        "Must not apply"
    );
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "idle");

    // Ended meeting.
    bound_provisioner(&db.pool)
        .cancel(fx.org, fx.meeting_id)
        .await
        .unwrap();
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");
    let report = run_notice(&db.pool, fx.org, notice(fx.meeting_id, None)).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "ended");

    // Deleted event row.
    let fx = single_fixture(&db.pool).await;
    sqlx::query("DELETE FROM calendar_events WHERE id = $1")
        .bind(fx.master_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let report = run_notice(&db.pool, fx.org, notice(fx.meeting_id, None)).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "idle");

    // Cancelled master with a standing occurrence row still naming the meeting:
    // the meeting no longer reads as linked (the master must stand), so a `None`
    // notice syncs nothing; its EventCancelled verdict carries the outcome.
    let fx = series_fixture(&db.pool, -1_460, 5, 60).await;
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            achilles_calendar::UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(fx.keys[1].clone()),
                title: Some(Some("Occurrence title".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let exception_conference: Option<serde_json::Value> = sqlx::query_scalar(
        "SELECT conference FROM calendar_events WHERE series_id = $1 ORDER BY id LIMIT 1",
    )
    .bind(fx.master_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    let named = exception_conference
        .as_ref()
        .and_then(|c| c.get("meetingId"))
        .and_then(serde_json::Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok());
    assert_eq!(
        named,
        Some(fx.meeting_id),
        "exception row names the meeting"
    );
    set_event_title(&db.pool, fx.master_id, "Must not apply either").await;
    sqlx::query("UPDATE calendar_events SET cancelled_at = now() WHERE id = $1")
        .bind(fx.master_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let report = run_notice(&db.pool, fx.org, notice(fx.meeting_id, None)).await;
    assert_eq!(report.succeeded, 1);
    assert_ne!(
        meeting_title(&db.pool, fx.meeting_id).await,
        "Must not apply either"
    );
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "idle");
    db.finish().await;
}

/// An invalid (blank after trimming) title fails the job permanently after one
/// attempt, and another org's due notice still runs afterwards.
#[tokio::test]
async fn invalid_title_fails_permanently_and_other_org_still_runs() {
    let db = TestDb::new().await;
    let fx_a = single_fixture(&db.pool).await;
    set_event_title(&db.pool, fx_a.master_id, "   ").await;
    let fx_b = single_fixture(&db.pool).await;
    set_event_title(&db.pool, fx_b.master_id, "B moved").await;

    let now = now_ms(&db.pool).await;
    insert_notice(
        &db.pool,
        fx_a.org,
        &notice(fx_a.meeting_id, None),
        now - 2_000,
    )
    .await;
    insert_notice(
        &db.pool,
        fx_b.org,
        &notice(fx_b.meeting_id, None),
        now - 1_000,
    )
    .await;

    let registry = notice_registry();
    let first = achilles_db::jobs::run_due_job(&db.pool, &registry)
        .await
        .unwrap();
    assert_eq!(first, Some(achilles_db::jobs::JobOutcome::Failed));
    // The writers' own rows for this meeting (cancelled after a successful
    // immediate try) sit beside the inserted one; the failed row is the proof.
    let failed: Vec<(String, i32)> = sqlx::query_as(
        "SELECT status, attempts FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND status = 'failed'",
    )
    .bind(fx_a.org)
    .bind(KIND_CALENDAR_NOTICE)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(failed, vec![("failed".to_owned(), 1)]);

    let second = achilles_db::jobs::run_due_job(&db.pool, &registry)
        .await
        .unwrap();
    assert_eq!(second, Some(achilles_db::jobs::JobOutcome::Succeeded));
    assert_eq!(meeting_title(&db.pool, fx_b.meeting_id).await, "B moved");
    assert_eq!(meeting_status(&db.pool, fx_a.meeting_id).await, "idle");
    db.finish().await;
}

/// Bound `sync_roster` ignores the pushed title and roster and settles against
/// the calendar; bound `deliver(NotStored)` on a live meeting does nothing.
#[tokio::test]
async fn bound_sync_roster_reads_the_calendar_and_deliver_not_stored_is_noop_live() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let extra = insert_member(&db.pool, fx.org, "Extra", OrgRole::Member).await;
    add_event_attendee(&db.pool, fx.org, fx.master_id, extra).await;
    remove_event_attendee(&db.pool, fx.master_id, fx.guest).await;
    set_event_title(&db.pool, fx.master_id, "Calendar truth").await;

    bound_provisioner(&db.pool)
        .sync_roster(
            fx.meeting_id,
            ProvisionConferenceRequest {
                org_id: fx.org,
                host_user_id: fx.host,
                calendar_event_id: fx.master_id,
                title: "Pushed stale title".to_owned(),
                attendee_user_ids: vec![fx.attendee, fx.guest],
            },
        )
        .await
        .unwrap();
    assert_eq!(
        meeting_title(&db.pool, fx.meeting_id).await,
        "Calendar truth"
    );
    let people = participants(&db.pool, fx.meeting_id).await;
    assert!(
        people.contains(&extra) && !people.contains(&fx.guest),
        "{people:?}"
    );

    // Immediate deliver on a live unlinked meeting: nothing written, no row.
    let fx = single_fixture(&db.pool).await;
    join_live(&fx).await;
    unlink(&db.pool, fx.master_id).await;
    let before = participants(&db.pool, fx.meeting_id).await;
    bound_provisioner(&db.pool)
        .deliver(fx.org, notice(fx.meeting_id, Some(MeetingEnd::NotStored)))
        .await
        .unwrap();
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "live");
    assert_eq!(participants(&db.pool, fx.meeting_id).await, before);
    let pending: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND status = 'pending' AND dedupe_key = $3",
    )
    .bind(fx.org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(not_stored_dedupe_key(fx.meeting_id))
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(pending, 0, "an immediate deliver schedules nothing");
    db.finish().await;
}

/// Bound provision: a new meeting leaves one pending `NotStored` row due in
/// about 60 s; unstored, running it ends the idle meeting; stored, running it
/// keeps the meeting open. Provisioning the existing meeting again writes no
/// participant and no title.
#[tokio::test]
async fn bound_provision_leaves_not_stored_and_existing_provision_writes_nothing() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let bound = bound_provisioner(&db.pool);

    async fn fresh_event(fx: &Fixture, title: &str) -> Uuid {
        let created = fx
            .calendar
            .create(
                &fx.calendar_caller,
                achilles_calendar::CreateEvent {
                    title: title.to_owned(),
                    attendee_ids: Some(vec![fx.attendee.to_string()]),
                    is_all_day: Some(false),
                    start_local: Some(super::occurrence_join::wall_at(&fx.pool, 30).await),
                    time_zone: Some("UTC".to_owned()),
                    duration_minutes: Some(60),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        created.id
    }

    async fn pending_not_stored(pool: &PgPool, org: Uuid, meeting_id: Uuid) -> Vec<i64> {
        sqlx::query_scalar(
            "SELECT trunc(extract(epoch FROM run_at) * 1000)::bigint FROM scheduled_jobs \
             WHERE org_id = $1 AND kind = $2 AND status = 'pending' AND dedupe_key = $3",
        )
        .bind(org)
        .bind(KIND_CALENDAR_NOTICE)
        .bind(not_stored_dedupe_key(meeting_id))
        .fetch_all(pool)
        .await
        .unwrap()
    }

    // Never stored: running the notice ends the idle meeting.
    let event1 = fresh_event(&fx, "Fresh one").await;
    let link1 = bound
        .provision(ProvisionConferenceRequest {
            org_id: fx.org,
            host_user_id: fx.host,
            calendar_event_id: event1,
            title: "Fresh one".to_owned(),
            attendee_user_ids: vec![fx.attendee],
        })
        .await
        .unwrap();
    let pending = pending_not_stored(&db.pool, fx.org, link1.meeting_id).await;
    assert_eq!(pending.len(), 1, "one pending NotStored row");
    let due_in = pending[0] - now_ms(&db.pool).await;
    assert!(
        (50_000..70_000).contains(&due_in),
        "due in about 60 s: {due_in} ms"
    );
    let payload: serde_json::Value = sqlx::query_scalar(
        "SELECT payload FROM scheduled_jobs WHERE org_id = $1 AND dedupe_key = $2 \
         AND status = 'pending'",
    )
    .bind(fx.org)
    .bind(not_stored_dedupe_key(link1.meeting_id))
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        payload,
        serde_json::json!({
            "meetingId": link1.meeting_id.to_string(),
            "ended": "notStored",
        })
    );
    let report = run_due_jobs_for_org(
        &db.pool,
        &notice_registry(),
        fx.org,
        Some(KIND_CALENDAR_NOTICE),
        61,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&db.pool, link1.meeting_id).await, "ended");

    // Stored before the notice runs: the meeting stays open.
    let event2 = fresh_event(&fx, "Fresh two").await;
    let link2 = bound
        .provision(ProvisionConferenceRequest {
            org_id: fx.org,
            host_user_id: fx.host,
            calendar_event_id: event2,
            title: "Fresh two".to_owned(),
            attendee_user_ids: vec![fx.attendee],
        })
        .await
        .unwrap();
    sqlx::query("UPDATE calendar_events SET conference = $2 WHERE id = $1")
        .bind(event2)
        .bind(serde_json::json!({
            "provider": "achilles",
            "meetingId": link2.meeting_id.to_string(),
            "joinUrl": link2.join_url,
        }))
        .execute(&db.pool)
        .await
        .unwrap();
    let report = run_due_jobs_for_org(
        &db.pool,
        &notice_registry(),
        fx.org,
        Some(KIND_CALENDAR_NOTICE),
        61,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&db.pool, link2.meeting_id).await, "idle");
    assert!(
        pending_not_stored(&db.pool, fx.org, link2.meeting_id)
            .await
            .is_empty()
    );

    // Existing meeting, old roster: no participant (or title) is written.
    let extra = insert_member(&db.pool, fx.org, "Extra", OrgRole::Member).await;
    let before = participants(&db.pool, link2.meeting_id).await;
    let again = bound
        .provision(ProvisionConferenceRequest {
            org_id: fx.org,
            host_user_id: fx.host,
            calendar_event_id: event2,
            title: "A different title".to_owned(),
            attendee_user_ids: vec![fx.attendee, fx.guest, extra],
        })
        .await
        .unwrap();
    assert_eq!(again.meeting_id, link2.meeting_id);
    assert_eq!(participants(&db.pool, link2.meeting_id).await, before);
    assert_eq!(meeting_title(&db.pool, link2.meeting_id).await, "Fresh two");
    db.finish().await;
}
