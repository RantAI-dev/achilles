//! PostgreSQL tests for one occurrence losing or regaining its Achilles meeting
//! (behaviours 7 to 14 in plan76): a `this` patch carrying `conference: null`, echoing the
//! master's link, switching provider, or becoming `ooo` touches only that occurrence's row,
//! and master add/remove propagate to series rows by the stored-link rules.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use achilles_calendar::{
    CalendarError, Caller, ContactsError, CreateEvent, EditTarget, EventService, UpdateEvent,
};
use achilles_core::meetings::{
    BoxFuture, ConferenceError, ConferenceLink, ConferenceProvisioner, ProvisionConferenceRequest,
};
use serde_json::{Value, json};
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

#[derive(Clone, Debug)]
pub(crate) enum ProvisionCall {
    Provision(ProvisionConferenceRequest),
    Cancel {
        #[allow(dead_code, reason = "recorded for call inspection")]
        org_id: Uuid,
        meeting_id: Uuid,
    },
    EventCancelled {
        #[allow(dead_code, reason = "recorded for call inspection")]
        org_id: Uuid,
        meeting_id: Uuid,
    },
}

pub(crate) struct FakeProvisioner {
    calls: Mutex<Vec<ProvisionCall>>,
    meetings: Mutex<HashMap<Uuid, Uuid>>,
}

impl FakeProvisioner {
    pub(crate) fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            meetings: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn calls(&self) -> Vec<ProvisionCall> {
        self.calls.lock().unwrap().clone()
    }

    pub(crate) fn clear_calls(&self) {
        self.calls.lock().unwrap().clear();
    }
}

impl ConferenceProvisioner for FakeProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        Box::pin(async move {
            let meeting_id = {
                let mut map = self.meetings.lock().unwrap();
                *map.entry(request.calendar_event_id)
                    .or_insert_with(Uuid::now_v7)
            };
            self.calls
                .lock()
                .unwrap()
                .push(ProvisionCall::Provision(request));
            Ok(ConferenceLink {
                meeting_id,
                join_url: format!("http://web.allowed.test/meetings/{meeting_id}"),
            })
        })
    }

    fn cancel<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move {
            self.calls
                .lock()
                .unwrap()
                .push(ProvisionCall::Cancel { org_id, meeting_id });
            Ok(())
        })
    }

    fn event_cancelled<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        Box::pin(async move {
            self.calls
                .lock()
                .unwrap()
                .push(ProvisionCall::EventCancelled { org_id, meeting_id });
            Ok(())
        })
    }
}

pub(crate) async fn member(pool: &sqlx::PgPool, org_id: Uuid) -> Caller {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
    .bind("Member")
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(user_id)
    .execute(pool)
    .await
    .unwrap();
    Caller {
        user_id,
        org_id,
        role: achilles_auth::OrgRole::Member,
        request_id: None,
    }
}

fn timed(title: &str, attendee_ids: Vec<String>) -> CreateEvent {
    CreateEvent {
        title: title.to_owned(),
        attendee_ids: Some(attendee_ids),
        is_all_day: Some(false),
        start_local: Some("2027-01-06T14:00:00".to_owned()),
        time_zone: Some("UTC".to_owned()),
        duration_minutes: Some(60),
        ..Default::default()
    }
}

/// Instance keys of the five weekly occurrences of `timed` series used below.
pub(crate) const OCC: [&str; 5] = [
    "2027-01-06T14:00:00.000Z",
    "2027-01-13T14:00:00.000Z",
    "2027-01-20T14:00:00.000Z",
    "2027-01-27T14:00:00.000Z",
    "2027-02-03T14:00:00.000Z",
];

pub(crate) fn meeting_id_of(conf: &Option<Value>) -> Uuid {
    let raw = conf
        .as_ref()
        .unwrap()
        .get("meetingId")
        .unwrap()
        .as_str()
        .unwrap();
    Uuid::parse_str(raw).unwrap()
}

fn zoom() -> Value {
    json!({ "provider": "zoom", "url": "https://zoom.example.test/j/123" })
}

/// A weekly series with its Achilles meeting already linked to the master.
pub(crate) async fn linked_series(
    svc: &EventService,
    owner: &Caller,
    attendee_ids: Vec<String>,
) -> (achilles_calendar::CalendarEvent, Value, Uuid) {
    let mut input = timed("Weekly sync", attendee_ids);
    input.rrule = Some("FREQ=WEEKLY;COUNT=5".to_owned());
    let master = svc.create(owner, input).await.unwrap();
    let linked = svc.add_conference(owner, master.id).await.unwrap();
    let meeting_id = meeting_id_of(&linked.conference);
    let conf = linked.conference.clone().unwrap();
    (linked, conf, meeting_id)
}

