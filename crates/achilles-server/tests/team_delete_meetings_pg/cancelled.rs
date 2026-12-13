//! Team delete and cancelled occurrences: a cancelled exception of the
//! deleted team under a surviving master stays cancelled. Split from the
//! parent file by responsibility to keep both under the size limit.

use achilles_calendar::{EditTarget, ListEventsQuery};

use super::*;

const KEY2: &str = "2027-01-08T14:00:00.000Z";

/// `(layer, team_id, cancelled, updated_at)` of one calendar row.
async fn event_state(
    pool: &PgPool,
    org: Uuid,
    event_id: Uuid,
) -> Option<(String, Option<Uuid>, bool, String)> {
    sqlx::query_as::<_, (String, Option<Uuid>, bool, String)>(
        "SELECT layer, team_id, cancelled_at IS NOT NULL AS cancelled, \
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS updated_at \
         FROM calendar_events WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(event_id)
    .fetch_optional(pool)
    .await
    .unwrap()
}

/// `(id, updated_at)` of the pending reminder job of `event_id`: a recompute
/// upserts the row and moves `updated_at`, so equality proves none ran.
async fn reminder_stamp(pool: &PgPool, org: Uuid, event_id: Uuid) -> Option<(Uuid, String)> {
    sqlx::query_as(
        "SELECT id, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
         FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND dedupe_key = $3 AND status = 'pending'",
    )
    .bind(org)
    .bind(KIND_CALENDAR_REMINDER)
    .bind(event_id.to_string())
    .fetch_optional(pool)
    .await
    .unwrap()
}

/// Moves one occurrence of a series into `team`, returning the exception id.
async fn move_this(w: &World, master_id: Uuid, key: &str, team: Uuid) -> Uuid {
    w.calendar
        .update(
            &w.host,
            master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(key.to_owned()),
                layer: Some(Some("team".to_owned())),
                team_id: Some(Some(team.to_string())),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .id
}

/// Cancels one occurrence of a series as its organizer.
async fn cancel_this(w: &World, master_id: Uuid, key: &str) {
    w.calendar
        .cancel_scoped(
            &w.host,
            master_id,
            EditTarget {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(key.to_owned()),
            },
        )
        .await
        .unwrap();
}

/// Live occurrence starts listed for `caller` in `[from, to)`.
async fn list_starts(w: &World, caller: &Caller, from: &str, to: &str) -> Vec<String> {
    let query = ListEventsQuery::parse(Some(from), Some(to), Some("50"), None).unwrap();
    w.calendar
        .list(caller, query)
        .await
        .unwrap()
        .data
        .iter()
        .map(|e| e.start_at.clone())
        .collect()
}

/// A cancelled occurrence moved into the team stays cancelled when the team
/// goes: its row moves to the personal layer without a team, nothing else on
/// it changes, no meeting or reminder moves, and nobody is notified.
#[tokio::test]
async fn cancelled_moved_occurrence_stays_cancelled_when_its_team_is_deleted() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let (master_id, series_meeting) = linked_event(
        &w,
        &w.host,
        CreateEvent {
            reminder_minutes: Some(10),
            ..daily_series(None, None, &[w.attendee.user_id])
        },
    )
    .await;
    let moved_id = move_this(&w, master_id, KEY1, team).await;
    cancel_this(&w, master_id, KEY1).await;
    let before = event_state(&db.pool, w.org, moved_id).await.unwrap();
    assert_eq!(
        (before.0.as_str(), before.1, before.2),
        ("team", Some(team), true)
    );
    let reminder_before = pending_reminder(&db.pool, w.org, master_id)
        .await
        .expect("the master has a pending reminder");
    assert_eq!(reminder_before.0, FIRST_KEY);
    let stamp_before = reminder_stamp(&db.pool, w.org, master_id).await.unwrap();
    let participants_before = participant_ids(&db.pool, series_meeting).await;
    let notices_before = notice_rows(&db.pool, w.org, series_meeting).await;

    delete_team(&w, &w.admin, team).await.unwrap();
    run_notice_jobs(&db.pool, w.org).await;

    let state = event_state(&db.pool, w.org, moved_id)
        .await
        .expect("the cancelled row stays");
    assert_eq!(state.0, "personal");
    assert_eq!(state.1, None);
    assert!(state.2, "still cancelled");
    assert_eq!(state.3, before.3, "nothing else on the row changed");
    assert!(event_exists(&db.pool, w.org, master_id).await);
    let day = list_starts(
        &w,
        &w.attendee,
        "2027-01-07T00:00:00.000Z",
        "2027-01-08T00:00:00.000Z",
    )
    .await;
    assert!(
        !day.iter().any(|s| s == KEY1),
        "no live occurrence on the cancelled day: {day:?}"
    );
    let week = list_starts(
        &w,
        &w.attendee,
        "2027-01-06T00:00:00.000Z",
        "2027-01-09T00:00:00.000Z",
    )
    .await;
    assert!(
        week.iter().any(|s| s == FIRST_KEY),
        "the series still lists: {week:?}"
    );
    assert_eq!(
        pending_reminder(&db.pool, w.org, master_id).await,
        Some(reminder_before)
    );
    assert_eq!(
        reminder_stamp(&db.pool, w.org, master_id).await,
        Some(stamp_before),
        "no recompute ran"
    );
    let meeting = meeting_row(&db.pool, series_meeting).await;
    assert_ne!(meeting.status, "ended", "the series meeting stays open");
    assert!(!meeting.cancelled);
    assert_eq!(
        participant_ids(&db.pool, series_meeting).await,
        participants_before
    );
    assert_eq!(
        notice_rows(&db.pool, w.org, series_meeting).await,
        notices_before,
        "no new notice for the cancelled day"
    );

    db.finish().await;
}

/// The same family with one cancelled and one live team exception: the live
/// row goes as before (and the reminder recomputes), the cancelled stays.
#[tokio::test]
async fn live_moved_occurrence_goes_while_the_cancelled_one_stays() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee]).await;
    let (master_id, series_meeting) = linked_event(
        &w,
        &w.host,
        CreateEvent {
            reminder_minutes: Some(10),
            ..daily_series(None, None, &[w.attendee.user_id])
        },
    )
    .await;
    let cancelled_id = move_this(&w, master_id, KEY1, team).await;
    let live_id = move_this(&w, master_id, KEY2, team).await;
    cancel_this(&w, master_id, KEY1).await;
    let stamp_before = reminder_stamp(&db.pool, w.org, master_id).await.unwrap();

    delete_team(&w, &w.admin, team).await.unwrap();
    run_notice_jobs(&db.pool, w.org).await;

    let state = event_state(&db.pool, w.org, cancelled_id)
        .await
        .expect("the cancelled row stays");
    assert_eq!(
        (state.0.as_str(), state.1, state.2),
        ("personal", None, true)
    );
    assert!(
        !event_exists(&db.pool, w.org, live_id).await,
        "the live moved row goes"
    );
    assert!(event_exists(&db.pool, w.org, master_id).await);
    assert_eq!(
        pending_reminder(&db.pool, w.org, master_id)
            .await
            .unwrap()
            .0,
        FIRST_KEY
    );
    assert_ne!(
        reminder_stamp(&db.pool, w.org, master_id).await,
        Some(stamp_before),
        "the live deletion recomputed the reminder"
    );
    let meeting = meeting_row(&db.pool, series_meeting).await;
    assert_ne!(meeting.status, "ended", "the series meeting stays open");
    assert!(!meeting.cancelled);

    db.finish().await;
}

