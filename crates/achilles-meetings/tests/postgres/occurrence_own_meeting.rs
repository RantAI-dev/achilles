//! A meeting that belongs to one occurrence only, against PostgreSQL with the real calendar
//! and the real provisioner bound: the occurrence route, the family-write results, forgery
//! refusals, and the races a pausing provisioner orders without sleeps.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_calendar::events::EditTarget;
use achilles_calendar::{CalendarError, ContactsError};
use achilles_calendar::{
    CreateEvent, EventService, PgConferenceSeries, PgLinkedMeetingReader, UpdateEvent,
};
use achilles_core::meetings::{
    BoxFuture, CalendarNotice, ConferenceError, ConferenceLink, ConferenceProvisioner,
    ConferenceSeries, MEETING_GRACE_MS, ProvisionConferenceRequest,
};
use achilles_meetings::{
    MediaPlane, MeetingError, MeetingService, MeetingsConferenceProvisioner, PgMeetingOpenCheck,
};
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

use super::occurrence_join::series_times;
use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

const WEB_ORIGIN: &str = "https://work.example.test";

/// A provisioner gate: pauses the chosen provision or sync call before it delegates, so a
/// test can commit another write in between. Ordering uses `Notify`, never sleeps.
struct Gate {
    provision_calls: AtomicUsize,
    pause_provision_at: AtomicUsize,
    pause_sync: AtomicBool,
    fail_provision: AtomicBool,
    entered_provision: Notify,
    release_provision: Notify,
    entered_sync: Notify,
    release_sync: Notify,
}

impl Gate {
    fn new() -> Self {
        Self {
            provision_calls: AtomicUsize::new(0),
            pause_provision_at: AtomicUsize::new(0),
            pause_sync: AtomicBool::new(false),
            fail_provision: AtomicBool::new(false),
            entered_provision: Notify::new(),
            release_provision: Notify::new(),
            entered_sync: Notify::new(),
            release_sync: Notify::new(),
        }
    }
}

struct ControlledProvisioner {
    inner: Arc<dyn ConferenceProvisioner>,
    gate: Arc<Gate>,
}

impl ControlledProvisioner {
    async fn pause_due(&self, entered: &Notify, release: &Notify) {
        entered.notify_one();
        // Bounded so a test that fails before releasing unwinds instead of hanging.
        let _ = tokio::time::timeout(Duration::from_secs(30), release.notified()).await;
    }
}

impl ConferenceProvisioner for ControlledProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        Box::pin(async move {
            if self.gate.fail_provision.load(Ordering::SeqCst) {
                return Err(ConferenceError::Unavailable);
            }
            let call = self.gate.provision_calls.fetch_add(1, Ordering::SeqCst) + 1;
            let pause_at = self.gate.pause_provision_at.load(Ordering::SeqCst);
            if pause_at != 0 && call <= pause_at {
                self.pause_due(&self.gate.entered_provision, &self.gate.release_provision)
                    .await;
            }
            self.inner.provision(request).await
        })
    }

    fn sync_roster<'a>(
        &'a self,
        meeting_id: Uuid,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move {
            if self.gate.pause_sync.swap(false, Ordering::SeqCst) {
                self.pause_due(&self.gate.entered_sync, &self.gate.release_sync)
                    .await;
            }
            self.inner.sync_roster(meeting_id, request).await
        })
    }

    fn cancel<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.cancel(org_id, meeting_id)
    }

    fn event_cancelled<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.event_cancelled(org_id, meeting_id)
    }

    fn deliver<'a>(
        &'a self,
        org_id: Uuid,
        notice: CalendarNotice,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.deliver(org_id, notice)
    }

    fn delivers(&self) -> bool {
        self.inner.delivers()
    }
}

struct Fixture {
    pool: PgPool,
    org: Uuid,
    host: Uuid,
    attendee: Uuid,
    calendar: EventService,
    calendar_caller: achilles_calendar::Caller,
    svc: MeetingService,
    gate: Arc<Gate>,
    master_id: Uuid,
    room_id: Option<Uuid>,
    keys: Vec<String>,
}

/// A daily series of five 60-minute occurrences with no meeting yet, and the real
/// provisioner behind a gate the test can arm.
async fn fixture(pool: &PgPool) -> Fixture {
    fixture_inner(pool, false).await
}

async fn fixture_inner(pool: &PgPool, with_room: bool) -> Fixture {
    let org = insert_org(pool, "Org").await;
    let room_id = if with_room {
        Some(insert_room(pool, org).await)
    } else {
        None
    };
    let host = insert_member(pool, org, "Host", OrgRole::Member).await;
    let attendee = insert_member(pool, org, "Attendee", OrgRole::Member).await;
    let times = series_times(pool, -1_460, 1_440, 5).await;
    let calendar_caller = achilles_calendar::Caller {
        user_id: host,
        org_id: org,
        role: OrgRole::Member,
        request_id: None,
    };
    let gate = Arc::new(Gate::new());
    let controlled = Arc::new(ControlledProvisioner {
        inner: Arc::new(
            MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN)
                .with_calendar(Arc::new(PgLinkedMeetingReader::new())),
        ),
        gate: Arc::clone(&gate),
    });
    let calendar = EventService::new(pool.clone())
        .with_conference(controlled)
        .with_meeting_open_check(Arc::new(PgMeetingOpenCheck::new()));
    let master = calendar
        .create(
            &calendar_caller,
            CreateEvent {
                title: "Rotation handover".to_owned(),
                attendee_ids: Some(vec![attendee.to_string()]),
                is_all_day: Some(false),
                start_local: Some(times[0].0.clone()),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(60),
                rrule: Some("FREQ=DAILY;COUNT=5".to_owned()),
                room_id: room_id.map(|id| id.to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let port = Arc::new(PgConferenceSeries::new(pool.clone()));
    let media = FakeMediaPlane::new();
    let svc = make_service(pool.clone(), Some(media as Arc<dyn MediaPlane>)).with_series(port);
    Fixture {
        pool: pool.clone(),
        org,
        host,
        attendee,
        calendar,
        calendar_caller,
        svc,
        gate,
        master_id: master.id,
        room_id,
        keys: times.into_iter().map(|(_, key)| key).collect(),
    }
}

/// Every wait of an interleaving is bounded: a broken ordering fails here in seconds
/// instead of holding the test binary (and the machine lock) forever.
async fn bounded<T>(what: &str, fut: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(30), fut)
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {what}"))
}

async fn wait_entered(notify: &Notify, what: &str) {
    bounded(what, notify.notified()).await;
}

fn meeting_id_of(conference: &Option<serde_json::Value>) -> Option<Uuid> {
    conference
        .as_ref()
        .and_then(|c| c.get("meetingId"))
        .and_then(serde_json::Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
}

async fn meeting_title(pool: &PgPool, meeting_id: Uuid) -> String {
    sqlx::query_scalar("SELECT title FROM meetings WHERE id = $1")
        .bind(meeting_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The conference resync of `add_conference` reads the roster again after commit, so an
/// edit committed while the resync was paused is not overwritten by the stale snapshot
/// the transaction read.
#[tokio::test]
async fn add_conference_resync_reads_the_roster_again_after_commit() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    // Pause the first provision (the add itself) and whichever call resyncs: the old
    // in-transaction resync is a second provision, the post-commit loop syncs roster.
    fx.gate.pause_provision_at.store(2, Ordering::SeqCst);
    fx.gate.pause_sync.store(true, Ordering::SeqCst);

    let calendar = fx.calendar.clone();
    let calendar_caller = fx.calendar_caller.clone();
    let master_id = fx.master_id;
    let add =
        tokio::spawn(async move { calendar.add_conference(&calendar_caller, master_id).await });
    wait_entered(&fx.gate.entered_provision, "the first provision").await;

    bounded(
        "the first title edit",
        fx.calendar.update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                title: Some(Some("Rotation handover, room 4".to_owned())),
                ..Default::default()
            },
        ),
    )
    .await
    .unwrap();

    fx.gate.release_provision.notify_one();
    bounded("the resync to arrive", async {
        tokio::select! {
            () = fx.gate.entered_sync.notified() => {}
            () = fx.gate.entered_provision.notified() => {}
        }
    })
    .await;
    // Whichever path the resync arrived by, no later call may pause: the sync pause
    // stays armed on the provision path and would catch the next edit's own sync.
    fx.gate.pause_sync.store(false, Ordering::SeqCst);
    fx.gate.pause_provision_at.store(0, Ordering::SeqCst);

    bounded(
        "the second title edit",
        fx.calendar.update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                title: Some(Some("Rotation handover, room 9".to_owned())),
                ..Default::default()
            },
        ),
    )
    .await
    .unwrap();

    fx.gate.release_sync.notify_one();
    fx.gate.release_provision.notify_one();
    let linked = bounded("the add to finish", add).await.unwrap().unwrap();
    let meeting_id = meeting_id_of(&linked.conference).expect("meeting linked");
    assert_eq!(
        meeting_title(&fx.pool, meeting_id).await,
        "Rotation handover, room 9"
    );
    db.finish().await;
}

