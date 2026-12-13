//! Part 2 of the durable calendar notice: the calendar writers insert the
//! notice in their transaction, try it once after the commit, and leave a
//! failed try for the job runner. A flaky provisioner fails the next
//! `deliver` or `sync_roster` on demand; concurrent steps are ordered with
//! paused provisioners and row locks, never sleeps.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_calendar::events::EditTarget;
use achilles_calendar::{
    CreateEvent, EventService, PgConferenceSeries, PgLinkedMeetingReader, UpdateEvent,
};
use achilles_core::meetings::{
    BoxFuture, CalendarNotice, ConferenceError, ConferenceLink, ConferenceProvisioner,
    KIND_CALENDAR_NOTICE, MeetingEnd, ProvisionConferenceRequest, not_stored_dedupe_key,
};
use achilles_db::jobs::{
    JobRegistry, NewScheduledJob, RunReport, run_due_jobs_for_org, schedule_job,
};
use achilles_meetings::{
    MediaPlane, MeetingError, MeetingService, MeetingsConferenceProvisioner, PgMeetingOpenCheck,
    register_calendar_notice_handler,
};
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

use super::cancel_live::single_fixture;
use super::occurrence_join::{fixture as series_fixture, series_times};
use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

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

/// Runs this org's calendar notices whose `run_at` is within `advance_secs`.
async fn run_notices(pool: &PgPool, org: Uuid, advance_secs: i64) -> RunReport {
    run_due_jobs_for_org(
        pool,
        &notice_registry(),
        org,
        Some(KIND_CALENDAR_NOTICE),
        advance_secs,
        50,
    )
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

async fn participants(pool: &PgPool, meeting_id: Uuid) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT user_id FROM meeting_participants WHERE meeting_id = $1 ORDER BY user_id ASC",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn pending_notices(pool: &PgPool, org: Uuid, meeting_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND status = 'pending' \
           AND payload->>'meetingId' = $3",
    )
    .bind(org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(meeting_id.hyphenated().to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn pending_not_stored(pool: &PgPool, org: Uuid, meeting_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND status = 'pending' AND dedupe_key = $3",
    )
    .bind(org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(not_stored_dedupe_key(meeting_id))
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Inserts one due notice row directly, standing in for a writer or a
/// rescheduled `NotStored` look.
async fn insert_due_notice(pool: &PgPool, org: Uuid, notice: &CalendarNotice, run_at_ms: i64) {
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

async fn now_ms(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// A provisioner wrapper that fails the next `deliver`, the next
/// `sync_roster`, or both, once each, when armed.
struct FlakyProvisioner {
    inner: Arc<dyn ConferenceProvisioner>,
    fail_deliver: AtomicBool,
    fail_sync: AtomicBool,
}

impl FlakyProvisioner {
    fn new(inner: Arc<dyn ConferenceProvisioner>) -> Self {
        Self {
            inner,
            fail_deliver: AtomicBool::new(false),
            fail_sync: AtomicBool::new(false),
        }
    }

    fn arm_deliver(&self) {
        self.fail_deliver.store(true, Ordering::SeqCst);
    }

    fn arm_sync(&self) {
        self.fail_sync.store(true, Ordering::SeqCst);
    }
}

impl ConferenceProvisioner for FlakyProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        self.inner.provision(request)
    }

    fn sync_roster<'a>(
        &'a self,
        meeting_id: Uuid,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move {
            if self.fail_sync.swap(false, Ordering::SeqCst) {
                return Err(ConferenceError::Internal(
                    "injected sync failure".to_owned(),
                ));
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
        Box::pin(async move {
            if self.fail_deliver.swap(false, Ordering::SeqCst) {
                return Err(ConferenceError::Internal(
                    "injected deliver failure".to_owned(),
                ));
            }
            self.inner.deliver(org_id, notice).await
        })
    }

    fn delivers(&self) -> bool {
        self.inner.delivers()
    }
}

fn calendar_with(pool: &PgPool, provisioner: Arc<dyn ConferenceProvisioner>) -> EventService {
    EventService::new(pool.clone())
        .with_conference(provisioner)
        .with_meeting_open_check(Arc::new(PgMeetingOpenCheck::new()))
}

/// A daily series with no series meeting, plus one occurrence carrying a
/// meeting of its own.
struct OwnFx {
    pool: PgPool,
    org: Uuid,
    host: Uuid,
    attendee: Uuid,
    calendar: EventService,
    calendar_caller: achilles_calendar::Caller,
    svc: MeetingService,
    master_id: Uuid,
    own_meeting_id: Uuid,
    keys: Vec<String>,
}

impl OwnFx {
    fn rebind(&mut self, provisioner: Arc<dyn ConferenceProvisioner>) {
        self.calendar = calendar_with(&self.pool, provisioner);
    }

    async fn join_host(&self) {
        self.svc
            .join_meeting(
                &caller(self.org, self.host, OrgRole::Member),
                self.own_meeting_id,
            )
            .await
            .unwrap();
    }
}

async fn own_fixture(pool: &PgPool) -> OwnFx {
    own_fixture_inner(pool, true).await
}

async fn own_fixture_inner(pool: &PgPool, link_own: bool) -> OwnFx {
    let org = insert_org(pool, "Org").await;
    let host = insert_member(pool, org, "Host", OrgRole::Member).await;
    let attendee = insert_member(pool, org, "Attendee", OrgRole::Member).await;
    let calendar_caller = achilles_calendar::Caller {
        user_id: host,
        org_id: org,
        role: OrgRole::Member,
        request_id: None,
    };
    let calendar = calendar_with(pool, bound_provisioner(pool));
    let times = series_times(pool, -1_460, 1_440, 5).await;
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
    let keys: Vec<String> = times.into_iter().map(|(_, key)| key).collect();
    let own_meeting_id = if link_own {
        let occ = calendar
            .add_occurrence_conference(&calendar_caller, master.id, Some(keys[1].as_str()))
            .await
            .unwrap();
        occ.conference.expect("own meeting linked")["meetingId"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap()
    } else {
        Uuid::nil()
    };
    let media: Arc<dyn MediaPlane> = FakeMediaPlane::new();
    let svc = make_service(pool.clone(), Some(media))
        .with_series(Arc::new(PgConferenceSeries::new(pool.clone())));
    OwnFx {
        pool: pool.clone(),
        org,
        host,
        attendee,
        calendar,
        calendar_caller,
        svc,
        master_id: master.id,
        own_meeting_id,
        keys,
    }
}

/// Pauses the first `sync_roster` until released, so a second committed
/// write can land between the first write's commit and its sync.
struct PauseSyncProvisioner {
    inner: Arc<dyn ConferenceProvisioner>,
    entered: Arc<Notify>,
    release: Arc<Notify>,
    paused: AtomicBool,
}

impl ConferenceProvisioner for PauseSyncProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        self.inner.provision(request)
    }

    fn sync_roster<'a>(
        &'a self,
        meeting_id: Uuid,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move {
            if !self.paused.swap(true, Ordering::SeqCst) {
                self.entered.notify_one();
                let _ =
                    tokio::time::timeout(Duration::from_secs(30), self.release.notified()).await;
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

/// Pauses the first `deliver` until released, so another request can land
/// between a removal's commit and its notice delivery.
struct PauseDeliverProvisioner {
    inner: Arc<dyn ConferenceProvisioner>,
    entered: Arc<Notify>,
    release: Arc<Notify>,
    paused: AtomicBool,
}

impl ConferenceProvisioner for PauseDeliverProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        self.inner.provision(request)
    }

    fn sync_roster<'a>(
        &'a self,
        meeting_id: Uuid,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.sync_roster(meeting_id, request)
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
        Box::pin(async move {
            if !self.paused.swap(true, Ordering::SeqCst) {
                self.entered.notify_one();
                let _ =
                    tokio::time::timeout(Duration::from_secs(30), self.release.notified()).await;
            }
            self.inner.deliver(org_id, notice).await
        })
    }

    fn delivers(&self) -> bool {
        self.inner.delivers()
    }
}

/// Pauses the first `provision`, before or after delegating, at `mode`
/// (1 = before, 2 = after), while armed.
struct PauseProvisionProvisioner {
    inner: Arc<dyn ConferenceProvisioner>,
    entered: Arc<Notify>,
    release: Arc<Notify>,
    mode: AtomicUsize,
    paused: AtomicBool,
}

impl PauseProvisionProvisioner {
    async fn pause_point(&self) {
        self.entered.notify_one();
        let _ = tokio::time::timeout(Duration::from_secs(30), self.release.notified()).await;
    }
}

impl ConferenceProvisioner for PauseProvisionProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        Box::pin(async move {
            let mode = self.mode.load(Ordering::SeqCst);
            let pause = mode != 0 && !self.paused.swap(true, Ordering::SeqCst);
            if pause && mode == 1 {
                self.pause_point().await;
            }
            let link = self.inner.provision(request).await?;
            if pause && mode == 2 {
                self.pause_point().await;
            }
            Ok(link)
        })
    }

    fn sync_roster<'a>(
        &'a self,
        meeting_id: Uuid,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.sync_roster(meeting_id, request)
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

/// Acceptance: a whole cancel whose first delivery fails still answers, the
/// meeting is unchanged, and the due job ends it with the cancel recorded.
#[tokio::test]
async fn whole_cancel_retries_after_failed_delivery() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&fx.pool)));
    fx.calendar = calendar_with(&fx.pool, flaky.clone());
    flaky.arm_deliver();
    fx.cancel_single().await;
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "idle");
    assert_eq!(meeting_cancelled_ms(&fx.pool, fx.meeting_id).await, None);
    assert_eq!(pending_notices(&fx.pool, fx.org, fx.meeting_id).await, 1);
    let report = run_notices(&fx.pool, fx.org, 3600).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    assert!(
        meeting_cancelled_ms(&fx.pool, fx.meeting_id)
            .await
            .is_some()
    );
    assert_eq!(pending_notices(&fx.pool, fx.org, fx.meeting_id).await, 0);
    db.finish().await;
}

