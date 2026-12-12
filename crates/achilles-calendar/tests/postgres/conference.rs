//! PostgreSQL tests for "Add Achilles Meeting" (`EventService::add_conference`,
//! `remove_conference`, item 25 race checks, item 27 follow-ups, and D13 forgery guard).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use achilles_calendar::{
    CalendarError, Caller, ContactsError, CreateEvent, EditTarget, EventService, UpdateEvent,
};
use achilles_core::meetings::{
    BoxFuture, ConferenceError, ConferenceLink, ConferenceProvisioner, ProvisionConferenceRequest,
};
use serde_json::{Value, json};
use tokio::sync::Notify;
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

#[derive(Clone, Debug)]
enum ProvisionCall {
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

struct FakeProvisioner {
    calls: Mutex<Vec<ProvisionCall>>,
    meetings: Mutex<HashMap<Uuid, Uuid>>,
    hook: Mutex<Option<(Arc<Notify>, Arc<Notify>)>>,
}

impl FakeProvisioner {
    fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            meetings: Mutex::new(HashMap::new()),
            hook: Mutex::new(None),
        }
    }

    fn set_hook(&self, entered: Arc<Notify>, proceed: Arc<Notify>) {
        *self.hook.lock().unwrap() = Some((entered, proceed));
    }

    fn clear_hook(&self) {
        *self.hook.lock().unwrap() = None;
    }

    fn calls(&self) -> Vec<ProvisionCall> {
        self.calls.lock().unwrap().clone()
    }

    fn clear_calls(&self) {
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

            let hook = self.hook.lock().unwrap().clone();
            if let Some((entered, proceed)) = hook {
                entered.notify_one();
                proceed.notified().await;
            }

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

async fn member(pool: &sqlx::PgPool, org_id: Uuid) -> Caller {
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

fn meeting_id_of(conf: &Option<Value>) -> Uuid {
    let raw = conf
        .as_ref()
        .unwrap()
        .get("meetingId")
        .unwrap()
        .as_str()
        .unwrap();
    Uuid::parse_str(raw).unwrap()
}

#[tokio::test]
async fn second_post_returns_same_meeting_and_series_links_every_row() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());

    let mut input = timed("Weekly sync", vec![att.user_id.to_string()]);
    input.rrule = Some("FREQ=WEEKLY;COUNT=3".to_owned());
    let master = svc.create(&owner, input).await.unwrap();

    let ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some("2027-01-13T14:00:00.000Z".to_owned()),
                title: Some(Some("Weekly sync (moved)".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let first = svc.add_conference(&owner, master.id).await.unwrap();
    let second = svc.add_conference(&owner, master.id).await.unwrap();
    assert_eq!(first.conference, second.conference);

    let meeting_id = meeting_id_of(&first.conference);
    assert_eq!(
        first.conference,
        Some(json!({
            "provider": "achilles",
            "meetingId": meeting_id.to_string(),
            "joinUrl": format!("http://web.allowed.test/meetings/{meeting_id}"),
        }))
    );

    let reloaded_ex = svc.get(&owner, ex.id).await.unwrap();
    assert_eq!(reloaded_ex.conference, first.conference);
}

#[tokio::test]
async fn race_cancelled_or_ooo_between_provision_and_lock_rolls_back_and_cancels() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = Arc::new(EventService::new(db.pool.clone()).with_conference(fake.clone()));

    let ev_cancel = svc
        .create(&owner, timed("Cancel race", vec![]))
        .await
        .unwrap();
    let entered = Arc::new(Notify::new());
    let proceed = Arc::new(Notify::new());
    fake.set_hook(entered.clone(), proceed.clone());

    let svc_clone = Arc::clone(&svc);
    let owner_clone = owner.clone();
    let ev_cancel_id = ev_cancel.id;
    let handle =
        tokio::spawn(async move { svc_clone.add_conference(&owner_clone, ev_cancel_id).await });

    entered.notified().await;
    sqlx::query("UPDATE calendar_events SET cancelled_at = now() WHERE id = $1")
        .bind(ev_cancel.id)
        .execute(&db.pool)
        .await
        .unwrap();
    proceed.notify_one();

    let res = handle.await.unwrap();
    assert!(matches!(
        res,
        Err(CalendarError::Contacts(ContactsError::Conflict(_)))
    ));
    let calls = fake.calls();
    assert!(matches!(calls.last(), Some(ProvisionCall::Cancel { .. })));

    fake.clear_calls();
    let ev_ooo = svc.create(&owner, timed("OOO race", vec![])).await.unwrap();
    let entered = Arc::new(Notify::new());
    let proceed = Arc::new(Notify::new());
    fake.set_hook(entered.clone(), proceed.clone());

    let svc_clone = Arc::clone(&svc);
    let owner_clone = owner.clone();
    let ev_ooo_id = ev_ooo.id;
    let handle =
        tokio::spawn(async move { svc_clone.add_conference(&owner_clone, ev_ooo_id).await });

    entered.notified().await;
    sqlx::query("UPDATE calendar_events SET kind = 'ooo', show_as = 'ooo' WHERE id = $1")
        .bind(ev_ooo.id)
        .execute(&db.pool)
        .await
        .unwrap();
    proceed.notify_one();

    let res = handle.await.unwrap();
    assert!(matches!(
        res,
        Err(CalendarError::Contacts(ContactsError::Conflict(_)))
    ));
    let calls = fake.calls();
    assert!(matches!(calls.last(), Some(ProvisionCall::Cancel { .. })));
    assert_eq!(svc.get(&owner, ev_ooo.id).await.unwrap().conference, None);
}

#[tokio::test]
async fn race_conference_changed_rolls_back_with_409_and_cancels_unless_step1_held_it() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = Arc::new(EventService::new(db.pool.clone()).with_conference(fake.clone()));

    let ev = svc
        .create(&owner, timed("Conf race", vec![]))
        .await
        .unwrap();

    // Case 1: step 1 had None, concurrent writer sets another conference -> 409 and cancel new.
    let entered = Arc::new(Notify::new());
    let proceed = Arc::new(Notify::new());
    fake.set_hook(entered.clone(), proceed.clone());

    let svc_clone = Arc::clone(&svc);
    let owner_clone = owner.clone();
    let ev_id = ev.id;
    let handle = tokio::spawn(async move { svc_clone.add_conference(&owner_clone, ev_id).await });

    entered.notified().await;
    sqlx::query("UPDATE calendar_events SET conference = $2 WHERE id = $1")
        .bind(ev.id)
        .bind(json!({ "provider": "other", "label": "Zoom" }))
        .execute(&db.pool)
        .await
        .unwrap();
    proceed.notify_one();

    let res = handle.await.unwrap();
    assert!(matches!(
        res,
        Err(CalendarError::Contacts(ContactsError::Conflict(_)))
    ));
    assert!(matches!(
        fake.calls().last(),
        Some(ProvisionCall::Cancel { .. })
    ));

    // Case 2: step 1 already held that meetingId, concurrent writer clears conference -> 409, does NOT cancel.
    fake.clear_hook();
    fake.clear_calls();
    sqlx::query("UPDATE calendar_events SET conference = NULL WHERE id = $1")
        .bind(ev.id)
        .execute(&db.pool)
        .await
        .unwrap();
    let linked = svc.add_conference(&owner, ev.id).await.unwrap();
    let existing_meeting_id = meeting_id_of(&linked.conference);

    fake.clear_calls();
    let entered = Arc::new(Notify::new());
    let proceed = Arc::new(Notify::new());
    fake.set_hook(entered.clone(), proceed.clone());

    let svc_clone = Arc::clone(&svc);
    let owner_clone = owner.clone();
    let handle = tokio::spawn(async move { svc_clone.add_conference(&owner_clone, ev_id).await });

    entered.notified().await;
    sqlx::query("UPDATE calendar_events SET conference = NULL WHERE id = $1")
        .bind(ev.id)
        .execute(&db.pool)
        .await
        .unwrap();
    proceed.notify_one();

    let res = handle.await.unwrap();
    assert!(matches!(
        res,
        Err(CalendarError::Contacts(ContactsError::Conflict(_)))
    ));
    let cancels: Vec<_> = fake
        .calls()
        .into_iter()
        .filter(|c| matches!(c, ProvisionCall::Cancel { meeting_id, .. } if *meeting_id == existing_meeting_id))
        .collect();
    assert!(cancels.is_empty());
}

