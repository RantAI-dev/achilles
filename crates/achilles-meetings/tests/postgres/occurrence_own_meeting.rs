//! A meeting that belongs to one occurrence only, against PostgreSQL with the real calendar
//! and the real provisioner bound: the occurrence route, the family-write results, forgery
//! refusals, and the races a pausing provisioner orders without sleeps.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_calendar::events::EditTarget;
use achilles_calendar::{CreateEvent, EventService, PgConferenceSeries, UpdateEvent};
use achilles_core::meetings::{
    BoxFuture, ConferenceError, ConferenceLink, ConferenceProvisioner, ProvisionConferenceRequest,
};
use achilles_meetings::{MediaPlane, MeetingError, MeetingService, MeetingsConferenceProvisioner};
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
    keys: Vec<String>,
}

/// A daily series of five 60-minute occurrences with no meeting yet, and the real
/// provisioner behind a gate the test can arm.
async fn fixture(pool: &PgPool) -> Fixture {
    let org = insert_org(pool, "Org").await;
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
        inner: Arc::new(MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN)),
        gate: Arc::clone(&gate),
    });
    let calendar = EventService::new(pool.clone()).with_conference(controlled);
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