/// Acceptance: a whole-series cancel retries the series meeting and an
/// occurrence's own meeting after a failed delivery each.
#[tokio::test]
async fn whole_series_cancel_retries_series_and_own_meetings() {
    let db = TestDb::new().await;
    let mut fx = series_fixture(&db.pool, -1_460, 5, 60).await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&fx.pool)));
    fx.calendar = calendar_with(&fx.pool, flaky.clone());
    flaky.arm_deliver();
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
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "idle");
    let report = run_notices(&fx.pool, fx.org, 3600).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    let mut own = own_fixture(&db.pool).await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&own.pool)));
    own.rebind(flaky.clone());
    flaky.arm_deliver();
    own.calendar
        .cancel_scoped(
            &own.calendar_caller,
            own.master_id,
            EditTarget {
                edit_scope: Some("all".to_owned()),
                instance_start: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(meeting_status(&own.pool, own.own_meeting_id).await, "idle");
    let report = run_notices(&own.pool, own.org, 3600).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&own.pool, own.own_meeting_id).await, "ended");
    db.finish().await;
}

/// Acceptance: cancelling one occurrence with its own meeting retries.
#[tokio::test]
async fn occurrence_cancel_retries_after_failed_delivery() {
    let db = TestDb::new().await;
    let mut own = own_fixture(&db.pool).await;
    // Storing the occurrence's link cancelled its pending NotStored notice.
    assert_eq!(
        pending_not_stored(&own.pool, own.org, own.own_meeting_id).await,
        0
    );
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&own.pool)));
    own.rebind(flaky.clone());
    flaky.arm_deliver();
    own.calendar
        .cancel_scoped(
            &own.calendar_caller,
            own.master_id,
            EditTarget {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(own.keys[1].clone()),
            },
        )
        .await
        .unwrap();
    assert_eq!(meeting_status(&own.pool, own.own_meeting_id).await, "idle");
    assert_eq!(
        meeting_cancelled_ms(&own.pool, own.own_meeting_id).await,
        None
    );
    let report = run_notices(&own.pool, own.org, 3600).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&own.pool, own.own_meeting_id).await, "ended");
    assert!(
        meeting_cancelled_ms(&own.pool, own.own_meeting_id)
            .await
            .is_some()
    );
    db.finish().await;
}