fn assert_invalid(err: &CalendarError) {
    assert!(
        matches!(err, CalendarError::Contacts(ContactsError::Invalid(_))),
        "got {err:?}"
    );
}

fn assert_not_found(err: &CalendarError) {
    assert!(
        matches!(err, CalendarError::Contacts(ContactsError::NotFound)),
        "got {err:?}"
    );
}

fn assert_denied(err: &CalendarError) {
    assert!(
        matches!(
            err,
            CalendarError::Contacts(ContactsError::PermissionDenied)
        ),
        "got {err:?}"
    );
}

fn assert_conflict(err: &CalendarError) {
    assert!(
        matches!(err, CalendarError::Contacts(ContactsError::Conflict(_))),
        "got {err:?}"
    );
}

impl Fixture {
    async fn turn_on(&self, index: usize) -> achilles_calendar::CalendarEvent {
        self.calendar
            .add_occurrence_conference(
                &self.calendar_caller,
                self.master_id,
                Some(&self.keys[index]),
            )
            .await
            .unwrap()
    }

    async fn patch_this(
        &self,
        index: usize,
        mut patch: UpdateEvent,
    ) -> achilles_calendar::CalendarEvent {
        patch.edit_scope.get_or_insert_with(|| "this".to_owned());
        patch
            .instance_start
            .get_or_insert_with(|| self.keys[index].clone());
        self.calendar
            .update(&self.calendar_caller, self.master_id, patch)
            .await
            .unwrap()
    }

    async fn cancel_this(&self, index: usize) {
        self.calendar
            .cancel_scoped(
                &self.calendar_caller,
                self.master_id,
                EditTarget {
                    edit_scope: Some("this".to_owned()),
                    instance_start: Some(self.keys[index].clone()),
                },
            )
            .await
            .unwrap();
    }

    async fn cancel_following(&self, index: usize) {
        self.calendar
            .cancel_scoped(
                &self.calendar_caller,
                self.master_id,
                EditTarget {
                    edit_scope: Some("following".to_owned()),
                    instance_start: Some(self.keys[index].clone()),
                },
            )
            .await
            .unwrap();
    }

    async fn join(&self, user: Uuid, role: OrgRole, meeting_id: Uuid) -> Result<(), MeetingError> {
        self.svc
            .join_meeting(&caller(self.org, user, role), meeting_id)
            .await
            .map(|_| ())
    }