#[tokio::test]
async fn item_27_followups_and_split_and_exception_patch() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att1 = member(&db.pool, org_id).await;
    let att2 = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());

    // Single event: title change and attendee change call provision; clearing link calls cancel.
    let ev1 = svc
        .create(&owner, timed("Single 1", vec![att1.user_id.to_string()]))
        .await
        .unwrap();
    let linked1 = svc.add_conference(&owner, ev1.id).await.unwrap();
    let m1 = meeting_id_of(&linked1.conference);
    fake.clear_calls();

    svc.update(
        &owner,
        ev1.id,
        UpdateEvent {
            title: Some(Some("Single 1 renamed".to_owned())),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::Provision(req)] if req.title == "Single 1 renamed"
    ));

    fake.clear_calls();
    svc.update(
        &owner,
        ev1.id,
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
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::Provision(req)] if req.attendee_user_ids.len() == 2
    ));

    fake.clear_calls();
    svc.update(
        &owner,
        ev1.id,
        UpdateEvent {
            conference: Some(None),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::Cancel { meeting_id, .. }] if *meeting_id == m1
    ));

    // Kind ooo clears Achilles link and calls cancel.
    let ev2 = svc.create(&owner, timed("Single 2", vec![])).await.unwrap();
    let linked2 = svc.add_conference(&owner, ev2.id).await.unwrap();
    let m2 = meeting_id_of(&linked2.conference);
    fake.clear_calls();
    let ooo_ev = svc
        .update(
            &owner,
            ev2.id,
            UpdateEvent {
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(ooo_ev.conference, None);
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::Cancel { meeting_id, .. }] if *meeting_id == m2
    ));

    // Cancel of a single event calls event_cancelled.
    let ev3 = svc.create(&owner, timed("Single 3", vec![])).await.unwrap();
    let linked3 = svc.add_conference(&owner, ev3.id).await.unwrap();
    let m3 = meeting_id_of(&linked3.conference);
    fake.clear_calls();
    svc.cancel(&owner, ev3.id).await.unwrap();
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::EventCancelled { meeting_id, .. }] if *meeting_id == m3
    ));

    // Series: exception patch never calls provisioner; following split at k > 0 gives new series
    // its own meeting; cancel all calls event_cancelled.
    let mut series_in = timed("Series", vec![att1.user_id.to_string()]);
    series_in.rrule = Some("FREQ=WEEKLY;COUNT=4".to_owned());
    let master = svc.create(&owner, series_in).await.unwrap();
    let ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some("2027-01-13T14:00:00.000Z".to_owned()),
                title: Some(Some("Ex".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let linked_master = svc.add_conference(&owner, master.id).await.unwrap();
    let m_master = meeting_id_of(&linked_master.conference);

    fake.clear_calls();
    svc.update(
        &owner,
        ex.id,
        UpdateEvent {
            title: Some(Some("Ex updated".to_owned())),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(fake.calls().is_empty());

    fake.clear_calls();
    let new_master = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("following".to_owned()),
                instance_start: Some("2027-01-20T14:00:00.000Z".to_owned()),
                title: Some(Some("Series part 2".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let m_new = meeting_id_of(&new_master.conference);
    assert_ne!(m_new, m_master);
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::Provision(req)] if req.calendar_event_id == new_master.id
    ));

    fake.clear_calls();
    svc.cancel_scoped(
        &owner,
        master.id,
        EditTarget {
            edit_scope: Some("all".to_owned()),
            instance_start: None,
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        fake.calls().as_slice(),
        [ProvisionCall::EventCancelled { meeting_id, .. }] if *meeting_id == m_master
    ));
}

#[tokio::test]
async fn forgery_guard_rejects_client_meeting_id() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());

    let forged = json!({
        "provider": "achilles",
        "meetingId": Uuid::now_v7().to_string(),
        "joinUrl": "http://web.allowed.test/meetings/forged",
    });

    let mut bad_create = timed("Forged", vec![]);
    bad_create.conference = Some(forged.clone());
    let err = svc.create(&owner, bad_create).await.unwrap_err();
    assert!(matches!(
        err,
        CalendarError::Contacts(ContactsError::Invalid(ref fields))
            if fields.iter().any(|f| f.field == "/conference" && f.code == "invalid")
    ));

    let mut ok_create = timed("Allowed", vec![]);
    ok_create.conference = Some(json!({ "provider": "achilles", "label": "Weekly sync" }));
    let ev = svc.create(&owner, ok_create).await.unwrap();

    let err = svc
        .update(
            &owner,
            ev.id,
            UpdateEvent {
                conference: Some(Some(forged)),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        CalendarError::Contacts(ContactsError::Invalid(ref fields))
            if fields.iter().any(|f| f.field == "/conference" && f.code == "invalid")
    ));
}