/// Acceptance: `DELETE /conference` retries after a failed delivery.
#[tokio::test]
async fn remove_conference_retries_after_failed_delivery() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&fx.pool)));
    fx.calendar = calendar_with(&fx.pool, flaky.clone());
    flaky.arm_deliver();
    fx.calendar
        .remove_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "idle");
    let report = run_notices(&fx.pool, fx.org, 3600).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    assert_eq!(meeting_cancelled_ms(&fx.pool, fx.meeting_id).await, None);
    db.finish().await;
}

/// Acceptance: a PATCH that drops the link retries after a failed delivery.
#[tokio::test]
async fn patch_dropping_link_retries_after_failed_delivery() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&fx.pool)));
    fx.calendar = calendar_with(&fx.pool, flaky.clone());
    flaky.arm_deliver();
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "idle");
    let report = run_notices(&fx.pool, fx.org, 3600).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    db.finish().await;
}

/// Acceptance: a title change retries after a failed sync.
#[tokio::test]
async fn title_change_retries_after_failed_sync() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&fx.pool)));
    fx.calendar = calendar_with(&fx.pool, flaky.clone());
    let old_title = meeting_title(&fx.pool, fx.meeting_id).await;
    flaky.arm_sync();
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                title: Some(Some("Renamed sync".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(meeting_title(&fx.pool, fx.meeting_id).await, old_title);
    let report = run_notices(&fx.pool, fx.org, 3600).await;
    assert_eq!(report.succeeded, 1);
    assert_eq!(meeting_title(&fx.pool, fx.meeting_id).await, "Renamed sync");
    db.finish().await;
}

/// Acceptance: an attendee removal retries after a failed sync, evicts the
/// person from the live call, and the person cannot join again.
#[tokio::test]
async fn attendee_removal_retries_and_removed_person_cannot_join() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    fx.join_ok(&caller(fx.org, fx.attendee, OrgRole::Member))
        .await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&fx.pool)));
    fx.calendar = calendar_with(&fx.pool, flaky.clone());
    flaky.arm_sync();
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                attendee_ids: Some(Some(vec![fx.guest.to_string()])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(
        participants(&fx.pool, fx.meeting_id)
            .await
            .contains(&fx.attendee)
    );
    let report = run_notices(&fx.pool, fx.org, 3600).await;
    assert_eq!(report.succeeded, 1);
    assert!(
        !participants(&fx.pool, fx.meeting_id)
            .await
            .contains(&fx.attendee)
    );
    assert!(
        participants(&fx.pool, fx.meeting_id)
            .await
            .contains(&fx.host)
    );
    let err = fx
        .svc()
        .join_meeting(&fx.attendee_caller(), fx.meeting_id)
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::NotFound), "got {err:?}");
    db.finish().await;
}

/// A delivery that works at once leaves no pending notice row.
#[tokio::test]
async fn successful_delivery_leaves_no_pending_notice_row() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                title: Some(Some("Renamed once".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(meeting_title(&fx.pool, fx.meeting_id).await, "Renamed once");
    assert_eq!(pending_notices(&fx.pool, fx.org, fx.meeting_id).await, 0);
    fx.cancel_single().await;
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    assert_eq!(pending_notices(&fx.pool, fx.org, fx.meeting_id).await, 0);
    db.finish().await;
}

/// A calendar change that rolls back writes no notice row.
#[tokio::test]
async fn rolled_back_change_writes_no_notice_row() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let good_title = meeting_title(&fx.pool, fx.meeting_id).await;
    let result = fx
        .calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                title: Some(Some("Must not land".to_owned())),
                attendee_ids: Some(Some(vec![Uuid::now_v7().to_string()])),
                ..Default::default()
            },
        )
        .await;
    assert!(result.is_err());
    assert_eq!(meeting_title(&fx.pool, fx.meeting_id).await, good_title);
    let event_title: String = sqlx::query_scalar("SELECT title FROM calendar_events WHERE id = $1")
        .bind(fx.master_id)
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_ne!(event_title, "Must not land");
    assert_eq!(pending_notices(&fx.pool, fx.org, fx.meeting_id).await, 0);
    db.finish().await;
}

/// Behaviour 3: running a notice twice, or an older one after a newer one,
/// leaves the same meeting as the newest alone.
#[tokio::test]
async fn notices_run_twice_or_old_after_new_match_newest() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let rename = |title: &str| UpdateEvent {
        title: Some(Some(title.to_owned())),
        ..Default::default()
    };
    fx.calendar
        .update(&fx.calendar_caller, fx.master_id, rename("First rename"))
        .await
        .unwrap();
    fx.calendar
        .update(&fx.calendar_caller, fx.master_id, rename("Second rename"))
        .await
        .unwrap();
    assert_eq!(
        meeting_title(&fx.pool, fx.meeting_id).await,
        "Second rename"
    );
    let sync_notice = CalendarNotice {
        meeting_id: fx.meeting_id,
        ended: None,
    };
    insert_due_notice(
        &fx.pool,
        fx.org,
        &sync_notice,
        now_ms(&fx.pool).await - 1000,
    )
    .await;
    run_notices(&fx.pool, fx.org, 0).await;
    assert_eq!(
        meeting_title(&fx.pool, fx.meeting_id).await,
        "Second rename"
    );
    // Dropping the link ends the idle meeting; older notices change nothing.
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    insert_due_notice(
        &fx.pool,
        fx.org,
        &sync_notice,
        now_ms(&fx.pool).await - 1000,
    )
    .await;
    let removed = CalendarNotice {
        meeting_id: fx.meeting_id,
        ended: Some(MeetingEnd::LinkRemoved),
    };
    insert_due_notice(&fx.pool, fx.org, &removed, now_ms(&fx.pool).await - 1000).await;
    run_notices(&fx.pool, fx.org, 0).await;
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    assert_eq!(
        meeting_title(&fx.pool, fx.meeting_id).await,
        "Second rename"
    );
    db.finish().await;
}