    async fn meeting_status(&self, meeting_id: Uuid) -> String {
        sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
            .bind(meeting_id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn meeting_cancelled_at(&self, meeting_id: Uuid) -> Option<String> {
        sqlx::query_scalar(
            "SELECT CASE WHEN cancelled_at IS NULL THEN NULL \
                    ELSE to_char(cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') END \
             FROM meetings WHERE id = $1",
        )
        .bind(meeting_id)
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    async fn participants_of(&self, meeting_id: Uuid) -> Vec<Uuid> {
        sqlx::query_scalar(
            "SELECT user_id FROM meeting_participants WHERE meeting_id = $1 ORDER BY user_id ASC",
        )
        .bind(meeting_id)
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    async fn conference_of(&self, event_id: Uuid) -> Option<serde_json::Value> {
        sqlx::query_scalar("SELECT conference FROM calendar_events WHERE id = $1")
            .bind(event_id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    /// The meeting id each of the five occurrences shows, from the stored rows: the
    /// master's own link for a virtual occurrence.
    async fn links(&self) -> Vec<Option<Uuid>> {
        // The master is the only row without an occurrence key.
        let rows: Vec<(Option<String>, Option<serde_json::Value>)> = sqlx::query_as(
            "SELECT to_char(recurrence_instance_start AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                    conference \
             FROM calendar_events WHERE org_id = $1 AND (id = $2 OR series_id = $2)",
        )
        .bind(self.org)
        .bind(self.master_id)
        .fetch_all(&self.pool)
        .await
        .unwrap();
        let stored = |key: Option<&str>| rows.iter().find(|(k, _)| k.as_deref() == key);
        let master_conf = stored(None).and_then(|(_, c)| c.clone());
        let mut out = vec![meeting_id_of(&master_conf)];
        for key in &self.keys[1..] {
            out.push(match stored(Some(key.as_str())) {
                Some((_, conference)) => meeting_id_of(conference),
                None => meeting_id_of(&master_conf),
            });
        }
        out
    }
}

#[tokio::test]
async fn a_virtual_occurrence_gets_an_own_meeting_on_its_row_only() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let only_here = insert_member(&fx.pool, fx.org, "Only Here", OrgRole::Member).await;
    let only_there = insert_member(&fx.pool, fx.org, "Only There", OrgRole::Member).await;
    fx.patch_this(
        1,
        UpdateEvent {
            attendee_ids: Some(Some(vec![fx.attendee.to_string(), only_here.to_string()])),
            ..Default::default()
        },
    )
    .await;
    fx.patch_this(
        2,
        UpdateEvent {
            attendee_ids: Some(Some(vec![fx.attendee.to_string(), only_there.to_string()])),
            ..Default::default()
        },
    )
    .await;

    let on = fx.turn_on(1).await;
    let own = meeting_id_of(&on.conference).expect("own meeting");
    assert_eq!(on.series_id, Some(fx.master_id));
    assert_eq!(
        on.recurrence_instance_start.as_deref(),
        Some(fx.keys[1].as_str())
    );
    assert_eq!(
        on.conference
            .as_ref()
            .and_then(|c| c.get("occurrenceEventId")),
        Some(&serde_json::Value::String(on.id.to_string()))
    );
    assert_eq!(fx.links().await, vec![None, Some(own), None, None, None]);
    assert_eq!(fx.conference_of(fx.master_id).await, None);

    let roster = fx.participants_of(own).await;
    assert!(
        roster.contains(&fx.host) && roster.contains(&fx.attendee) && roster.contains(&only_here)
    );
    assert!(!roster.contains(&only_there));
    fx.join(fx.attendee, OrgRole::Member, own).await.unwrap();
    fx.join(only_here, OrgRole::Member, own).await.unwrap();
    let err = fx.join(only_there, OrgRole::Member, own).await.unwrap_err();
    assert!(matches!(err, MeetingError::NotFound), "got {err:?}");

    // Asking again answers with the same meeting and makes nothing.
    let again = fx.turn_on(1).await;
    assert_eq!(again.id, on.id);
    assert_eq!(meeting_id_of(&again.conference), Some(own));
    let meeting_count: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(fx.org)
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_eq!(meeting_count, 1);
    db.finish().await;
}

/// A virtual occurrence under a linked series already shows the series link: the
/// route answers with that view and writes no exception row and no audit entry.
/// A stored exception without a link still gets the master's link stored.
#[tokio::test]
async fn a_virtual_occurrence_under_a_linked_series_stays_virtual() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let linked = fx
        .calendar
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let series_meeting = meeting_id_of(&linked.conference).expect("series meeting");
    let audits = |pool: PgPool, org: Uuid| async move {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM audit_logs \
             WHERE org_id = $1 AND action = 'calendar.conference_added'",
        )
        .bind(org)
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    let audits_before = audits(fx.pool.clone(), fx.org).await;

    let on = fx.turn_on(1).await;
    assert_eq!(on.id, fx.master_id);
    assert_eq!(on.series_id, Some(fx.master_id));
    assert_eq!(
        on.recurrence_instance_start.as_deref(),
        Some(fx.keys[1].as_str())
    );
    assert_eq!(meeting_id_of(&on.conference), Some(series_meeting));

    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_events WHERE org_id = $1 AND series_id = $2",
    )
    .bind(fx.org)
    .bind(fx.master_id)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(rows, 0, "no exception row was written");
    assert_eq!(audits(fx.pool.clone(), fx.org).await, audits_before);
    let meetings: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(fx.org)
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_eq!(meetings, 1);

    // A stored exception that dropped the meeting gets the master's link back.
    let dropped = fx
        .patch_this(
            2,
            UpdateEvent {
                conference: Some(None),
                ..Default::default()
            },
        )
        .await;
    assert_eq!(fx.conference_of(dropped.id).await, None);
    let audits_before_relink = audits(fx.pool.clone(), fx.org).await;
    let relinked = fx.turn_on(2).await;
    assert_eq!(relinked.id, dropped.id);
    assert_eq!(meeting_id_of(&relinked.conference), Some(series_meeting));
    assert_eq!(
        meeting_id_of(&fx.conference_of(dropped.id).await),
        Some(series_meeting)
    );
    assert_eq!(
        audits(fx.pool.clone(), fx.org).await,
        audits_before_relink + 1
    );
    db.finish().await;
}

async fn insert_room(pool: &PgPool, org: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO meeting_rooms \
            (id, org_id, name, floor, capacity, equipment, color, approval_required, notes) \
         VALUES ($1, $2, 'Room 4', '4', 8, '{}'::text[], 'blue', false, '')",
    )
    .bind(id)
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
    id
}

#[tokio::test]
async fn a_virtual_occurrence_keeps_its_attendees_rsvp_and_room_hold() {
    let db = TestDb::new().await;
    let fx = fixture_inner(&db.pool, true).await;
    let room = fx.room_id.expect("room fixture");
    // The attendee declined this one occurrence on the master.
    sqlx::query(
        "INSERT INTO calendar_event_instance_rsvps (id, org_id, event_id, user_id, rsvp, instance_start) \
         VALUES ($1, $2, $3, $4, 'declined', $5::timestamptz)",
    )
    .bind(Uuid::now_v7())
    .bind(fx.org)
    .bind(fx.master_id)
    .bind(fx.attendee)
    .bind(&fx.keys[1])
    .execute(&fx.pool)
    .await
    .unwrap();

    let on = fx.turn_on(1).await;
    let rsvp: String = sqlx::query_scalar(
        "SELECT rsvp FROM calendar_event_attendees WHERE event_id = $1 AND user_id = $2",
    )
    .bind(on.id)
    .bind(fx.attendee)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(rsvp, "declined");
    let held_room: Uuid = sqlx::query_scalar("SELECT room_id FROM calendar_events WHERE id = $1")
        .bind(on.id)
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_eq!(held_room, room);
    let booking_room: Uuid =
        sqlx::query_scalar("SELECT room_id FROM room_bookings WHERE event_id = $1")
            .bind(on.id)
            .fetch_one(&fx.pool)
            .await
            .unwrap();
    assert_eq!(booking_room, room);
    db.finish().await;
}

#[tokio::test]
async fn occurrence_route_refuses_what_it_cannot_address() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let outsider = insert_member(&fx.pool, fx.org, "Outsider", OrgRole::Member).await;
    let guest = insert_member(&fx.pool, fx.org, "Guest", OrgRole::Guest).await;
    fx.patch_this(
        1,
        UpdateEvent {
            attendee_ids: Some(Some(vec![fx.attendee.to_string(), guest.to_string()])),
            ..Default::default()
        },
    )
    .await;
    let stored = fx
        .patch_this(
            3,
            UpdateEvent {
                title: Some(Some("Rotation handover, east wing".to_owned())),
                ..Default::default()
            },
        )
        .await;
    let single = fx
        .calendar
        .create(
            &fx.calendar_caller,
            CreateEvent {
                title: "Lease signing".to_owned(),
                is_all_day: Some(false),
                start_local: Some(super::occurrence_join::wall_at(&fx.pool, 120).await),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(30),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let as_caller = |user: Uuid, role: OrgRole| achilles_calendar::Caller {
        user_id: user,
        org_id: fx.org,
        role,
        request_id: None,
    };
    let outsider_caller = as_caller(outsider, OrgRole::Member);
    let err = fx
        .calendar
        .add_occurrence_conference(&outsider_caller, fx.master_id, Some(&fx.keys[1]))
        .await
        .unwrap_err();
    assert_not_found(&err);

    let attendee_caller = as_caller(fx.attendee, OrgRole::Member);
    let err = fx
        .calendar
        .add_occurrence_conference(&attendee_caller, fx.master_id, Some(&fx.keys[1]))
        .await
        .unwrap_err();
    assert_denied(&err);

    let call = fx.calendar.add_occurrence_conference(
        &fx.calendar_caller,
        Uuid::now_v7(),
        Some(&fx.keys[1]),
    );
    assert_not_found(&call.await.unwrap_err());

    for (master_id, key) in [
        (single.id, Some(fx.keys[1].as_str())),
        (stored.id, Some(fx.keys[3].as_str())),
        (fx.master_id, None),
        (fx.master_id, Some("next Tuesday")),
    ] {
        let err = fx
            .calendar
            .add_occurrence_conference(&fx.calendar_caller, master_id, key)
            .await
            .unwrap_err();
        assert_invalid(&err);
    }
    // The guest is invited to the series itself, so the read passes access and the
    // organizer check refuses. (The HTTP route refuses guests before either.)
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                attendee_ids: Some(Some(vec![fx.attendee.to_string(), guest.to_string()])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let guest_caller = as_caller(guest, OrgRole::Guest);
    let err = fx
        .calendar
        .add_occurrence_conference(&guest_caller, fx.master_id, Some(&fx.keys[1]))
        .await
        .unwrap_err();
    assert_denied(&err);

    let off_rule = "2099-01-01T09:00:00.000Z";
    let err = fx
        .calendar
        .add_occurrence_conference(&fx.calendar_caller, fx.master_id, Some(off_rule))
        .await
        .unwrap_err();
    assert_invalid(&err);

    fx.patch_this(
        2,
        UpdateEvent {
            kind: Some(Some("ooo".to_owned())),
            ..Default::default()
        },
    )
    .await;
    let err = fx
        .calendar
        .add_occurrence_conference(&fx.calendar_caller, fx.master_id, Some(&fx.keys[2]))
        .await
        .unwrap_err();
    assert_invalid(&err);

    fx.cancel_this(4).await;
    let err = fx
        .calendar
        .add_occurrence_conference(&fx.calendar_caller, fx.master_id, Some(&fx.keys[4]))
        .await
        .unwrap_err();
    assert_conflict(&err);
    assert_eq!(fx.links().await, vec![None, None, None, None, None]);
    db.finish().await;
}

#[tokio::test]
async fn a_cancelled_series_refuses_an_occurrence_meeting() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    fx.calendar
        .cancel_scoped(
            &fx.calendar_caller,
            fx.master_id,
            EditTarget {
                edit_scope: Some("all".to_owned()),
                instance_start: None,
            },
        )
        .await
        .unwrap();
    let err = fx
        .calendar
        .add_occurrence_conference(&fx.calendar_caller, fx.master_id, Some(&fx.keys[1]))
        .await
        .unwrap_err();
    assert_conflict(&err);
    db.finish().await;
}

#[tokio::test]
async fn turning_an_own_meeting_off_ends_it_idle_and_live() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;

    // Idle: dropping the link on this occurrence ends the meeting at once.
    let dropped = fx.turn_on(1).await;
    let dropped_id = meeting_id_of(&dropped.conference).expect("own meeting");
    fx.patch_this(
        1,
        UpdateEvent {
            conference: Some(None),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(fx.meeting_status(dropped_id).await, "ended");
    let err = fx
        .join(fx.attendee, OrgRole::Member, dropped_id)
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::MeetingEnded), "got {err:?}");
    assert_eq!(fx.links().await, vec![None, None, None, None, None]);

    // Live: the same drop still ends it at once.
    let live_dropped = fx.turn_on(2).await;
    let live_id = meeting_id_of(&live_dropped.conference).expect("own meeting");
    fx.join(fx.host, OrgRole::Member, live_id).await.unwrap();
    assert_eq!(fx.meeting_status(live_id).await, "live");
    fx.patch_this(
        2,
        UpdateEvent {
            conference: Some(None),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(fx.meeting_status(live_id).await, "ended");

    // Another provider's link replaces the own link and ends it too.
    let replaced = fx.turn_on(3).await;
    let replaced_id = meeting_id_of(&replaced.conference).expect("own meeting");
    fx.patch_this(
        3,
        UpdateEvent {
            conference: Some(Some(
                serde_json::json!({ "provider": "zoom", "url": "https://zoom.example.test/j/1" }),
            )),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(fx.meeting_status(replaced_id).await, "ended");

    // Becoming ooo strips the own link and ends it.
    let ooo = fx.turn_on(4).await;
    let ooo_id = meeting_id_of(&ooo.conference).expect("own meeting");
    fx.patch_this(
        4,
        UpdateEvent {
            kind: Some(Some("ooo".to_owned())),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(fx.meeting_status(ooo_id).await, "ended");
    assert_eq!(fx.conference_of(ooo.id).await, None);
    db.finish().await;
}

#[tokio::test]
async fn cancelling_an_occurrence_with_an_own_meeting_ends_idle_and_lets_live_run_on() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;

    let idle = fx.turn_on(1).await;
    let idle_id = meeting_id_of(&idle.conference).expect("own meeting");
    fx.cancel_this(1).await;
    assert_eq!(fx.meeting_status(idle_id).await, "ended");
    assert!(fx.meeting_cancelled_at(idle_id).await.is_some());
    let err = fx
        .join(fx.attendee, OrgRole::Member, idle_id)
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::MeetingEnded), "got {err:?}");

    let live = fx.turn_on(2).await;
    let live_id = meeting_id_of(&live.conference).expect("own meeting");
    fx.join(fx.host, OrgRole::Member, live_id).await.unwrap();
    fx.cancel_this(2).await;
    assert_eq!(fx.meeting_status(live_id).await, "live");
    assert!(fx.meeting_cancelled_at(live_id).await.is_some());
    fx.join(fx.attendee, OrgRole::Member, live_id)
        .await
        .unwrap();

    // Cancelling another occurrence changes nothing.
    let other = fx.turn_on(3).await;
    let other_id = meeting_id_of(&other.conference).expect("own meeting");
    fx.cancel_this(4).await;
    assert_eq!(fx.meeting_status(other_id).await, "idle");
    assert_eq!(fx.meeting_cancelled_at(other_id).await, None);
    fx.join(fx.attendee, OrgRole::Member, other_id)
        .await
        .unwrap();
    db.finish().await;
}

#[tokio::test]
async fn an_own_meeting_follows_its_rows_title_and_attendees_but_not_its_time() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    let on = fx.turn_on(1).await;
    let own = meeting_id_of(&on.conference).expect("own meeting");

    fx.patch_this(
        1,
        UpdateEvent {
            title: Some(Some("Rotation handover, room 4".to_owned())),
            attendee_ids: Some(Some(vec![fx.attendee.to_string(), person.to_string()])),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(
        meeting_title(&fx.pool, own).await,
        "Rotation handover, room 4"
    );
    assert!(fx.participants_of(own).await.contains(&person));

    let moved_wall: String = sqlx::query_scalar(
        "SELECT to_char(($1::timestamptz + interval '30 minutes') AT TIME ZONE 'UTC', \
                'YYYY-MM-DD\"T\"HH24:MI:SS')",
    )
    .bind(&fx.keys[1])
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    fx.patch_this(
        1,
        UpdateEvent {
            start_local: Some(Some(moved_wall)),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(
        meeting_title(&fx.pool, own).await,
        "Rotation handover, room 4"
    );
    assert_eq!(fx.links().await, vec![None, Some(own), None, None, None]);
    db.finish().await;
}

#[tokio::test]
async fn an_all_edit_resets_an_own_meeting_without_disconnecting_a_live_call() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let idle_on = fx.turn_on(1).await;
    let idle_id = meeting_id_of(&idle_on.conference).expect("own meeting");
    let live_on = fx.turn_on(2).await;
    let live_id = meeting_id_of(&live_on.conference).expect("own meeting");
    fx.join(fx.host, OrgRole::Member, live_id).await.unwrap();

    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                title: Some(Some("Rotation handover, hall B".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(fx.links().await, vec![None, None, None, None, None]);
    assert_eq!(fx.meeting_status(idle_id).await, "ended");
    // The reset uses event_cancelled, so the running call goes on.
    assert_eq!(fx.meeting_status(live_id).await, "live");
    assert!(fx.meeting_cancelled_at(live_id).await.is_some());
    fx.join(fx.attendee, OrgRole::Member, live_id)
        .await
        .unwrap();
    db.finish().await;
}

#[tokio::test]
async fn a_following_split_at_or_before_the_occurrence_ends_its_own_meeting() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let on = fx.turn_on(3).await;
    let own = meeting_id_of(&on.conference).expect("own meeting");

    // Split after the occurrence: the own meeting stays where it is.
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("following".to_owned()),
                instance_start: Some(fx.keys[4].clone()),
                title: Some(Some("Rotation handover, late shift".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(fx.meeting_status(own).await, "idle");
    assert_eq!(fx.links().await, vec![None, None, None, Some(own), None]);
    fx.join(fx.attendee, OrgRole::Member, own).await.unwrap();

    // Split at the occurrence: its row goes to the new series without a meeting,
    // and the own meeting ends with its event.
    let new_master = fx
        .calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("following".to_owned()),
                instance_start: Some(fx.keys[3].clone()),
                title: Some(Some("Rotation handover, night shift".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(new_master.conference, None);
    // The attendee joined above, so the meeting is live and the split's
    // event_cancelled lets it run on instead of disconnecting anyone.
    assert_eq!(fx.meeting_status(own).await, "live");
    assert!(fx.meeting_cancelled_at(own).await.is_some());
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM calendar_events WHERE id = $1")
        .bind(on.id)
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_eq!(remaining, 0, "the exception row went with the split");
    db.finish().await;
}

#[tokio::test]
async fn a_following_cancel_at_the_occurrence_ends_its_own_meeting() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let on = fx.turn_on(3).await;
    let own = meeting_id_of(&on.conference).expect("own meeting");
    fx.cancel_following(2).await;
    assert_eq!(fx.meeting_status(own).await, "ended");
    assert!(fx.meeting_cancelled_at(own).await.is_some());
    let err = fx
        .join(fx.attendee, OrgRole::Member, own)
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::MeetingEnded), "got {err:?}");
    db.finish().await;
}

#[tokio::test]
async fn a_following_at_the_first_occurrence_resets_own_meetings_like_all() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let on = fx.turn_on(2).await;
    let own = meeting_id_of(&on.conference).expect("own meeting");
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("following".to_owned()),
                instance_start: Some(fx.keys[0].clone()),
                title: Some(Some("Rotation handover, room 9".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(fx.meeting_status(own).await, "ended");
    assert_eq!(fx.links().await, vec![None, None, None, None, None]);
    db.finish().await;
}

#[tokio::test]
async fn a_whole_cancel_ends_every_meeting_of_the_family_and_its_repeat_too() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let first = fx.turn_on(1).await;
    let first_id = meeting_id_of(&first.conference).expect("own meeting");
    let second = fx.turn_on(2).await;
    let second_id = meeting_id_of(&second.conference).expect("own meeting");
    let linked = fx
        .calendar
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let series_id = meeting_id_of(&linked.conference).expect("series meeting");
    fx.join(fx.host, OrgRole::Member, first_id).await.unwrap();

    fx.calendar
        .cancel_scoped(
            &fx.calendar_caller,
            fx.master_id,
            EditTarget {
                edit_scope: Some("all".to_owned()),
                instance_start: None,
            },
        )
        .await
        .unwrap();
    for meeting in [second_id, series_id] {
        assert_eq!(
            fx.meeting_status(meeting).await,
            "ended",
            "meeting {meeting}"
        );
        assert!(fx.meeting_cancelled_at(meeting).await.is_some());
    }
    // The live own meeting runs on and ends for good at its close.
    assert_eq!(fx.meeting_status(first_id).await, "live");
    fx.join(fx.attendee, OrgRole::Member, first_id)
        .await
        .unwrap();

    // The repeat reaches every meeting again and changes nothing.
    fx.calendar
        .cancel_scoped(
            &fx.calendar_caller,
            fx.master_id,
            EditTarget {
                edit_scope: Some("all".to_owned()),
                instance_start: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(fx.meeting_status(first_id).await, "live");
    for meeting in [second_id, series_id] {
        assert_eq!(
            fx.meeting_status(meeting).await,
            "ended",
            "meeting {meeting}"
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn a_later_series_meeting_skips_own_other_provider_and_ooo_rows() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let on = fx.turn_on(1).await;
    let own = meeting_id_of(&on.conference).expect("own meeting");
    fx.patch_this(
        3,
        UpdateEvent {
            conference: Some(Some(
                serde_json::json!({ "provider": "zoom", "url": "https://zoom.example.test/j/1" }),
            )),
            ..Default::default()
        },
    )
    .await;
    fx.patch_this(
        4,
        UpdateEvent {
            kind: Some(Some("ooo".to_owned())),
            ..Default::default()
        },
    )
    .await;

    let linked = fx
        .calendar
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let series = meeting_id_of(&linked.conference).expect("series meeting");
    assert_ne!(series, own);
    assert_eq!(
        fx.links().await,
        vec![Some(series), Some(own), Some(series), None, None]
    );
    let zoom_survives: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND conference->>'provider' = 'zoom'",
    )
    .bind(fx.org)
    .bind(fx.master_id)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(zoom_survives, 1);
    assert_eq!(fx.meeting_status(own).await, "idle");
    fx.join(fx.attendee, OrgRole::Member, own).await.unwrap();
    fx.join(fx.attendee, OrgRole::Member, series).await.unwrap();

    // Removing the series meeting leaves the own meeting alone.
    fx.calendar
        .remove_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    assert_eq!(fx.meeting_status(series).await, "ended");
    assert_eq!(fx.links().await, vec![None, Some(own), None, None, None]);
    fx.join(fx.attendee, OrgRole::Member, own).await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn echoing_the_series_link_on_the_occurrence_ends_its_own_meeting() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let on = fx.turn_on(1).await;
    let own = meeting_id_of(&on.conference).expect("own meeting");
    let linked = fx
        .calendar
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let series = meeting_id_of(&linked.conference).expect("series meeting");
    let master_link = fx.conference_of(fx.master_id).await.expect("series link");

    fx.patch_this(
        1,
        UpdateEvent {
            conference: Some(Some(master_link)),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(fx.meeting_status(own).await, "ended");
    assert_eq!(
        fx.links().await,
        vec![
            Some(series),
            Some(series),
            Some(series),
            Some(series),
            Some(series)
        ]
    );
    fx.join(fx.attendee, OrgRole::Member, series).await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn a_client_can_never_set_or_copy_an_own_link() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let first = fx.turn_on(1).await;
    let first_link = first.conference.clone().expect("own link");
    let second = fx.turn_on(2).await;

    // Another row's own link, copied onto this occurrence.
    let err = fx
        .calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(fx.keys[2].clone()),
                conference: Some(Some(first_link.clone())),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_invalid(&err);

    // The own link with a changed occurrenceEventId.
    let mut forged = first_link.clone();
    forged["occurrenceEventId"] = serde_json::json!(second.id.to_string());
    let err = fx
        .calendar
        .update(
            &fx.calendar_caller,
            first.id,
            UpdateEvent {
                conference: Some(Some(forged)),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_invalid(&err);

    // The own link sent to the master, by an all edit and by a following edit
    // addressed at the occurrence itself.
    for patch in [
        UpdateEvent {
            edit_scope: Some("all".to_owned()),
            conference: Some(Some(first_link.clone())),
            ..Default::default()
        },
        UpdateEvent {
            edit_scope: Some("following".to_owned()),
            instance_start: Some(fx.keys[1].clone()),
            conference: Some(Some(first_link.clone())),
            ..Default::default()
        },
    ] {
        let err = fx
            .calendar
            .update(&fx.calendar_caller, fx.master_id, patch)
            .await
            .unwrap_err();
        assert_invalid(&err);
    }

    // A create carrying the own link.
    let err = fx
        .calendar
        .create(
            &fx.calendar_caller,
            CreateEvent {
                title: "Forged link event".to_owned(),
                conference: Some(first_link),
                is_all_day: Some(false),
                start_local: Some(super::occurrence_join::wall_at(&fx.pool, 180).await),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(30),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_invalid(&err);
    db.finish().await;
}

#[tokio::test]
async fn series_ended_for_an_exception_answers_for_that_row() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let port = PgConferenceSeries::new(fx.pool.clone());
    let on = fx.turn_on(1).await;
    let own_end_ms: i64 = sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM end_at) * 1000)::bigint FROM calendar_events WHERE id = $1",
    )
    .bind(on.id)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    let grace_edge = own_end_ms + MEETING_GRACE_MS;
    assert!(
        !port.series_ended(fx.org, on.id, 0).await.unwrap(),
        "a standing occurrence with its own link has not ended"
    );
    assert!(
        !port
            .series_ended(fx.org, on.id, grace_edge - 1)
            .await
            .unwrap(),
        "one ms before 30 days past its own end the occurrence is still open"
    );
    assert!(
        port.series_ended(fx.org, on.id, grace_edge).await.unwrap(),
        "at 30 days past its own end the occurrence has expired"
    );
    fx.patch_this(
        1,
        UpdateEvent {
            conference: Some(None),
            ..Default::default()
        },
    )
    .await;
    assert!(
        port.series_ended(fx.org, on.id, 0).await.unwrap(),
        "the row no longer storing its own link has ended"
    );
    db.finish().await;
}

#[tokio::test]
async fn two_concurrent_calls_for_one_virtual_occurrence_leave_one_meeting_and_one_row() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    fx.gate.pause_provision_at.store(1, Ordering::SeqCst);

    let calendar = fx.calendar.clone();
    let caller = fx.calendar_caller.clone();
    let master_id = fx.master_id;
    let key = fx.keys[1].clone();
    let first = tokio::spawn(async move {
        calendar
            .add_occurrence_conference(&caller, master_id, Some(&key))
            .await
    });
    wait_entered(&fx.gate.entered_provision, "the first provision to pause").await;

    let second = bounded(
        "the second call",
        fx.calendar
            .add_occurrence_conference(&fx.calendar_caller, fx.master_id, Some(&fx.keys[1])),
    )
    .await
    .unwrap();

    fx.gate.release_provision.notify_one();
    let first = bounded("the first call", first).await.unwrap().unwrap();

    assert_eq!(first.id, second.id);
    assert_eq!(
        meeting_id_of(&first.conference),
        meeting_id_of(&second.conference)
    );
    let winner = meeting_id_of(&second.conference).expect("own meeting");
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND recurrence_instance_start = $3::timestamptz",
    )
    .bind(fx.org)
    .bind(fx.master_id)
    .bind(&fx.keys[1])
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(rows, 1);
    let open: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1 AND status <> 'ended'")
            .bind(fx.org)
            .fetch_one(&fx.pool)
            .await
            .unwrap();
    assert_eq!(open, 1);
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(fx.org)
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_eq!(total, 2, "the loser meeting was cancelled, not kept");
    assert_eq!(fx.meeting_status(winner).await, "idle");
    fx.join(fx.attendee, OrgRole::Member, winner).await.unwrap();
    db.finish().await;
}

/// The occurrence call provisions its own meeting, then loses the race to a series
/// meeting added on the master meanwhile: the provisioned meeting must be cancelled,
/// not left open beside the series one.
#[tokio::test]
async fn an_occurrence_meeting_orphaned_by_a_later_series_meeting_is_cancelled() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    fx.gate.pause_provision_at.store(1, Ordering::SeqCst);

    let calendar = fx.calendar.clone();
    let host_caller = fx.calendar_caller.clone();
    let master_id = fx.master_id;
    let key = fx.keys[1].clone();
    let racing = tokio::spawn(async move {
        calendar
            .add_occurrence_conference(&host_caller, master_id, Some(&key))
            .await
    });
    wait_entered(
        &fx.gate.entered_provision,
        "the occurrence provision to pause",
    )
    .await;

    let linked = bounded(
        "the series add",
        fx.calendar
            .add_conference(&fx.calendar_caller, fx.master_id),
    )
    .await
    .unwrap();
    let series_meeting = meeting_id_of(&linked.conference).expect("series meeting");

    fx.gate.release_provision.notify_one();
    let on = bounded("the occurrence call", racing)
        .await
        .unwrap()
        .unwrap();

    assert_eq!(meeting_id_of(&on.conference), Some(series_meeting));
    assert_eq!(fx.links().await[1], Some(series_meeting));
    let exception_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_events WHERE org_id = $1 AND series_id = $2",
    )
    .bind(fx.org)
    .bind(fx.master_id)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(exception_rows, 0, "the virtual occurrence stayed virtual");
    let open: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM meetings WHERE org_id = $1 AND status <> 'ended'")
            .bind(fx.org)
            .fetch_all(&fx.pool)
            .await
            .unwrap();
    assert_eq!(open, vec![series_meeting]);
    let listed = fx
        .svc
        .list_meetings(&caller(fx.org, fx.attendee, OrgRole::Member), None, None)
        .await
        .unwrap();
    // The list keeps ended meetings as history; the orphan must not be open in it.
    let listed_open: Vec<Uuid> = listed
        .data
        .iter()
        .filter(|m| m.status != achilles_meetings::MeetingStatus::Ended)
        .map(|m| m.id)
        .collect();
    assert_eq!(listed_open, vec![series_meeting]);
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(fx.org)
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_eq!(total, 2, "the orphaned meeting was cancelled, not kept");
    assert_eq!(fx.meeting_status(series_meeting).await, "idle");
    fx.join(fx.attendee, OrgRole::Member, series_meeting)
        .await
        .unwrap();
    db.finish().await;
}

#[tokio::test]
async fn a_call_racing_a_cancel_of_the_occurrence_leaves_no_open_meeting() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    fx.gate.pause_provision_at.store(1, Ordering::SeqCst);

    let calendar = fx.calendar.clone();
    let caller = fx.calendar_caller.clone();
    let master_id = fx.master_id;
    let key = fx.keys[1].clone();
    let racing = tokio::spawn(async move {
        calendar
            .add_occurrence_conference(&caller, master_id, Some(&key))
            .await
    });
    wait_entered(&fx.gate.entered_provision, "the provision to pause").await;

    bounded("the cancel", fx.cancel_this(1)).await;

    fx.gate.release_provision.notify_one();
    let err = bounded("the racing call", racing)
        .await
        .unwrap()
        .unwrap_err();
    assert_conflict(&err);

    let open: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1 AND status <> 'ended'")
            .bind(fx.org)
            .fetch_one(&fx.pool)
            .await
            .unwrap();
    assert_eq!(open, 0);
    assert_eq!(fx.links().await, vec![None, None, None, None, None]);
    db.finish().await;
}

#[tokio::test]
async fn a_failing_provisioner_leaves_no_exception_row_and_no_link() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    fx.gate.fail_provision.store(true, Ordering::SeqCst);
    let err = fx
        .calendar
        .add_occurrence_conference(&fx.calendar_caller, fx.master_id, Some(&fx.keys[1]))
        .await
        .unwrap_err();
    assert!(
        matches!(err, CalendarError::ConferenceUnavailable),
        "got {err:?}"
    );
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_events WHERE org_id = $1 AND series_id = $2",
    )
    .bind(fx.org)
    .bind(fx.master_id)
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(rows, 0);
    assert_eq!(fx.conference_of(fx.master_id).await, None);
    let meetings: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(fx.org)
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_eq!(meetings, 0);
    db.finish().await;
}

/// Pauses the first provision of an occurrence call for `keys[1]` and returns the spawned
/// call: the test commits its racing write between the pause and the release.
async fn racing_call_paused_at_provision(
    fx: &Fixture,
) -> tokio::task::JoinHandle<Result<achilles_calendar::CalendarEvent, CalendarError>> {
    fx.gate.pause_provision_at.store(1, Ordering::SeqCst);
    let calendar = fx.calendar.clone();
    let caller = fx.calendar_caller.clone();
    let master_id = fx.master_id;
    let key = fx.keys[1].clone();
    let racing = tokio::spawn(async move {
        calendar
            .add_occurrence_conference(&caller, master_id, Some(&key))
            .await
    });
    wait_entered(&fx.gate.entered_provision, "the provision to pause").await;
    racing
}

/// A `this` edit that stores the virtual occurrence while the provision is paused moves
/// the occurrence under a row id the racing call never chose: its meeting must end up on
/// the row that stores the link, and the orphan provisioned first must not stay open.
#[tokio::test]
async fn a_this_edit_racing_the_occurrence_provision_keeps_the_meeting_on_the_stored_row() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let racing = racing_call_paused_at_provision(&fx).await;

    fx.patch_this(
        1,
        UpdateEvent {
            title: Some(Some("Rotation handover, room 4".to_owned())),
            ..Default::default()
        },
    )
    .await;

    fx.gate.release_provision.notify_one();
    let on = bounded("the racing call", racing).await.unwrap().unwrap();
    let own = meeting_id_of(&on.conference).expect("own meeting");
    let row: Uuid = sqlx::query_scalar(
        "SELECT id FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND recurrence_instance_start = $3::timestamptz",
    )
    .bind(fx.org)
    .bind(fx.master_id)
    .bind(&fx.keys[1])
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(on.id, row, "the racing call answers the stored row");
    let meeting_row: Uuid =
        sqlx::query_scalar("SELECT calendar_event_id FROM meetings WHERE id = $1")
            .bind(own)
            .fetch_one(&fx.pool)
            .await
            .unwrap();
    assert_eq!(
        meeting_row, row,
        "the meeting belongs to the row that stores it"
    );
    assert_eq!(
        on.conference
            .as_ref()
            .and_then(|c| c.get("occurrenceEventId")),
        Some(&serde_json::Value::String(row.to_string()))
    );

    fx.join(fx.attendee, OrgRole::Member, own).await.unwrap();
    fx.patch_this(
        1,
        UpdateEvent {
            attendee_ids: Some(Some(vec![])),
            ..Default::default()
        },
    )
    .await;
    assert!(!fx.participants_of(own).await.contains(&fx.attendee));

    let linked = fx
        .calendar
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let series = meeting_id_of(&linked.conference).expect("series meeting");
    assert_eq!(
        fx.links().await,
        vec![
            Some(series),
            Some(own),
            Some(series),
            Some(series),
            Some(series)
        ]
    );
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(fx.org)
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    let open: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1 AND status <> 'ended'")
            .bind(fx.org)
            .fetch_one(&fx.pool)
            .await
            .unwrap();
    assert_eq!(
        (total, open),
        (3, 2),
        "the meeting provisioned first was cancelled"
    );
    db.finish().await;
}

/// An `all` edit that moves the zone while the provision is paused must not let the
/// stored occurrence row carry the pre-edit wall clock: the occurrence read under the
/// lock is the one stored, and the occurrence keeps its absolute time.
#[tokio::test]
async fn an_all_zone_edit_racing_the_occurrence_provision_stores_the_locked_wall_clock() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let racing = racing_call_paused_at_provision(&fx).await;

    let wall: String = sqlx::query_scalar(
        "SELECT to_char($1::timestamptz AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD\"T\"HH24:MI:SS')",
    )
    .bind(&fx.keys[0])
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    bounded(
        "the all edit",
        fx.calendar.update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                start_local: Some(Some(wall)),
                time_zone: Some(Some("Asia/Jakarta".to_owned())),
                ..Default::default()
            },
        ),
    )
    .await
    .unwrap();

    fx.gate.release_provision.notify_one();
    let on = bounded("the racing call", racing).await.unwrap().unwrap();
    let expected_wall: String = sqlx::query_scalar(
        "SELECT to_char($1::timestamptz AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD\"T\"HH24:MI:SS')",
    )
    .bind(&fx.keys[1])
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(on.start_at, fx.keys[1], "the occurrence keeps its time");
    assert_eq!(on.time_zone.as_deref(), Some("Asia/Jakarta"));
    assert_eq!(on.start_local.as_deref(), Some(expected_wall.as_str()));
    db.finish().await;
}

/// Two occurrence calls race on a stored occurrence without a meeting: the first
/// stored during the second's paused provision syncs the roster `last`, then the
/// loser's stale provision finishes on the same meeting.
async fn stale_roster_race(fx: &Fixture, first: Vec<Uuid>, last: Vec<Uuid>) -> Uuid {
    let ids = |v: &Vec<Uuid>| Some(Some(v.iter().map(Uuid::to_string).collect::<Vec<_>>()));
    fx.patch_this(
        1,
        UpdateEvent {
            title: Some(Some("Handover A".to_owned())),
            attendee_ids: ids(&first),
            ..Default::default()
        },
    )
    .await;
    let racing = racing_call_paused_at_provision(fx).await;
    let own = meeting_id_of(&fx.turn_on(1).await.conference).unwrap();
    fx.patch_this(
        1,
        UpdateEvent {
            attendee_ids: ids(&last),
            ..Default::default()
        },
    )
    .await;
    let mut want = last.clone();
    want.push(fx.host);
    want.sort();
    assert_eq!(
        fx.participants_of(own).await,
        want,
        "before the loser provisions"
    );
    fx.gate.release_provision.notify_one();
    let ev = bounded("racing", racing).await.unwrap().unwrap();
    assert_eq!(meeting_id_of(&ev.conference), Some(own));
    assert_eq!(
        fx.participants_of(own).await,
        want,
        "after the loser provisions"
    );
    own
}

#[tokio::test]
async fn occurrence_race_loser_does_not_readmit_a_removed_person() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let extra = insert_member(&fx.pool, fx.org, "Extra", OrgRole::Member).await;
    let own = stale_roster_race(&fx, vec![fx.attendee, extra], vec![fx.attendee]).await;
    let joined = fx.join(extra, OrgRole::Member, own).await;
    assert!(joined.is_err(), "a removed person joined");
    db.finish().await;
}

#[tokio::test]
async fn occurrence_race_loser_does_not_drop_an_added_person() {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let extra = insert_member(&fx.pool, fx.org, "Extra", OrgRole::Member).await;
    let own = stale_roster_race(&fx, vec![fx.attendee], vec![fx.attendee, extra]).await;
    let joined = fx.join(extra, OrgRole::Member, own).await;
    assert!(joined.is_ok(), "an invited person is refused: {joined:?}");
    db.finish().await;
}

/// A racing `all` title edit lands while the provision is paused; `restore` then
/// stores the occurrence again under a new row id, so the row the provision chose
/// is gone by the time it finishes.
async fn replaced_row_race(restore: bool) {
    let db = TestDb::new().await;
    let fx = fixture(&db.pool).await;
    let extra = insert_member(&fx.pool, fx.org, "Extra", OrgRole::Member).await;
    let y = fx
        .patch_this(
            1,
            UpdateEvent {
                attendee_ids: Some(Some(vec![extra.to_string()])),
                ..Default::default()
            },
        )
        .await
        .id;
    let racing = racing_call_paused_at_provision(&fx).await;
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                title: Some(Some("Handover B".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    if restore {
        fx.patch_this(
            1,
            UpdateEvent {
                title: Some(Some("Handover C".to_owned())),
                ..Default::default()
            },
        )
        .await;
    }
    fx.gate.release_provision.notify_one();
    let ev = bounded("racing", racing).await.unwrap().unwrap();
    let own = meeting_id_of(&ev.conference).unwrap();
    assert_eq!(ev.id == y, !restore);
    let (owner, title): (Uuid, String) =
        sqlx::query_as("SELECT calendar_event_id, title FROM meetings WHERE id = $1")
            .bind(own)
            .fetch_one(&fx.pool)
            .await
            .unwrap();
    assert_eq!(owner, ev.id);
    assert_eq!(title, if restore { "Handover C" } else { "Handover B" });
    let mut want = vec![fx.host, fx.attendee];
    want.sort();
    assert_eq!(fx.participants_of(own).await, want);
    fx.join(fx.attendee, OrgRole::Member, own).await.unwrap();
    let open: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1 AND status <> 'ended'")
            .bind(fx.org)
            .fetch_one(&fx.pool)
            .await
            .unwrap();
    assert_eq!(open, 1);
    db.finish().await;
}

#[tokio::test]
async fn occurrence_race_provision_syncs_the_current_title_after_a_racing_all_edit() {
    replaced_row_race(false).await;
}

#[tokio::test]
async fn occurrence_race_provision_restarts_on_the_replacement_row() {
    replaced_row_race(true).await;
}