pub(crate) async fn conf_of(svc: &EventService, owner: &Caller, id: Uuid) -> Option<Value> {
    svc.get(owner, id).await.unwrap().conference
}

pub(crate) fn this_patch(index: usize) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some("this".to_owned()),
        instance_start: Some(OCC[index].to_owned()),
        ..Default::default()
    }
}

fn assert_no_provisioner_calls(fake: &FakeProvisioner) {
    assert!(
        fake.calls().is_empty(),
        "provisioner must not be called, got {:?}",
        fake.calls()
    );
}

fn assert_conference_forgery(err: &CalendarError) {
    assert!(
        matches!(
            err,
            CalendarError::Contacts(ContactsError::Invalid(fields))
                if fields.iter().any(|f| f.field == "/conference" && f.code == "invalid")
        ),
        "expected 400 invalid on /conference, got {err:?}"
    );
}

async fn audit_count(db_pool: &sqlx::PgPool, org_id: Uuid, object_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.event_updated' AND object_id = $2",
    )
    .bind(org_id)
    .bind(object_id)
    .fetch_one(db_pool)
    .await
    .unwrap()
}

pub(crate) async fn row_conference(
    db_pool: &sqlx::PgPool,
    org_id: Uuid,
    id: Uuid,
) -> Option<Value> {
    sqlx::query_scalar("SELECT conference FROM calendar_events WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(id)
        .fetch_one(db_pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn drop_on_virtual_occurrence_clears_only_that_row_and_later_edits_keep_it_dropped() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    // Another occurrence already holds an exception row with the series link.
    let other = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("Other occurrence".to_owned())),
                ..this_patch(2)
            },
        )
        .await
        .unwrap();
    assert_eq!(other.conference, Some(master_conf.clone()));

    fake.clear_calls();
    let dropped = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(dropped.conference, None);
    assert_eq!(
        conf_of(&svc, &owner, master.id).await,
        Some(master_conf.clone())
    );
    assert_eq!(
        conf_of(&svc, &owner, other.id).await,
        Some(master_conf.clone())
    );
    assert_no_provisioner_calls(&fake);

    // Editing the dropped occurrence twice keeps it without a meeting.
    let retitled = svc
        .update(
            &owner,
            dropped.id,
            UpdateEvent {
                title: Some(Some("Moved once".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(retitled.conference, None);
    let retimed = svc
        .update(
            &owner,
            dropped.id,
            UpdateEvent {
                start_local: Some(Some("2027-01-13T15:30:00".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(retimed.conference, None);
    assert_no_provisioner_calls(&fake);
    assert_eq!(conf_of(&svc, &owner, master.id).await, Some(master_conf));
}

#[tokio::test]
async fn drop_on_existing_exception_by_master_id_and_by_own_id() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    let ex_by_master = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("First".to_owned())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    let ex_by_own = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("Second".to_owned())),
                ..this_patch(2)
            },
        )
        .await
        .unwrap();

    fake.clear_calls();
    let by_master = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(by_master.id, ex_by_master.id);
    assert_eq!(by_master.conference, None);

    let by_own = svc
        .update(
            &owner,
            ex_by_own.id,
            UpdateEvent {
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(by_own.conference, None);
    assert_no_provisioner_calls(&fake);
    assert_eq!(conf_of(&svc, &owner, master.id).await, Some(master_conf));
}

#[tokio::test]
async fn later_title_time_and_attendee_edits_of_dropped_occurrence_leave_series_and_roster_alone() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att1 = member(&db.pool, org_id).await;
    let att2 = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att1.user_id.to_string()]).await;
    let master_attendees: Vec<Uuid> = svc
        .get(&owner, master.id)
        .await
        .unwrap()
        .attendees
        .iter()
        .map(|a| a.user_id)
        .collect();

    let dropped = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    fake.clear_calls();

    let titled = svc
        .update(
            &owner,
            dropped.id,
            UpdateEvent {
                title: Some(Some("Renamed occurrence".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(titled.conference, None);
    assert_no_provisioner_calls(&fake);

    let timed_patch = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                start_local: Some(Some("2027-01-13T16:00:00".to_owned())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(timed_patch.conference, None);
    assert_no_provisioner_calls(&fake);

    let attended = svc
        .update(
            &owner,
            dropped.id,
            UpdateEvent {
                attendee_ids: Some(Some(vec![
                    att1.user_id.to_string(),
                    att2.user_id.to_string(),
                ])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(attended.conference, None);
    assert_no_provisioner_calls(&fake);

    let master_after = svc.get(&owner, master.id).await.unwrap();
    assert_eq!(master_after.conference, Some(master_conf));
    assert_eq!(master_after.title, "Weekly sync");
    let master_attendees_after: Vec<Uuid> =
        master_after.attendees.iter().map(|a| a.user_id).collect();
    assert_eq!(master_attendees_after, master_attendees);
}

#[tokio::test]
async fn exception_patch_accepts_stored_or_master_link_and_refuses_any_other_meeting_id() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    fake.clear_calls();
    // Virtual occurrence echoing the master's link, with a title change so it writes a row.
    let virtual_ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("Echo virtual".to_owned())),
                conference: Some(Some(master_conf.clone())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(virtual_ex.conference, Some(master_conf.clone()));

    // Dropped occurrence given the series meeting back by master id, then by its own id for
    // the next occurrence.
    let dropped1 = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(dropped1.conference, None);
    let restored_by_master = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(Some(master_conf.clone())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(restored_by_master.conference, Some(master_conf.clone()));

    let dropped2 = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(2)
            },
        )
        .await
        .unwrap();
    let restored_by_own = svc
        .update(
            &owner,
            dropped2.id,
            UpdateEvent {
                conference: Some(Some(master_conf.clone())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(restored_by_own.conference, Some(master_conf.clone()));
    assert_no_provisioner_calls(&fake);

    // A foreign meeting id is refused on every exception path.
    let forged = json!({
        "provider": "achilles",
        "meetingId": Uuid::now_v7().to_string(),
        "joinUrl": "http://web.allowed.test/meetings/forged",
    });
    let err = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(Some(forged.clone())),
                ..this_patch(3)
            },
        )
        .await
        .unwrap_err();
    assert_conference_forgery(&err);
    let err = svc
        .update(
            &owner,
            restored_by_master.id,
            UpdateEvent {
                conference: Some(Some(forged)),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_conference_forgery(&err);

    // The right meeting id with another joinUrl is not the stored object, so it is refused.
    let mut wrong_url = master_conf.clone();
    wrong_url["joinUrl"] = json!("https://evil.example.test/meetings/stolen");
    let err = svc
        .update(
            &owner,
            restored_by_master.id,
            UpdateEvent {
                conference: Some(Some(wrong_url.clone())),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_conference_forgery(&err);
    let err = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(Some(wrong_url)),
                ..this_patch(3)
            },
        )
        .await
        .unwrap_err();
    assert_conference_forgery(&err);

    assert_eq!(
        conf_of(&svc, &owner, restored_by_master.id).await,
        Some(master_conf)
    );
    assert_no_provisioner_calls(&fake);
}

#[tokio::test]
async fn exception_patch_refuses_the_old_link_after_the_masters_link_is_gone() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());

    // Virtual occurrence: the master link was removed, so echoing the old object is forgery.
    let (master, master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;
    svc.remove_conference(&owner, master.id).await.unwrap();
    fake.clear_calls();
    let err = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(Some(master_conf.clone())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap_err();
    assert_conference_forgery(&err);
    assert_no_provisioner_calls(&fake);

    // Existing exception: same refusal by its own id.
    let (master2, master2_conf, _m2) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;
    let ex = svc
        .update(
            &owner,
            master2.id,
            UpdateEvent {
                title: Some(Some("Kept exception".to_owned())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    svc.remove_conference(&owner, master2.id).await.unwrap();
    fake.clear_calls();
    let err = svc
        .update(
            &owner,
            ex.id,
            UpdateEvent {
                conference: Some(Some(master2_conf)),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_conference_forgery(&err);
    assert_eq!(conf_of(&svc, &owner, ex.id).await, None);
    assert_no_provisioner_calls(&fake);
}

#[tokio::test]
async fn occurrence_changed_to_other_provider_changes_only_its_own_row() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    fake.clear_calls();
    let zoomed = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(Some(zoom())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(zoomed.conference, Some(zoom()));

    let teams = json!({ "provider": "teams", "url": "https://teams.example.test/x" });
    let other = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("Still linked".to_owned())),
                ..this_patch(2)
            },
        )
        .await
        .unwrap();
    let switched = svc
        .update(
            &owner,
            other.id,
            UpdateEvent {
                conference: Some(Some(teams.clone())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(switched.conference, Some(teams));
    assert_eq!(conf_of(&svc, &owner, zoomed.id).await, Some(zoom()));
    assert_eq!(conf_of(&svc, &owner, master.id).await, Some(master_conf));
    assert_no_provisioner_calls(&fake);
}

#[tokio::test]
async fn occurrence_becoming_ooo_loses_achilles_link_and_cancels_nothing() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    fake.clear_calls();
    // Virtual occurrence becoming ooo, with and without echoing the link.
    let virtual_ooo = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(virtual_ooo.kind, "ooo");
    assert_eq!(virtual_ooo.conference, None);

    let echo_virtual = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                conference: Some(Some(master_conf.clone())),
                ..this_patch(2)
            },
        )
        .await
        .unwrap();
    assert_eq!(echo_virtual.kind, "ooo");
    assert_eq!(echo_virtual.conference, None);

    // Existing exception becoming ooo, with and without echoing the link.
    let ex3 = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("Third".to_owned())),
                ..this_patch(3)
            },
        )
        .await
        .unwrap();
    let existing_ooo = svc
        .update(
            &owner,
            ex3.id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(existing_ooo.conference, None);

    let ex4 = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("Fourth".to_owned())),
                ..this_patch(4)
            },
        )
        .await
        .unwrap();
    let echo_existing = svc
        .update(
            &owner,
            ex4.id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                conference: Some(Some(master_conf.clone())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(echo_existing.conference, None);
    assert_no_provisioner_calls(&fake);
    assert_eq!(
        conf_of(&svc, &owner, master.id).await,
        Some(master_conf.clone())
    );

    // Another provider's link stays when its occurrence becomes ooo.
    let zoomed = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(Some(zoom())),
                ..this_patch(0)
            },
        )
        .await
        .unwrap();
    let zoom_ooo = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..this_patch(0)
            },
        )
        .await
        .unwrap();
    assert_eq!(zoom_ooo.id, zoomed.id);
    assert_eq!(zoom_ooo.kind, "ooo");
    assert_eq!(zoom_ooo.conference, Some(zoom()));
    assert_no_provisioner_calls(&fake);
    assert_eq!(conf_of(&svc, &owner, master.id).await, Some(master_conf));
}

#[tokio::test]
async fn ooo_echo_of_the_link_on_a_linkless_occurrence_is_a_noop_without_audit() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    let ooo_ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(ooo_ex.conference, None);

    fake.clear_calls();
    let audits_before = audit_count(&db.pool, org_id, ooo_ex.id).await;
    let master_audits_before = audit_count(&db.pool, org_id, master.id).await;

    let echoed = svc
        .update(
            &owner,
            ooo_ex.id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                conference: Some(Some(master_conf.clone())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(echoed.kind, "ooo");
    assert_eq!(echoed.conference, None);
    assert_eq!(
        audit_count(&db.pool, org_id, ooo_ex.id).await,
        audits_before
    );

    // The same echo addressed through the master is a no-op too.
    let echoed_via_master = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                conference: Some(Some(master_conf)),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(echoed_via_master.conference, None);
    assert_eq!(
        audit_count(&db.pool, org_id, master.id).await,
        master_audits_before
    );
    assert_no_provisioner_calls(&fake);
}

#[tokio::test]
async fn remove_on_master_clears_only_rows_naming_the_removed_meeting() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, _master_conf, meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    let linked_ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("Linked".to_owned())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    let dropped_ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(2)
            },
        )
        .await
        .unwrap();
    let zoom_ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(Some(zoom())),
                ..this_patch(3)
            },
        )
        .await
        .unwrap();
    // A tombstone copying the series link.
    svc.cancel_scoped(
        &owner,
        master.id,
        EditTarget {
            edit_scope: Some("this".to_owned()),
            instance_start: Some(OCC[4].to_owned()),
        },
    )
    .await
    .unwrap();

    fake.clear_calls();
    svc.remove_conference(&owner, master.id).await.unwrap();
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::Cancel { meeting_id, .. }] if *meeting_id == meeting
    ));
    assert_eq!(conf_of(&svc, &owner, master.id).await, None);
    assert_eq!(conf_of(&svc, &owner, linked_ex.id).await, None);
    assert_eq!(conf_of(&svc, &owner, dropped_ex.id).await, None);
    assert_eq!(conf_of(&svc, &owner, zoom_ex.id).await, Some(zoom()));
    let tombstone_conf: Option<Value> = sqlx::query_scalar(
        "SELECT conference FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(org_id)
    .bind(master.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(tombstone_conf, None);
}

#[tokio::test]
async fn first_add_links_plain_exceptions_and_tombstones_but_not_ooo_rows() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());

    let mut input = timed("Weekly sync", vec![att.user_id.to_string()]);
    input.rrule = Some("FREQ=WEEKLY;COUNT=5".to_owned());
    let master = svc.create(&owner, input).await.unwrap();

    let plain_ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("Plain".to_owned())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    let ooo_ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..this_patch(3)
            },
        )
        .await
        .unwrap();
    svc.cancel_scoped(
        &owner,
        master.id,
        EditTarget {
            edit_scope: Some("this".to_owned()),
            instance_start: Some(OCC[2].to_owned()),
        },
    )
    .await
    .unwrap();

    fake.clear_calls();
    let linked = svc.add_conference(&owner, master.id).await.unwrap();
    let master_conf = linked.conference.clone().unwrap();
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::Provision(req)] if req.calendar_event_id == master.id
    ));
    assert_eq!(
        conf_of(&svc, &owner, plain_ex.id).await,
        Some(master_conf.clone())
    );
    let ooo_after = svc.get(&owner, ooo_ex.id).await.unwrap();
    assert_eq!(ooo_after.kind, "ooo");
    assert_eq!(ooo_after.conference, None);
    let tombstone_conf: Option<Value> = sqlx::query_scalar(
        "SELECT conference FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(org_id)
    .bind(master.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(tombstone_conf, Some(master_conf));
}

#[tokio::test]
async fn repeated_add_relinks_nothing_dropped_switched_or_ooo() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    let dropped_ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    let zoom_ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(Some(zoom())),
                ..this_patch(2)
            },
        )
        .await
        .unwrap();
    let ooo_source = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(Some(zoom())),
                ..this_patch(3)
            },
        )
        .await
        .unwrap();
    let ooo_ex = svc
        .update(
            &owner,
            ooo_source.id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(ooo_ex.conference, Some(zoom()));
    let plain_ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("Plain".to_owned())),
                ..this_patch(4)
            },
        )
        .await
        .unwrap();

    fake.clear_calls();
    let relinked = svc.add_conference(&owner, master.id).await.unwrap();
    assert_eq!(relinked.conference, Some(master_conf.clone()));
    assert!(
        fake.calls()
            .iter()
            .all(|c| matches!(c, ProvisionCall::Provision(_))),
        "repeated add must cancel nothing, got {:?}",
        fake.calls()
    );
    assert_eq!(conf_of(&svc, &owner, dropped_ex.id).await, None);
    assert_eq!(conf_of(&svc, &owner, zoom_ex.id).await, Some(zoom()));
    let ooo_after = svc.get(&owner, ooo_ex.id).await.unwrap();
    assert_eq!(ooo_after.kind, "ooo");
    assert_eq!(ooo_after.conference, Some(zoom()));
    assert_eq!(conf_of(&svc, &owner, plain_ex.id).await, Some(master_conf));
}