/// Behaviour 4: a live call whose event was cancelled runs on after a failed
/// first delivery and the retry, and ends for good at its close.
#[tokio::test]
async fn cancelled_live_call_runs_on_and_ends_at_close() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&fx.pool)));
    fx.calendar = calendar_with(&fx.pool, flaky.clone());
    flaky.arm_deliver();
    fx.cancel_single().await;
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "live");
    assert_eq!(meeting_cancelled_ms(&fx.pool, fx.meeting_id).await, None);
    run_notices(&fx.pool, fx.org, 3600).await;
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "live");
    assert!(
        meeting_cancelled_ms(&fx.pool, fx.meeting_id)
            .await
            .is_some()
    );
    assert!(
        participants(&fx.pool, fx.meeting_id)
            .await
            .contains(&fx.host)
    );
    fx.svc()
        .end_meeting(&fx.host_caller(), fx.meeting_id)
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    db.finish().await;
}

/// Behaviour 4: a `NotStored` notice that falls due after the occurrence was
/// reset does not end the live call.
#[tokio::test]
async fn not_stored_after_occurrence_reset_does_not_end_live_call() {
    let db = TestDb::new().await;
    let own = own_fixture(&db.pool).await;
    own.join_host().await;
    // Resetting the series deletes the exception: the own meeting is stamped
    // by its event-cancelled notice and the call runs on.
    own.calendar
        .update(
            &own.calendar_caller,
            own.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                title: Some(Some("Reset series".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(meeting_status(&own.pool, own.own_meeting_id).await, "live");
    assert!(
        meeting_cancelled_ms(&own.pool, own.own_meeting_id)
            .await
            .is_some()
    );
    let not_stored = CalendarNotice {
        meeting_id: own.own_meeting_id,
        ended: Some(MeetingEnd::NotStored),
    };
    insert_due_notice(
        &own.pool,
        own.org,
        &not_stored,
        now_ms(&own.pool).await - 1000,
    )
    .await;
    run_notices(&own.pool, own.org, 0).await;
    assert_eq!(meeting_status(&own.pool, own.own_meeting_id).await, "live");
    own.svc
        .end_meeting(
            &caller(own.org, own.host, OrgRole::Member),
            own.own_meeting_id,
        )
        .await
        .unwrap();
    assert_eq!(meeting_status(&own.pool, own.own_meeting_id).await, "ended");
    db.finish().await;
}

/// Behaviour 4: a cancel notice whose tombstone was deleted before the retry
/// still stamps the live call.
#[tokio::test]
async fn cancel_notice_after_tombstone_deleted_still_stamps_live_call() {
    let db = TestDb::new().await;
    let mut own = own_fixture(&db.pool).await;
    own.join_host().await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&own.pool)));
    own.rebind(flaky.clone());
    flaky.arm_deliver();
    own.calendar
        .cancel_scoped(
            &own.calendar_caller,
            own.master_id,
            EditTarget {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(own.keys[1].clone()),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        meeting_cancelled_ms(&own.pool, own.own_meeting_id).await,
        None
    );
    sqlx::query(
        "DELETE FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(own.org)
    .bind(own.master_id)
    .execute(&own.pool)
    .await
    .unwrap();
    run_notices(&own.pool, own.org, 3600).await;
    assert_eq!(meeting_status(&own.pool, own.own_meeting_id).await, "live");
    assert!(
        meeting_cancelled_ms(&own.pool, own.own_meeting_id)
            .await
            .is_some()
    );
    own.svc
        .end_meeting(
            &caller(own.org, own.host, OrgRole::Member),
            own.own_meeting_id,
        )
        .await
        .unwrap();
    assert_eq!(meeting_status(&own.pool, own.own_meeting_id).await, "ended");
    db.finish().await;
}

/// Behaviour 5: a person removed from the event whose removal notice failed
/// is evicted from the live call by the cancel's notice and cannot rejoin; a
/// later edit copying the series' people onto the cancelled occurrence
/// changes nobody.
#[tokio::test]
async fn removed_person_evicted_by_cancel_notice_and_later_edit_lets_nobody_in() {
    let db = TestDb::new().await;
    let mut own = own_fixture(&db.pool).await;
    let person = insert_member(&own.pool, own.org, "Person", OrgRole::Member).await;
    let occ_key = own.keys[1].clone();
    let this_patch = |attendee_ids: Vec<String>| UpdateEvent {
        edit_scope: Some("this".to_owned()),
        instance_start: Some(occ_key.clone()),
        attendee_ids: Some(Some(attendee_ids)),
        ..Default::default()
    };
    own.calendar
        .update(
            &own.calendar_caller,
            own.master_id,
            this_patch(vec![own.attendee.to_string(), person.to_string()]),
        )
        .await
        .unwrap();
    own.join_host().await;
    own.svc
        .join_meeting(
            &caller(own.org, person, OrgRole::Member),
            own.own_meeting_id,
        )
        .await
        .unwrap();
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&own.pool)));
    own.rebind(flaky.clone());
    flaky.arm_sync();
    own.calendar
        .update(
            &own.calendar_caller,
            own.master_id,
            this_patch(vec![own.attendee.to_string()]),
        )
        .await
        .unwrap();
    assert!(
        participants(&own.pool, own.own_meeting_id)
            .await
            .contains(&person)
    );
    // The cancel's notice carries the roster without the person and evicts them.
    own.calendar
        .cancel_scoped(
            &own.calendar_caller,
            own.master_id,
            EditTarget {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(own.keys[1].clone()),
            },
        )
        .await
        .unwrap();
    let people = participants(&own.pool, own.own_meeting_id).await;
    assert!(!people.contains(&person), "got {people:?}");
    assert!(people.contains(&own.host) && people.contains(&own.attendee));
    assert_eq!(meeting_status(&own.pool, own.own_meeting_id).await, "live");
    let err = own
        .svc
        .join_meeting(
            &caller(own.org, person, OrgRole::Member),
            own.own_meeting_id,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::NotFound), "got {err:?}");
    // An `all` edit copies the master's people (person included) onto the
    // tombstone; the meeting takes nobody in and puts nobody out.
    own.calendar
        .update(
            &own.calendar_caller,
            own.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                attendee_ids: Some(Some(vec![own.attendee.to_string(), person.to_string()])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let tombstone_people: Vec<Uuid> = sqlx::query_scalar(
        "SELECT a.user_id FROM calendar_event_attendees a \
         JOIN calendar_events e ON e.id = a.event_id \
         WHERE e.org_id = $1 AND e.series_id = $2 AND e.cancelled_at IS NOT NULL \
         ORDER BY a.user_id",
    )
    .bind(own.org)
    .bind(own.master_id)
    .fetch_all(&own.pool)
    .await
    .unwrap();
    assert!(
        tombstone_people.contains(&person),
        "tombstone copy did not happen: {tombstone_people:?}"
    );
    run_notices(&own.pool, own.org, 3600).await;
    let people = participants(&own.pool, own.own_meeting_id).await;
    assert!(!people.contains(&person));
    assert!(people.contains(&own.host) && people.contains(&own.attendee));
    let err = own
        .svc
        .join_meeting(
            &caller(own.org, person, OrgRole::Member),
            own.own_meeting_id,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::NotFound), "got {err:?}");
    db.finish().await;
}

