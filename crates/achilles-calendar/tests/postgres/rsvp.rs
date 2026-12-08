//! PostgreSQL integration tests for calendar RSVP, propose time, rule E, edit/cancel carry-over,
//! outbox payloads, and concurrent edit locking (D17, D20, D21, items 5, 6, 9, 14-17).

use achilles_auth::OrgRole;
use achilles_calendar::events::EditTarget;
use achilles_calendar::events::rsvp_state::{OccurrenceRef, effective_rsvps};
use achilles_calendar::{
    Caller, CreateEvent, EventService, ListEventsQuery, ProposeTime, SetRsvp, UpdateEvent,
};
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

const K: [&str; 6] = [
    "2027-01-04T03:00:00.000Z",
    "2027-01-11T03:00:00.000Z",
    "2027-01-18T03:00:00.000Z",
    "2027-01-25T03:00:00.000Z",
    "2027-02-01T03:00:00.000Z",
    "2027-02-08T03:00:00.000Z",
];

async fn member(pool: &PgPool, org_id: Uuid, name: &str) -> Caller {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
    .bind(name)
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
        role: OrgRole::Member,
        request_id: None,
    }
}

fn weekly_event(attendee_ids: Vec<Uuid>) -> CreateEvent {
    CreateEvent {
        title: "Platform standup".to_owned(),
        is_all_day: Some(false),
        start_local: Some("2027-01-04T10:00:00".to_owned()),
        time_zone: Some("Asia/Jakarta".to_owned()),
        duration_minutes: Some(60),
        rrule: Some("FREQ=WEEKLY;COUNT=6".to_owned()),
        attendee_ids: Some(attendee_ids.into_iter().map(|id| id.to_string()).collect()),
        ..Default::default()
    }
}