#[tokio::test]
async fn tombstone_naming_an_earlier_meeting_follows_the_new_link_on_add() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());

    let mut input = timed("Weekly sync", vec![att.user_id.to_string()]);
    input.rrule = Some("FREQ=WEEKLY;COUNT=5".to_owned());
    let master = svc.create(&owner, input).await.unwrap();
    let first = svc.add_conference(&owner, master.id).await.unwrap();
    let first_conf = first.conference.clone().unwrap();

    svc.cancel_scoped(
        &owner,
        master.id,
        EditTarget {
            edit_scope: Some("this".to_owned()),
            instance_start: Some(OCC[3].to_owned()),
        },
    )
    .await
    .unwrap();
    // Unlinking with `all` leaves the tombstone naming the earlier meeting.
    svc.update(
        &owner,
        master.id,
        UpdateEvent {
            edit_scope: Some("all".to_owned()),
            conference: Some(None),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let tombstone_before: Option<Value> = sqlx::query_scalar(
        "SELECT conference FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(org_id)
    .bind(master.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(tombstone_before, Some(first_conf));

    // The fake re-issues the same meeting id, so name an earlier meeting directly
    // to prove the tombstone follows the new link rather than keeping its own.
    let earlier = json!({
        "provider": "achilles",
        "meetingId": Uuid::now_v7().to_string(),
        "joinUrl": "http://web.allowed.test/meetings/earlier",
    });
    sqlx::query(
        "UPDATE calendar_events SET conference = $3 \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(org_id)
    .bind(master.id)
    .bind(&earlier)
    .execute(&db.pool)
    .await
    .unwrap();

    let plain_ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("Plain".to_owned())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();

    fake.clear_calls();
    let relinked = svc.add_conference(&owner, master.id).await.unwrap();
    let new_conf = relinked.conference.clone().unwrap();
    let tombstone_after: Option<Value> = sqlx::query_scalar(
        "SELECT conference FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(org_id)
    .bind(master.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(tombstone_after, Some(new_conf.clone()));
    assert_ne!(tombstone_after, Some(earlier));
    assert_eq!(conf_of(&svc, &owner, plain_ex.id).await, Some(new_conf));
}

#[tokio::test]
async fn dropping_with_all_from_a_single_event_or_by_cancelling_still_cancels_once() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());

    // Dropping with `all`.
    let (master, _conf, meeting) = linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;
    fake.clear_calls();
    let unlinked = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(unlinked.conference, None);
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::Cancel { meeting_id, .. }] if *meeting_id == meeting
    ));

    // Dropping from a single event.
    let single = svc.create(&owner, timed("Single", vec![])).await.unwrap();
    let single_linked = svc.add_conference(&owner, single.id).await.unwrap();
    let single_meeting = meeting_id_of(&single_linked.conference);
    fake.clear_calls();
    let single_unlinked = svc
        .update(
            &owner,
            single.id,
            UpdateEvent {
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(single_unlinked.conference, None);
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::Cancel { meeting_id, .. }] if *meeting_id == single_meeting
    ));

    // Cancelling the series calls event_cancelled, not cancel.
    let (master3, _conf3, meeting3) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;
    fake.clear_calls();
    svc.cancel_scoped(
        &owner,
        master3.id,
        EditTarget {
            edit_scope: Some("all".to_owned()),
            instance_start: None,
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::EventCancelled { meeting_id, .. }] if *meeting_id == meeting3
    ));
}