/// Behaviour 6: two overlapping requests for one occurrence, the slower
/// arriving after a removal and a cancel of that occurrence while its call
/// runs; the removed person stays out.
#[tokio::test]
async fn slower_overlapping_request_does_not_put_removed_person_back() {
    let db = TestDb::new().await;
    let mut fx = series_fixture(&db.pool, -1_460, 5, 60).await;
    let person = insert_member(&fx.pool, fx.org, "Person", OrgRole::Member).await;
    let this_patch = |patch: &mut UpdateEvent| {
        patch.edit_scope = Some("this".to_owned());
        patch.instance_start = Some(fx.keys[1].clone());
    };
    let mut invite = UpdateEvent::default();
    this_patch(&mut invite);
    invite.attendee_ids = Some(Some(vec![fx.attendee.to_string(), person.to_string()]));
    fx.calendar
        .update(&fx.calendar_caller, fx.master_id, invite)
        .await
        .unwrap();
    fx.svc
        .join_meeting(&caller(fx.org, fx.host, OrgRole::Member), fx.meeting_id)
        .await
        .unwrap();
    fx.svc
        .join_meeting(&caller(fx.org, person, OrgRole::Member), fx.meeting_id)
        .await
        .unwrap();
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let pausing = Arc::new(PauseSyncProvisioner {
        inner: bound_provisioner(&fx.pool),
        entered: entered.clone(),
        release: release.clone(),
        paused: AtomicBool::new(false),
    });
    fx.calendar = calendar_with(&fx.pool, pausing.clone());
    // The slower request commits first and pauses in its post-commit sync.
    let slow_calendar = fx.calendar.clone();
    let slow_caller = fx.calendar_caller.clone();
    let slow_master = fx.master_id;
    let slow_key = fx.keys[1].clone();
    let slow = tokio::spawn(async move {
        let patch = UpdateEvent {
            edit_scope: Some("this".to_owned()),
            instance_start: Some(slow_key),
            title: Some(Some("Slower title".to_owned())),
            ..Default::default()
        };
        slow_calendar.update(&slow_caller, slow_master, patch).await
    });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("first sync entered");
    // The removal and the cancel commit while the slower sync is paused.
    let mut removal = UpdateEvent::default();
    this_patch(&mut removal);
    removal.attendee_ids = Some(Some(vec![fx.attendee.to_string()]));
    fx.calendar
        .update(&fx.calendar_caller, fx.master_id, removal)
        .await
        .unwrap();
    assert!(
        !participants(&fx.pool, fx.meeting_id)
            .await
            .contains(&person)
    );
    fx.calendar
        .cancel_scoped(
            &fx.calendar_caller,
            fx.master_id,
            EditTarget {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(fx.keys[1].clone()),
            },
        )
        .await
        .unwrap();
    release.notify_one();
    tokio::time::timeout(Duration::from_secs(20), slow)
        .await
        .expect("slower request finished")
        .unwrap()
        .unwrap();
    assert!(
        !participants(&fx.pool, fx.meeting_id)
            .await
            .contains(&person)
    );
    let err = fx
        .svc
        .join_meeting(&caller(fx.org, person, OrgRole::Member), fx.meeting_id)
        .await
        .unwrap_err();
    assert!(matches!(err, MeetingError::NotFound), "got {err:?}");
    db.finish().await;
}

async fn open_meeting_count(pool: &PgPool, org: Uuid, calendar_event_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM meetings \
         WHERE org_id = $1 AND calendar_event_id = $2 AND status <> 'ended'",
    )
    .bind(org)
    .bind(calendar_event_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn linked_meeting_id(
    calendar: &EventService,
    caller: &achilles_calendar::Caller,
    event_id: Uuid,
) -> Uuid {
    let ev = calendar.get(caller, event_id).await.unwrap();
    ev.conference.expect("linked")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap()
}

/// Behaviour 7 (series, removal's delivery lands last): a removal commits
/// and pauses in its delivery while the add re-stores the same meeting; the
/// late delivery must not end it, and exactly one meeting is open.
#[tokio::test]
async fn off_then_on_series_remove_first_stores_one_open_meeting() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    let first_meeting = fx.meeting_id;
    let pausing = Arc::new(PauseDeliverProvisioner {
        inner: bound_provisioner(&fx.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        paused: AtomicBool::new(false),
    });
    fx.calendar = calendar_with(&fx.pool, pausing.clone());
    let remove_calendar = fx.calendar.clone();
    let remove_caller = fx.calendar_caller.clone();
    let remove_master = fx.master_id;
    let entered = pausing.entered.clone();
    let release = pausing.release.clone();
    let removal = tokio::spawn(async move {
        remove_calendar
            .remove_conference(&remove_caller, remove_master)
            .await
    });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("removal entered delivery");
    // The add lands while the removal's delivery is paused: it re-stores the
    // same meeting's link.
    let plain = calendar_with(&fx.pool, bound_provisioner(&fx.pool));
    let added = plain
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let stored: Uuid = added.conference.expect("stored")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(stored, first_meeting);
    release.notify_one();
    tokio::time::timeout(Duration::from_secs(20), removal)
        .await
        .expect("removal finished")
        .unwrap()
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, first_meeting).await, "idle");
    assert_eq!(meeting_cancelled_ms(&fx.pool, first_meeting).await, None);
    assert_eq!(open_meeting_count(&fx.pool, fx.org, fx.master_id).await, 1);
    assert_eq!(pending_notices(&fx.pool, fx.org, first_meeting).await, 0);
    db.finish().await;
}