#[tokio::test]
async fn following_split_into_ooo_does_not_leave_old_meeting_on_reparented_tombstones() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());

    let mut series_in = timed("Series", vec![att.user_id.to_string()]);
    series_in.rrule = Some("FREQ=WEEKLY;COUNT=5".to_owned());
    let master = svc.create(&owner, series_in).await.unwrap();
    let linked = svc.add_conference(&owner, master.id).await.unwrap();
    let m_master = meeting_id_of(&linked.conference);

    // Cancel occurrence index 3, leaving a tombstone after index 2.
    svc.cancel_scoped(
        &owner,
        master.id,
        EditTarget {
            edit_scope: Some("this".to_owned()),
            instance_start: Some("2027-01-27T14:00:00.000Z".to_owned()),
        },
    )
    .await
    .unwrap();

    // Split `following` at index 2 into a kind `ooo` series.
    let new_master = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("following".to_owned()),
                instance_start: Some("2027-01-20T14:00:00.000Z".to_owned()),
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(new_master.conference, None);

    // No row of the new series carries the old meetingId.
    let rows: Vec<Option<Value>> = sqlx::query_scalar(
        "SELECT conference FROM calendar_events WHERE org_id = $1 AND (id = $2 OR series_id = $2)",
    )
    .bind(org_id)
    .bind(new_master.id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    for conf in rows {
        assert_ne!(
            conf.as_ref()
                .and_then(|c| c.get("meetingId"))
                .and_then(Value::as_str),
            Some(m_master.to_string().as_str()),
            "a row of the new series still carries the old meetingId: {conf:?}"
        );
    }

    // The tombstone at index 3 was re-parented onto the new series.
    let tombstones: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(org_id)
    .bind(new_master.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(tombstones, 1);
}

#[tokio::test]
async fn reparented_tombstone_does_not_keep_unlinked_meeting_on_split() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let fake = Arc::new(FakeProvisioner::new());
    let svc = EventService::new(db.pool.clone()).with_conference(fake.clone());

    let mut series_in = timed("Series", vec![att.user_id.to_string()]);
    series_in.rrule = Some("FREQ=WEEKLY;COUNT=5".to_owned());
    let master = svc.create(&owner, series_in).await.unwrap();
    let linked = svc.add_conference(&owner, master.id).await.unwrap();
    let m_master = meeting_id_of(&linked.conference);

    // Cancel occurrence index 3, leaving a tombstone that copies the Achilles link.
    svc.cancel_scoped(
        &owner,
        master.id,
        EditTarget {
            edit_scope: Some("this".to_owned()),
            instance_start: Some("2027-01-27T14:00:00.000Z".to_owned()),
        },
    )
    .await
    .unwrap();

    // Unlink the master; the tombstone keeps its copy of the link.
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

    // Split `following` at index 2 into a kind `ooo` series; the tombstone at index 3
    // re-parents but must not keep the old meeting.
    let new_master = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("following".to_owned()),
                instance_start: Some("2027-01-20T14:00:00.000Z".to_owned()),
                kind: Some(Some("ooo".to_owned())),
                show_as: Some(Some("ooo".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(new_master.conference, None);

    let tomb_confs: Vec<Option<Value>> = sqlx::query_scalar(
        "SELECT conference FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NOT NULL",
    )
    .bind(org_id)
    .bind(new_master.id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(tomb_confs.len(), 1);
    assert_eq!(
        tomb_confs[0]
            .as_ref()
            .and_then(|c| c.get("meetingId"))
            .and_then(Value::as_str),
        None,
        "re-parented tombstone still carries the old meetingId: {:?}",
        tomb_confs[0]
    );
    assert_ne!(
        tomb_confs[0]
            .as_ref()
            .and_then(|c| c.get("meetingId"))
            .and_then(Value::as_str),
        Some(m_master.to_string().as_str())
    );
}