#[tokio::test]
async fn following_with_null_splits_without_a_meeting_and_leaves_the_old_series_alone() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    // A dropped occurrence before the split point stays dropped under the old series.
    let dropped = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();

    fake.clear_calls();
    let new_master = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("following".to_owned()),
                instance_start: Some(OCC[2].to_owned()),
                title: Some(Some("Part two".to_owned())),
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_ne!(new_master.id, master.id);
    assert_eq!(new_master.conference, None);
    assert_eq!(conf_of(&svc, &owner, master.id).await, Some(master_conf));
    assert_no_provisioner_calls(&fake);
    assert_eq!(row_conference(&db.pool, org_id, dropped.id).await, None);
    let dropped_series: Uuid =
        sqlx::query_scalar("SELECT series_id FROM calendar_events WHERE org_id = $1 AND id = $2")
            .bind(org_id)
            .bind(dropped.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(dropped_series, master.id);

    // At the first occurrence, `following` is an `all` edit and ends the meeting.
    let (master2, _conf2, meeting2) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;
    fake.clear_calls();
    let ended = svc
        .update(
            &owner,
            master2.id,
            UpdateEvent {
                edit_scope: Some("following".to_owned()),
                instance_start: Some(OCC[0].to_owned()),
                title: Some(Some("Renamed".to_owned())),
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(ended.id, master2.id);
    assert_eq!(ended.conference, None);
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::Cancel { meeting_id, .. }] if *meeting_id == meeting2
    ));
}

#[tokio::test]
async fn all_edit_after_a_drop_gives_the_meeting_back() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());
    let (master, master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    let dropped = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                conference: Some(None),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(dropped.conference, None);

    let renamed = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                title: Some(Some("Renamed series".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(renamed.conference, Some(master_conf.clone()));

    // The live exception was reset, as titles and times are on an `all` edit.
    let remaining: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND recurrence_instance_start = $3::timestamptz \
           AND cancelled_at IS NULL",
    )
    .bind(org_id)
    .bind(master.id)
    .bind(OCC[1])
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(remaining, 0);

    // The occurrence therefore inherits the series meeting again.
    let again = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                title: Some(Some("Occurrence again".to_owned())),
                ..this_patch(1)
            },
        )
        .await
        .unwrap();
    assert_eq!(again.conference, Some(master_conf));
}