/// Behaviour 7 (series, add provisions first): the removal lands before the
/// store, the add answers 409 without storing the ended meeting, and the
/// retry stores a new open meeting; exactly one meeting is open.
#[tokio::test]
async fn off_then_on_series_add_first_conflicts_then_retry_stores_open_meeting() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    let first_meeting = fx.meeting_id;
    let pausing = Arc::new(PauseProvisionProvisioner {
        inner: bound_provisioner(&fx.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        mode: AtomicUsize::new(2),
        paused: AtomicBool::new(false),
    });
    fx.calendar = calendar_with(&fx.pool, pausing.clone());
    let add_calendar = fx.calendar.clone();
    let add_caller = fx.calendar_caller.clone();
    let add_master = fx.master_id;
    let entered = pausing.entered.clone();
    let release = pausing.release.clone();
    let add =
        tokio::spawn(async move { add_calendar.add_conference(&add_caller, add_master).await });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("add entered provision");
    let plain = calendar_with(&fx.pool, bound_provisioner(&fx.pool));
    plain
        .remove_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, first_meeting).await, "ended");
    release.notify_one();
    let result = tokio::time::timeout(Duration::from_secs(20), add)
        .await
        .expect("add finished")
        .unwrap();
    assert!(
        result.is_err(),
        "the stale add must not store the ended meeting"
    );
    let plain2 = calendar_with(&fx.pool, bound_provisioner(&fx.pool));
    plain2
        .add_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    let stored = linked_meeting_id(&plain2, &fx.calendar_caller, fx.master_id).await;
    assert_ne!(stored, first_meeting);
    assert_eq!(meeting_status(&fx.pool, stored).await, "idle");
    assert_eq!(meeting_cancelled_ms(&fx.pool, stored).await, None);
    assert_eq!(open_meeting_count(&fx.pool, fx.org, fx.master_id).await, 1);
    db.finish().await;
}

