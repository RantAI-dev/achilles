//! A guest organizer and the real meeting behind their series: the split refusal leaves
//! the meeting and its roster untouched, removing an attendee takes that person out of
//! the meeting, and removing the meeting by `remove_conference` ends it exactly as a
//! `PATCH` dropping the link does.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_calendar::{CalendarError, ContactsError, EventService, UpdateEvent};
use achilles_meetings::{MediaPlane, MeetingError};
use sqlx::PgPool;
use uuid::Uuid;

use crate::calendar_notice_support::{bound_provisioner, meeting_status, participants};
use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

const OCC: [&str; 5] = [
    "2027-01-06T14:00:00.000Z",
    "2027-01-13T14:00:00.000Z",
    "2027-01-20T14:00:00.000Z",
    "2027-01-27T14:00:00.000Z",
    "2027-02-03T14:00:00.000Z",
];

struct LinkedSeries {
    org: Uuid,
    organizer: Uuid,
    bee: Uuid,
    cee: Uuid,
    master_id: Uuid,
    meeting_id: Uuid,
    svc: EventService,
    member: achilles_calendar::Caller,
}

/// A weekly series whose master carries a real Achilles meeting, organized by a member.
/// Bee attends the master only when `bee_on_master` holds.
async fn linked_series(pool: &PgPool, bee_on_master: bool) -> LinkedSeries {
    let org = insert_org(pool, "Northwind").await;
    let organizer = insert_member(pool, org, "Organizer", OrgRole::Member).await;
    let bee = insert_member(pool, org, "Bee", OrgRole::Member).await;
    let cee = insert_member(pool, org, "Cee", OrgRole::Member).await;
    let svc = EventService::new(pool.clone()).with_conference(bound_provisioner(pool));
    let member = achilles_calendar::Caller {
        user_id: organizer,
        org_id: org,
        role: OrgRole::Member,
        request_id: None,
    };
    let master_attendees: Vec<String> = if bee_on_master {
        vec![bee.to_string(), cee.to_string()]
    } else {
        vec![cee.to_string()]
    };
    let master = svc
        .create(
            &member,
            achilles_calendar::CreateEvent {
                title: "Weekly sync".to_owned(),
                attendee_ids: Some(master_attendees),
                is_all_day: Some(false),
                start_local: Some("2027-01-06T14:00:00".to_owned()),
                time_zone: Some("UTC".to_owned()),
                duration_minutes: Some(60),
                rrule: Some("FREQ=WEEKLY;COUNT=5".to_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let linked = svc.add_conference(&member, master.id).await.unwrap();
    let meeting_id: Uuid = linked.conference.as_ref().unwrap()["meetingId"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    LinkedSeries {
        org,
        organizer,
        bee,
        cee,
        master_id: master.id,
        meeting_id,
        svc,
        member,
    }
}

/// Demotes the organizer to guest in `org_members`; returns the guest caller.
async fn demote(pool: &PgPool, fx: &LinkedSeries) -> achilles_calendar::Caller {
    sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
        .bind(fx.org)
        .bind(fx.organizer)
        .execute(pool)
        .await
        .unwrap();
    achilles_calendar::Caller {
        user_id: fx.organizer,
        org_id: fx.org,
        role: OrgRole::Guest,
        request_id: None,
    }
}

fn meetings_service(pool: &PgPool) -> achilles_meetings::MeetingService {
    let media = FakeMediaPlane::new();
    make_service(pool.clone(), Some(media as Arc<dyn MediaPlane>))
}

async fn join(pool: &PgPool, org: Uuid, user: Uuid, meeting_id: Uuid) -> Result<(), MeetingError> {
    meetings_service(pool)
        .join_meeting(&caller(org, user, OrgRole::Member), meeting_id)
        .await
        .map(|_| ())
}

async fn rows_naming(pool: &PgPool, org: Uuid, meeting_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM calendar_events \
         WHERE org_id = $1 AND conference->>'meetingId' = $2",
    )
    .bind(org)
    .bind(meeting_id.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

fn following(at: usize, title: &str) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some("following".to_owned()),
        instance_start: Some(OCC[at].to_owned()),
        title: Some(Some(title.to_owned())),
        ..Default::default()
    }
}

#[tokio::test]
async fn guest_split_refused_keeps_the_real_meeting_and_its_attendee_can_join() {
    let db = TestDb::new().await;
    let fx = linked_series(&db.pool, true).await;
    let before = participants(&db.pool, fx.meeting_id).await;
    assert!(before.contains(&fx.bee) && before.contains(&fx.cee) && before.contains(&fx.organizer));
    let guest = demote(&db.pool, &fx).await;

    let result = fx
        .svc
        .update(&guest, fx.master_id, following(2, "Part two"))
        .await;
    assert!(
        matches!(result, Err(CalendarError::GuestCannotHostMeeting)),
        "the split must be refused, got {result:?}"
    );
    assert_eq!(meeting_status(&db.pool, fx.meeting_id).await, "idle");
    assert_eq!(participants(&db.pool, fx.meeting_id).await, before);
    let meetings: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(fx.org)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        meetings, 1,
        "no meeting may be provisioned for the split series"
    );
    assert_eq!(rows_naming(&db.pool, fx.org, fx.meeting_id).await, 1);
    join(&db.pool, fx.org, fx.bee, fx.meeting_id)
        .await
        .expect("Bee still joins the meeting");
    join(&db.pool, fx.org, fx.cee, fx.meeting_id)
        .await
        .expect("Cee still joins the meeting");
    db.finish().await;
}

#[tokio::test]
async fn guest_all_edit_removing_an_attendee_takes_them_out_of_the_meeting() {
    let db = TestDb::new().await;
    let fx = linked_series(&db.pool, true).await;
    let guest = demote(&db.pool, &fx).await;

    fx.svc
        .update(
            &guest,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                title: Some(Some("Weekly sync v2".to_owned())),
                attendee_ids: Some(Some(vec![fx.cee.to_string()])),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let roster = participants(&db.pool, fx.meeting_id).await;
    assert!(
        !roster.contains(&fx.bee) && roster.contains(&fx.cee) && roster.contains(&fx.organizer),
        "Bee left the meeting, the rest stay: {roster:?}"
    );
    let refused = join(&db.pool, fx.org, fx.bee, fx.meeting_id).await;
    assert!(
        matches!(refused, Err(MeetingError::NotFound)),
        "Bee cannot join: {refused:?}"
    );
    join(&db.pool, fx.org, fx.cee, fx.meeting_id)
        .await
        .expect("Cee still joins");
    db.finish().await;
}

#[tokio::test]
async fn guest_this_edit_removing_the_only_occurrence_attendee_takes_them_out_of_the_meeting() {
    let db = TestDb::new().await;
    let fx = linked_series(&db.pool, false).await;
    // Bee attends only the second occurrence, so the union roster holds her.
    fx.svc
        .update(
            &fx.member,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(OCC[1].to_owned()),
                attendee_ids: Some(Some(vec![fx.bee.to_string(), fx.cee.to_string()])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(
        participants(&db.pool, fx.meeting_id)
            .await
            .contains(&fx.bee)
    );

    let guest = demote(&db.pool, &fx).await;
    fx.svc
        .update(
            &guest,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(OCC[1].to_owned()),
                attendee_ids: Some(Some(vec![fx.cee.to_string()])),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let roster = participants(&db.pool, fx.meeting_id).await;
    assert!(
        !roster.contains(&fx.bee) && roster.contains(&fx.cee),
        "Bee left the meeting with the occurrence: {roster:?}"
    );
    let refused = join(&db.pool, fx.org, fx.bee, fx.meeting_id).await;
    assert!(
        matches!(refused, Err(MeetingError::NotFound)),
        "Bee cannot join: {refused:?}"
    );
    join(&db.pool, fx.org, fx.cee, fx.meeting_id)
        .await
        .expect("Cee still joins");
    db.finish().await;
}

/// Gives the second occurrence a stored row carrying the series link, as a title edit does.
async fn link_second_occurrence(fx: &LinkedSeries) -> Uuid {
    let ev = fx
        .svc
        .update(
            &fx.member,
            fx.master_id,
            UpdateEvent {
                edit_scope: Some("this".to_owned()),
                instance_start: Some(OCC[1].to_owned()),
                title: Some(Some("Second occurrence".to_owned())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        ev.conference.as_ref().unwrap()["meetingId"]
            .as_str()
            .unwrap(),
        fx.meeting_id.to_string()
    );
    ev.id
}

#[tokio::test]
async fn guest_remove_conference_ends_the_meeting_like_patch_null_all() {
    let db = TestDb::new().await;

    // By DELETE (the service behind DELETE /conference): a member who does not organize
    // keeps the refusal, the guest organizer ends the meeting, and a repeat is a no-op.
    let by_delete = linked_series(&db.pool, true).await;
    let exception = link_second_occurrence(&by_delete).await;
    let outsider = achilles_calendar::Caller {
        user_id: by_delete.bee,
        org_id: by_delete.org,
        role: OrgRole::Member,
        request_id: None,
    };
    let refused = by_delete
        .svc
        .remove_conference(&outsider, by_delete.master_id)
        .await;
    assert!(
        matches!(
            refused,
            Err(CalendarError::Contacts(ContactsError::PermissionDenied))
        ),
        "a member who is not the organizer keeps 403: {refused:?}"
    );
    let guest = demote(&db.pool, &by_delete).await;
    by_delete
        .svc
        .remove_conference(&guest, by_delete.master_id)
        .await
        .unwrap();
    by_delete
        .svc
        .remove_conference(&guest, by_delete.master_id)
        .await
        .unwrap();
    assert_eq!(
        meeting_status(&db.pool, by_delete.meeting_id).await,
        "ended"
    );
    assert_eq!(
        rows_naming(&db.pool, by_delete.org, by_delete.meeting_id).await,
        0
    );
    let master_conf: Option<serde_json::Value> =
        sqlx::query_scalar("SELECT conference FROM calendar_events WHERE org_id = $1 AND id = $2")
            .bind(by_delete.org)
            .bind(by_delete.master_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(master_conf, None);
    let exception_conf: Option<serde_json::Value> =
        sqlx::query_scalar("SELECT conference FROM calendar_events WHERE org_id = $1 AND id = $2")
            .bind(by_delete.org)
            .bind(exception)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(
        exception_conf, None,
        "the linked exception row loses the link too"
    );

    // By PATCH { conference: null } with scope all: the same end state.
    let by_patch = linked_series(&db.pool, true).await;
    link_second_occurrence(&by_patch).await;
    let guest = demote(&db.pool, &by_patch).await;
    let ev = by_patch
        .svc
        .update(
            &guest,
            by_patch.master_id,
            UpdateEvent {
                edit_scope: Some("all".to_owned()),
                title: Some(Some("Weekly sync v2".to_owned())),
                conference: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(ev.conference, None);
    assert_eq!(meeting_status(&db.pool, by_patch.meeting_id).await, "ended");
    assert_eq!(
        rows_naming(&db.pool, by_patch.org, by_patch.meeting_id).await,
        0
    );
    db.finish().await;
}