#[tokio::test]
async fn effective_rsvps_and_window_overlay_match_for_series_with_instances_and_exception() {
    let db = TestDb::new().await;
    let (org_id, owner, _) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let bob = member(&db.pool, org_id, "Bob").await;
    let svc = EventService::new(db.pool.clone());

    let master = svc
        .create(&owner, weekly_event(vec![alice.user_id, bob.user_id]))
        .await
        .unwrap();

    svc.rsvp(
        &alice,
        master.id,
        SetRsvp {
            rsvp: "accepted".to_owned(),
            instance_start: None,
        },
    )
    .await
    .unwrap();
    svc.rsvp(
        &alice,
        master.id,
        SetRsvp {
            rsvp: "declined".to_owned(),
            instance_start: Some(K[2].to_owned()),
        },
    )
    .await
    .unwrap();
    svc.propose_time(
        &bob,
        master.id,
        ProposeTime {
            start_at: "2027-01-18T05:00:00.000Z".to_owned(),
            end_at: "2027-01-18T06:00:00.000Z".to_owned(),
            instance_start: Some(K[2].to_owned()),
        },
    )
    .await
    .unwrap();

    let ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(K[4].to_owned()),
                title: Some(Some("Moved standup".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    svc.rsvp(
        &bob,
        ex.id,
        SetRsvp {
            rsvp: "tentative".to_owned(),
            instance_start: None,
        },
    )
    .await
    .unwrap();

    let query = ListEventsQuery::parse(
        Some("2027-01-01T00:00:00.000Z"),
        Some("2027-03-01T00:00:00.000Z"),
        Some("50"),
        None,
    )
    .unwrap();
    let page = svc.list(&owner, query).await.unwrap();
    let items: Vec<_> = page
        .data
        .into_iter()
        .filter(|e| e.id == master.id || e.series_id == Some(master.id))
        .collect();
    assert_eq!(items.len(), 6);

    let mut conn = db.pool.acquire().await.unwrap();
    for item in items {
        let occ_ref = if item.id == ex.id {
            OccurrenceRef::Event(ex.id)
        } else {
            let key = item
                .recurrence_instance_start
                .as_deref()
                .unwrap()
                .parse()
                .unwrap();
            OccurrenceRef::Virtual {
                master_id: master.id,
                instance_key: key,
            }
        };
        let eff = effective_rsvps(&mut conn, org_id, occ_ref).await.unwrap();
        let window_tuples: Vec<_> = item
            .attendees
            .iter()
            .map(|a| {
                (
                    a.user_id,
                    a.rsvp.as_str(),
                    a.proposed_start_at.as_deref(),
                    a.proposed_end_at.as_deref(),
                )
            })
            .collect();
        let eff_tuples: Vec<_> = eff
            .iter()
            .map(|a| {
                (
                    a.user_id,
                    a.rsvp.as_str(),
                    a.proposed_start_at.as_deref(),
                    a.proposed_end_at.as_deref(),
                )
            })
            .collect();
        assert_eq!(window_tuples, eff_tuples);
    }
}

#[tokio::test]
async fn series_rsvp_noop_and_outbox_payload_behave_per_spec() {
    let db = TestDb::new().await;
    let (org_id, owner, _) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let svc = EventService::new(db.pool.clone());

    let master = svc
        .create(&owner, weekly_event(vec![alice.user_id]))
        .await
        .unwrap();

    // Item 6: answer a virtual occurrence.
    svc.rsvp(
        &alice,
        master.id,
        SetRsvp {
            rsvp: "declined".to_owned(),
            instance_start: Some(K[1].to_owned()),
        },
    )
    .await
    .unwrap();

    // Item 9: repeating the same answer on K[1] is a no-op (no new audit or outbox row).
    svc.rsvp(
        &alice,
        master.id,
        SetRsvp {
            rsvp: "declined".to_owned(),
            instance_start: Some(K[1].to_owned()),
        },
    )
    .await
    .unwrap();

    let outbox: Vec<(Uuid, String, Value)> = sqlx::query_as(
        "SELECT target_user_id, event_type, payload \
         FROM outbox_events WHERE org_id = $1 AND aggregate_id = $2 ORDER BY created_at",
    )
    .bind(org_id)
    .bind(master.id)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].0, owner.user_id);
    assert_eq!(outbox[0].1, "calendar.rsvp_updated");
    assert_eq!(outbox[0].2["eventId"], master.id.to_string());
    assert_eq!(outbox[0].2["seriesId"], Value::Null);
    assert_eq!(outbox[0].2["instanceStart"], K[1]);
    assert_eq!(outbox[0].2["responderId"], alice.user_id.to_string());
    assert_eq!(outbox[0].2["rsvp"], "declined");
    assert_eq!(outbox[0].2["title"], "Platform standup");
    assert!(outbox[0].2["seq"].as_i64().is_some());

    // Item 5: whole-series answer deletes instance rows and reaches live exceptions.
    let ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(K[3].to_owned()),
                title: Some(Some("Special standup".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    svc.rsvp(
        &alice,
        master.id,
        SetRsvp {
            rsvp: "accepted".to_owned(),
            instance_start: None,
        },
    )
    .await
    .unwrap();

    let instance_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_event_instance_rsvps WHERE org_id = $1 AND event_id = $2",
    )
    .bind(org_id)
    .bind(master.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(instance_count, 0);

    let ex_loaded = svc.get(&alice, ex.id).await.unwrap();
    assert_eq!(
        ex_loaded
            .attendees
            .iter()
            .find(|a| a.user_id == alice.user_id)
            .unwrap()
            .rsvp,
        "accepted"
    );

    // Item 9: repeating whole-series answer when no instance row exists is a no-op.
    let audits_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'calendar.rsvp_updated'",
    )
    .bind(org_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    svc.rsvp(
        &alice,
        master.id,
        SetRsvp {
            rsvp: "accepted".to_owned(),
            instance_start: None,
        },
    )
    .await
    .unwrap();
    let audits_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'calendar.rsvp_updated'",
    )
    .bind(org_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(audits_before, audits_after);
}

#[tokio::test]
async fn edit_and_cancel_carry_over_and_clean_rsvps_items_14_to_17() {
    let db = TestDb::new().await;
    let (org_id, owner, _) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let bob = member(&db.pool, org_id, "Bob").await;
    let svc = EventService::new(db.pool.clone());

    let master = svc
        .create(&owner, weekly_event(vec![alice.user_id, bob.user_id]))
        .await
        .unwrap();

    // Set series answers and per-occurrence answers + proposals.
    svc.rsvp(
        &alice,
        master.id,
        SetRsvp {
            rsvp: "accepted".to_owned(),
            instance_start: None,
        },
    )
    .await
    .unwrap();
    svc.rsvp(
        &bob,
        master.id,
        SetRsvp {
            rsvp: "tentative".to_owned(),
            instance_start: Some(K[1].to_owned()),
        },
    )
    .await
    .unwrap();
    svc.propose_time(
        &bob,
        master.id,
        ProposeTime {
            start_at: "2027-01-11T05:00:00.000Z".to_owned(),
            end_at: "2027-01-11T06:00:00.000Z".to_owned(),
            instance_start: Some(K[1].to_owned()),
        },
    )
    .await
    .unwrap();

    // Item 14: `this` edit without timing change keeps rule-E answer and proposal, deletes instance row.
    let ex_same_time = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(K[1].to_owned()),
                title: Some(Some("Renamed occurrence".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let bob_ex = ex_same_time
        .attendees
        .iter()
        .find(|a| a.user_id == bob.user_id)
        .unwrap();
    assert_eq!(bob_ex.rsvp, "tentative");
    assert_eq!(
        bob_ex.proposed_start_at.as_deref(),
        Some("2027-01-11T05:00:00.000Z")
    );
    let k1_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_event_instance_rsvps \
         WHERE org_id = $1 AND event_id = $2 AND instance_start = $3::timestamptz",
    )
    .bind(org_id)
    .bind(master.id)
    .bind(K[1])
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(k1_rows, 0);

    // Item 14: `this` edit that changes timing drops the proposal, keeps rule-E answer.
    svc.rsvp(
        &bob,
        master.id,
        SetRsvp {
            rsvp: "declined".to_owned(),
            instance_start: Some(K[2].to_owned()),
        },
    )
    .await
    .unwrap();
    svc.propose_time(
        &bob,
        master.id,
        ProposeTime {
            start_at: "2027-01-18T05:00:00.000Z".to_owned(),
            end_at: "2027-01-18T06:00:00.000Z".to_owned(),
            instance_start: Some(K[2].to_owned()),
        },
    )
    .await
    .unwrap();
    let ex_moved = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(K[2].to_owned()),
                start_local: Some(Some("2027-01-18T11:00:00".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let bob_moved = ex_moved
        .attendees
        .iter()
        .find(|a| a.user_id == bob.user_id)
        .unwrap();
    assert_eq!(bob_moved.rsvp, "declined");
    assert_eq!(bob_moved.proposed_start_at, None);

    // Item 15: `following` split copies master answers (no proposal) and deletes >= split key instance rows.
    svc.rsvp(
        &bob,
        master.id,
        SetRsvp {
            rsvp: "accepted".to_owned(),
            instance_start: Some(K[4].to_owned()),
        },
    )
    .await
    .unwrap();
    let split = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("following".to_owned()),
                instance_start: Some(K[3].to_owned()),
                title: Some(Some("Split standup".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        split
            .attendees
            .iter()
            .find(|a| a.user_id == alice.user_id)
            .unwrap()
            .rsvp,
        "accepted"
    );
    let k4_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_event_instance_rsvps \
         WHERE org_id = $1 AND event_id = $2 AND instance_start >= $3::timestamptz",
    )
    .bind(org_id)
    .bind(master.id)
    .bind(K[3])
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(k4_rows, 0);

    // Item 17: removing an attendee from a master deletes their instance rows.
    svc.rsvp(
        &bob,
        split.id,
        SetRsvp {
            rsvp: "declined".to_owned(),
            instance_start: Some(K[4].to_owned()),
        },
    )
    .await
    .unwrap();
    svc.update(
        &owner,
        split.id,
        UpdateEvent {
            edit_scope: Some("all".to_owned()),
            attendee_ids: Some(Some(vec![alice.user_id.to_string()])),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let bob_inst: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_event_instance_rsvps \
         WHERE org_id = $1 AND event_id = $2 AND user_id = $3",
    )
    .bind(org_id)
    .bind(split.id)
    .bind(bob.user_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(bob_inst, 0);

    // Item 16: `all` edit changing timing deletes all instance rows and clears proposals.
    svc.propose_time(
        &alice,
        split.id,
        ProposeTime {
            start_at: "2027-01-25T05:00:00.000Z".to_owned(),
            end_at: "2027-01-25T06:00:00.000Z".to_owned(),
            instance_start: None,
        },
    )
    .await
    .unwrap();
    let updated_split = svc
        .update(
            &owner,
            split.id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                duration_minutes: Some(Some(45)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        updated_split
            .attendees
            .iter()
            .find(|a| a.user_id == alice.user_id)
            .unwrap()
            .proposed_start_at,
        None
    );

    // Item 15: cancel `this` deletes instance rows for that key.
    svc.rsvp(
        &alice,
        updated_split.id,
        SetRsvp {
            rsvp: "tentative".to_owned(),
            instance_start: Some(K[4].to_owned()),
        },
    )
    .await
    .unwrap();
    svc.cancel_scoped(
        &owner,
        updated_split.id,
        EditTarget {
            edit_scope: Some("this".to_owned()),
            instance_start: Some(K[4].to_owned()),
        },
    )
    .await
    .unwrap();
    let k4_after_cancel: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_event_instance_rsvps \
         WHERE org_id = $1 AND event_id = $2 AND instance_start = $3::timestamptz",
    )
    .bind(org_id)
    .bind(updated_split.id)
    .bind(K[4])
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(k4_after_cancel, 0);
}

#[tokio::test]
async fn concurrent_rsvp_and_series_edit_do_not_deadlock() {
    let db = TestDb::new().await;
    let (org_id, owner, _) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let svc = EventService::new(db.pool.clone());

    let master = svc
        .create(&owner, weekly_event(vec![alice.user_id]))
        .await
        .unwrap();
    let ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(K[1].to_owned()),
                title: Some(Some("Exception".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    for i in 0..8 {
        let answer = if i % 2 == 0 { "accepted" } else { "tentative" };
        let new_title = format!("Exception {i}");
        let rsvp_fut = svc.rsvp(
            &alice,
            ex.id,
            SetRsvp {
                rsvp: answer.to_owned(),
                instance_start: None,
            },
        );
        let edit_fut = svc.update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(K[1].to_owned()),
                title: Some(Some(new_title)),
                ..Default::default()
            },
        );
        let (r1, r2) = tokio::join!(rsvp_fut, edit_fut);
        r1.unwrap();
        r2.unwrap();
    }
}

// A user who is an attendee only of exception E answers through the master id plus E's key:
// the checks and the write must use E (private master held by someone else).
#[tokio::test]
async fn rsvp_via_master_id_uses_exception_row_for_exception_only_attendee() {
    let db = TestDb::new().await;
    let (org_id, owner, _) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let bob = member(&db.pool, org_id, "Bob").await;
    let svc = EventService::new(db.pool.clone());

    let master = svc
        .create(&owner, weekly_event(vec![alice.user_id]))
        .await
        .unwrap();
    let ex = svc
        .update(
            &owner,
            master.id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(K[2].to_owned()),
                title: Some(Some("Exception".to_owned())),
                attendee_ids: Some(Some(vec![bob.user_id.to_string()])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(
        ex.attendees.iter().any(|a| a.user_id == bob.user_id),
        "bob must be an attendee of the exception"
    );

    let resp = svc
        .rsvp(
            &bob,
            master.id,
            SetRsvp {
                rsvp: "accepted".to_owned(),
                instance_start: Some(K[2].to_owned()),
            },
        )
        .await
        .unwrap();
    assert_eq!(resp.event_id, ex.id);
    assert_eq!(resp.instance_start.as_deref(), Some(K[2]));
    assert_eq!(resp.rsvp, "accepted");

    let ex_rsvp: String = sqlx::query_scalar(
        "SELECT rsvp FROM calendar_event_attendees \
         WHERE org_id = $1 AND event_id = $2 AND user_id = $3",
    )
    .bind(org_id)
    .bind(ex.id)
    .bind(bob.user_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(ex_rsvp, "accepted");

    let master_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_event_attendees \
         WHERE org_id = $1 AND event_id = $2 AND user_id = $3",
    )
    .bind(org_id)
    .bind(master.id)
    .bind(bob.user_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(master_rows, 0);
}

// A member who cannot see a series learns nothing from instanceStart: a key that is not an
// occurrence answers 404 like a real one, never 400 (item 3 before item 4).
#[tokio::test]
async fn rsvp_with_bad_key_on_unseen_series_is_not_found() {
    let db = TestDb::new().await;
    let (org_id, owner, _) = setup_org_and_users(&db.pool).await;
    let alice = member(&db.pool, org_id, "Alice").await;
    let carol = member(&db.pool, org_id, "Carol").await;
    let svc = EventService::new(db.pool.clone());
    let master = svc
        .create(&owner, weekly_event(vec![alice.user_id]))
        .await
        .unwrap();

    for key in [K[1], "2027-01-12T03:00:00.000Z"] {
        let err = svc
            .rsvp(
                &carol,
                master.id,
                SetRsvp {
                    rsvp: "accepted".to_owned(),
                    instance_start: Some(key.to_owned()),
                },
            )
            .await
            .unwrap_err();
        assert!(format!("{err:?}").contains("NotFound"), "{key}: {err:?}");
    }
}