/// Behaviour 7 (occurrence, removal completes first): a `this` PATCH turning
/// the occurrence's meeting off lands while the add is paused; the add then
/// provisions for the stored row and stores one open meeting.
#[tokio::test]
async fn off_then_on_occurrence_remove_first_stores_one_open_meeting() {
    let db = TestDb::new().await;
    let mut own = own_fixture_inner(&db.pool, false).await;
    let pausing = Arc::new(PauseProvisionProvisioner {
        inner: bound_provisioner(&own.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        mode: AtomicUsize::new(1),
        paused: AtomicBool::new(false),
    });
    own.rebind(pausing.clone());
    let add_calendar = own.calendar.clone();
    let add_caller = own.calendar_caller.clone();
    let add_master = own.master_id;
    let add_key = own.keys[1].clone();
    let entered = pausing.entered.clone();
    let release = pausing.release.clone();
    let add = tokio::spawn(async move {
        add_calendar
            .add_occurrence_conference(&add_caller, add_master, Some(add_key.as_str()))
            .await
    });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("add entered provision");
    // Turning it off: a `this` PATCH with no link stores the occurrence row
    // without a meeting while the add is paused.
    let plain = calendar_with(&own.pool, bound_provisioner(&own.pool));
    plain
        .update(
            &own.calendar_caller,
            own.master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(own.keys[1].clone()),
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    release.notify_one();
    let added = tokio::time::timeout(Duration::from_secs(20), add)
        .await
        .expect("add finished")
        .unwrap()
        .unwrap();
    let stored: Uuid = added.conference.expect("stored")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(meeting_status(&own.pool, stored).await, "idle");
    assert_eq!(meeting_cancelled_ms(&own.pool, stored).await, None);
    let ex_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM calendar_events WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NULL",
    )
    .bind(own.org)
    .bind(own.master_id)
    .fetch_one(&own.pool)
    .await
    .unwrap();
    assert_eq!(open_meeting_count(&own.pool, own.org, ex_id).await, 1);
    db.finish().await;
}

/// Behaviour 7 (occurrence, add provisions first): the provisioned meeting
/// is ended by its `NotStored` notice before the store; the guard rejects
/// it, the add provisions again, and one open meeting is stored.
#[tokio::test]
async fn off_then_on_occurrence_guard_rejects_ended_provision_and_restores() {
    let db = TestDb::new().await;
    let mut own = own_fixture_inner(&db.pool, false).await;
    let pausing = Arc::new(PauseProvisionProvisioner {
        inner: bound_provisioner(&own.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        mode: AtomicUsize::new(2),
        paused: AtomicBool::new(false),
    });
    own.rebind(pausing.clone());
    let add_calendar = own.calendar.clone();
    let add_caller = own.calendar_caller.clone();
    let add_master = own.master_id;
    let add_key = own.keys[1].clone();
    let entered = pausing.entered.clone();
    let release = pausing.release.clone();
    let add = tokio::spawn(async move {
        add_calendar
            .add_occurrence_conference(&add_caller, add_master, Some(add_key.as_str()))
            .await
    });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("add entered provision");
    // The `NotStored` job ends the provisioned idle meeting before the store.
    let provisioned: Uuid = sqlx::query_scalar(
        "SELECT id FROM meetings WHERE org_id = $1 AND status <> 'ended' ORDER BY created_at DESC LIMIT 1",
    )
    .bind(own.org)
    .fetch_one(&own.pool)
    .await
    .unwrap();
    run_notices(&own.pool, own.org, 3600).await;
    assert_eq!(meeting_status(&own.pool, provisioned).await, "ended");
    release.notify_one();
    let added = tokio::time::timeout(Duration::from_secs(20), add)
        .await
        .expect("add finished")
        .unwrap()
        .unwrap();
    let stored: Uuid = added.conference.expect("stored")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_ne!(stored, provisioned);
    assert_eq!(meeting_status(&own.pool, stored).await, "idle");
    assert_eq!(meeting_cancelled_ms(&own.pool, stored).await, None);
    assert_eq!(meeting_status(&own.pool, provisioned).await, "ended");
    db.finish().await;
}

async fn create_unlinked_event(
    attendee: Uuid,
    calendar: &EventService,
    caller: &achilles_calendar::Caller,
) -> Uuid {
    let ev = calendar
        .create(
            caller,
            CreateEvent {
                title: "Unstored provision".to_owned(),
                attendee_ids: Some(vec![attendee.to_string()]),
                is_all_day: Some(false),
                start_local: Some("2027-01-06T14:00:00".to_owned()),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(60),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    ev.id
}

/// Behaviour 8: a provision whose calendar transaction never happens is
/// ended once its 60-second notice runs.
#[tokio::test]
async fn provision_never_stored_ends_when_not_stored_notice_runs() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let event_id = create_unlinked_event(fx.attendee, &fx.calendar, &fx.calendar_caller).await;
    let port = bound_provisioner(&fx.pool);
    let link = port
        .provision(ProvisionConferenceRequest {
            org_id: fx.org,
            host_user_id: fx.host,
            calendar_event_id: event_id,
            title: "Unstored provision".to_owned(),
            attendee_user_ids: vec![fx.attendee],
        })
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, link.meeting_id).await, "idle");
    assert_eq!(
        pending_not_stored(&fx.pool, fx.org, link.meeting_id).await,
        1
    );
    run_notices(&fx.pool, fx.org, 120).await;
    assert_eq!(meeting_status(&fx.pool, link.meeting_id).await, "ended");
    db.finish().await;
}

/// Behaviour 8: a never-stored meeting somebody is in is ended on the first
/// look after the call closes.
#[tokio::test]
async fn provision_never_stored_live_ends_on_first_look_after_close() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let event_id = create_unlinked_event(fx.attendee, &fx.calendar, &fx.calendar_caller).await;
    let port = bound_provisioner(&fx.pool);
    let link = port
        .provision(ProvisionConferenceRequest {
            org_id: fx.org,
            host_user_id: fx.host,
            calendar_event_id: event_id,
            title: "Unstored provision".to_owned(),
            attendee_user_ids: vec![fx.attendee],
        })
        .await
        .unwrap();
    let meeting_id = link.meeting_id;
    fx.svc()
        .join_meeting(&fx.host_caller(), meeting_id)
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, meeting_id).await, "live");
    run_notices(&fx.pool, fx.org, 120).await;
    assert_eq!(meeting_status(&fx.pool, meeting_id).await, "live");
    assert_eq!(pending_not_stored(&fx.pool, fx.org, meeting_id).await, 1);
    fx.svc()
        .end_meeting(&fx.host_caller(), meeting_id)
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, meeting_id).await, "idle");
    sqlx::query(
        "UPDATE scheduled_jobs SET run_at = now() - interval '10 seconds' \
         WHERE org_id = $1 AND kind = $2 AND status = 'pending'",
    )
    .bind(fx.org)
    .bind(KIND_CALENDAR_NOTICE)
    .execute(&fx.pool)
    .await
    .unwrap();
    run_notices(&fx.pool, fx.org, 0).await;
    assert_eq!(meeting_status(&fx.pool, meeting_id).await, "ended");
    db.finish().await;
}

/// Behaviour 8: a stored meeting has no `NotStored` notice left.
#[tokio::test]
async fn stored_meeting_has_no_not_stored_notice_left() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    assert_eq!(pending_not_stored(&fx.pool, fx.org, fx.meeting_id).await, 0);
    db.finish().await;
}

/// A removal of a live meeting whose first delivery fails still ends the
/// call on the retry, with a `NotStored` look due before it.
#[tokio::test]
async fn live_removal_retry_ends_call_after_not_stored_look() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    fx.join_ok(&fx.host_caller()).await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&fx.pool)));
    fx.calendar = calendar_with(&fx.pool, flaky.clone());
    flaky.arm_deliver();
    fx.calendar
        .remove_conference(&fx.calendar_caller, fx.master_id)
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "live");
    // Hold the link-removed retry back, then run a due `NotStored` look first.
    sqlx::query(
        "UPDATE scheduled_jobs SET run_at = now() + interval '1 hour' \
         WHERE org_id = $1 AND kind = $2 AND payload->>'ended' = 'linkRemoved'",
    )
    .bind(fx.org)
    .bind(KIND_CALENDAR_NOTICE)
    .execute(&fx.pool)
    .await
    .unwrap();
    let not_stored = CalendarNotice {
        meeting_id: fx.meeting_id,
        ended: Some(MeetingEnd::NotStored),
    };
    insert_due_notice(&fx.pool, fx.org, &not_stored, now_ms(&fx.pool).await - 1000).await;
    run_notices(&fx.pool, fx.org, 0).await;
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "live");
    sqlx::query(
        "UPDATE scheduled_jobs SET run_at = now() - interval '10 seconds' \
         WHERE org_id = $1 AND kind = $2 AND payload->>'ended' = 'linkRemoved'",
    )
    .bind(fx.org)
    .bind(KIND_CALENDAR_NOTICE)
    .execute(&fx.pool)
    .await
    .unwrap();
    run_notices(&fx.pool, fx.org, 0).await;
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    // The rescheduled `NotStored` look afterwards changes nothing.
    run_notices(&fx.pool, fx.org, 3600).await;
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    db.finish().await;
}