/// One delete covering a single event with a meeting, a whole series with an
/// own occurrence meeting, a personal series with a moved occurrence and an
/// event without a meeting gives the same results as the separate tests.
#[tokio::test]
async fn one_delete_covers_single_series_moved_and_unlinked_events_together() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "alpha", &[&w.attendee, &w.extra]).await;
    let (single_id, single_meeting) = linked_event(
        &w,
        &w.host,
        timed(
            "Single",
            Some("team"),
            Some(team),
            &[w.attendee.user_id],
            SERIES_START,
            None,
        ),
    )
    .await;
    let unlinked_id = w
        .calendar
        .create(
            &w.host,
            timed(
                "Unlinked",
                Some("team"),
                Some(team),
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        )
        .await
        .unwrap()
        .id;
    let series_master = w
        .calendar
        .create(
            &w.host,
            daily_series(Some("team"), Some(team), &[w.attendee.user_id]),
        )
        .await
        .unwrap();
    let occurrence = w
        .calendar
        .add_occurrence_conference(&w.host, series_master.id, Some(KEY1))
        .await
        .unwrap();
    let own_meeting = meeting_id_of(&occurrence.conference).expect("own meeting linked");
    let linked = w
        .calendar
        .add_conference(&w.host, series_master.id)
        .await
        .unwrap();
    let whole_series_meeting = meeting_id_of(&linked.conference).expect("series meeting linked");
    let (personal_id, personal_meeting) =
        linked_event(&w, &w.host, daily_series(None, None, &[w.attendee.user_id])).await;
    let moved = w
        .calendar
        .update(
            &w.host,
            personal_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(KEY1.to_owned()),
                layer: Some(Some("team".to_owned())),
                team_id: Some(Some(team.to_string())),
                attendee_ids: Some(Some(vec![
                    w.attendee.user_id.to_string(),
                    w.extra.user_id.to_string(),
                ])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(is_participant(&db.pool, personal_meeting, w.extra.user_id).await);

    delete_team(&w, &w.admin, team).await.unwrap();
    run_notice_jobs(&db.pool, w.org).await;

    assert!(!event_exists(&db.pool, w.org, single_id).await);
    let single = meeting_row(&db.pool, single_meeting).await;
    assert_eq!((single.status.as_str(), single.cancelled), ("ended", true));
    assert!(
        !event_exists(&db.pool, w.org, unlinked_id).await,
        "the unlinked team event goes"
    );
    assert!(!event_exists(&db.pool, w.org, series_master.id).await);
    assert!(!event_exists(&db.pool, w.org, occurrence.id).await);
    for meeting_id in [whole_series_meeting, own_meeting] {
        let row = meeting_row(&db.pool, meeting_id).await;
        assert_eq!(
            (row.status.as_str(), row.cancelled),
            ("ended", true),
            "meeting {meeting_id}"
        );
    }
    assert!(event_exists(&db.pool, w.org, personal_id).await);
    assert!(!event_exists(&db.pool, w.org, moved.id).await);
    let personal = meeting_row(&db.pool, personal_meeting).await;
    assert_ne!(
        personal.status, "ended",
        "the personal series meeting stays open"
    );
    assert!(!personal.cancelled);
    assert!(!is_participant(&db.pool, personal_meeting, w.extra.user_id).await);

    db.finish().await;
}