/// A series with a live meeting and one cancelled occurrence: an `all` PATCH
/// dropping the link fails its delivery, the whole series is deleted, the
/// DELETE is repeated, and the call then ends.
#[tokio::test]
async fn repeated_delete_after_failed_link_drop_ends_live_call() {
    let db = TestDb::new().await;
    let mut fx = series_fixture(&db.pool, -1_460, 5, 60).await;
    fx.svc
        .join_meeting(&caller(fx.org, fx.host, OrgRole::Member), fx.meeting_id)
        .await
        .unwrap();
    fx.cancel_this(1).await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&fx.pool)));
    fx.calendar = calendar_with(&fx.pool, flaky.clone());
    flaky.arm_deliver();
    fx.calendar
        .update(
            &fx.calendar_caller,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "live");
    assert_eq!(meeting_cancelled_ms(&fx.pool, fx.meeting_id).await, None);
    let all = EditTarget {
        edit_scope: Some("all".to_owned()),
        instance_start: None,
    };
    fx.calendar
        .cancel_scoped(&fx.calendar_caller, fx.master_id, all.clone())
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "live");
    // The repeated DELETE reaches the tombstone's link as a removal and ends
    // the call at once, before any job runs.
    fx.calendar
        .cancel_scoped(&fx.calendar_caller, fx.master_id, all)
        .await
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    assert_eq!(meeting_cancelled_ms(&fx.pool, fx.meeting_id).await, None);
    run_notices(&fx.pool, fx.org, 3600).await;
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    db.finish().await;
}

/// `DELETE` sent twice, the second time after the first notice failed: the
/// meeting ends at once on the repeat.
#[tokio::test]
async fn repeated_delete_ends_meeting_at_once_after_failed_first_notice() {
    let db = TestDb::new().await;
    let mut fx = single_fixture(&db.pool).await;
    let flaky = Arc::new(FlakyProvisioner::new(bound_provisioner(&fx.pool)));
    fx.calendar = calendar_with(&fx.pool, flaky.clone());
    flaky.arm_deliver();
    fx.cancel_single().await;
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "idle");
    fx.cancel_single().await;
    assert_eq!(meeting_status(&fx.pool, fx.meeting_id).await, "ended");
    assert!(
        meeting_cancelled_ms(&fx.pool, fx.meeting_id)
            .await
            .is_some()
    );
    db.finish().await;
}

/// Waits until at least `count` backends other than the excluded ones block
/// on `holder_pid`, read from `pg_blocking_pids` on the observer connection.
async fn wait_for_blocked_count(
    observer: &mut sqlx::PgConnection,
    holder_pid: i32,
    exclude: &[i32],
    count: usize,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let rows: Vec<(i32, Vec<i32>)> = sqlx::query_as(
            "SELECT blocked.pid, pg_blocking_pids(blocked.pid) FROM pg_stat_activity blocked \
             WHERE blocked.datname = current_database()",
        )
        .fetch_all(&mut *observer)
        .await
        .unwrap();
        let blocked = rows
            .iter()
            .filter(|(pid, blockers)| !exclude.contains(pid) && blockers.contains(&holder_pid))
            .count();
        if blocked >= count {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {count} blocked backends; waits: {rows:?}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// After a store of a link no pending `NotStored` row is left for the stored
/// meeting, also when the handler was running while the store waited.
#[tokio::test]
async fn no_pending_not_stored_after_store_when_handler_was_running() {
    let db = TestDb::new().await;
    let fx = single_fixture(&db.pool).await;
    let event_id = create_unlinked_event(fx.attendee, &fx.calendar, &fx.calendar_caller).await;
    let port = bound_provisioner(&fx.pool);
    let link = port
        .provision(ProvisionConferenceRequest {
            org_id: fx.org,
            host_user_id: fx.host,
            calendar_event_id: event_id,
            title: "Unstored provision".to_owned(),
            attendee_user_ids: vec![fx.attendee],
        })
        .await
        .unwrap();
    let provisioned = link.meeting_id;
    // The observer and the lock holder use their own small pool: the fixture
    // pool (four connections) must still serve the handler and the storing
    // request at the same time.
    use std::str::FromStr;
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let options = sqlx::postgres::PgConnectOptions::from_str(&url)
        .unwrap()
        .database(db.db_name());
    let side_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options)
        .await
        .unwrap();
    let mut observer = side_pool.acquire().await.unwrap();
    let observer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *observer)
        .await
        .unwrap();
    // Hold the meeting row lock: the due `NotStored` handler queues on it.
    let mut holder = side_pool.begin().await.unwrap();
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(provisioned)
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    let job_pool = fx.pool.clone();
    let job_org = fx.org;
    let job_task = tokio::spawn(async move { run_notices(&job_pool, job_org, 3600).await });
    wait_for_blocked_count(&mut observer, holder_pid, &[holder_pid, observer_pid], 1).await;
    // The storing request pauses before its provision, then both proceed
    // while the handler is still queued on the meeting lock.
    let pausing = Arc::new(PauseProvisionProvisioner {
        inner: bound_provisioner(&fx.pool),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        mode: AtomicUsize::new(1),
        paused: AtomicBool::new(false),
    });
    let add_calendar = calendar_with(&fx.pool, pausing.clone());
    let add_caller = fx.calendar_caller.clone();
    let entered = pausing.entered.clone();
    let release = pausing.release.clone();
    let add_task =
        tokio::spawn(async move { add_calendar.add_conference(&add_caller, event_id).await });
    tokio::time::timeout(Duration::from_secs(20), entered.notified())
        .await
        .expect("add entered provision");
    holder.commit().await.unwrap();
    release.notify_one();
    let job_report = tokio::time::timeout(Duration::from_secs(30), job_task)
        .await
        .expect("job finished")
        .unwrap();
    assert!(job_report.succeeded >= 1);
    let added = tokio::time::timeout(Duration::from_secs(30), add_task)
        .await
        .expect("add finished")
        .unwrap()
        .unwrap();
    let stored: Uuid = added.conference.expect("stored")["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(meeting_status(&fx.pool, stored).await, "idle");
    assert_eq!(meeting_cancelled_ms(&fx.pool, stored).await, None);
    assert_eq!(pending_not_stored(&fx.pool, fx.org, stored).await, 0);
    assert_eq!(open_meeting_count(&fx.pool, fx.org, event_id).await, 1);
    drop(observer);
    drop(side_pool);
    db.finish().await;
}
