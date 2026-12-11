//! A series `all` edit whose attendee list re-sends the organizer is a no-op: validation drops the
//! organizer from the request's attendeeIds before the comparison, so the stored view comes back
//! unchanged with no audit row and no exception row (the demo's `validatedMatches` must match it).

use achilles_auth::OrgRole;
use achilles_calendar::{Caller, CreateEvent, EventService, UpdateEvent};
use sqlx::PgPool;
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

async fn member(pool: &PgPool, org_id: Uuid) -> Caller {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Rina Wijaya', '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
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

fn weekly_standup(attendee: Uuid) -> CreateEvent {
    CreateEvent {
        title: "Platform standup".to_owned(),
        is_all_day: Some(false),
        start_local: Some("2027-01-04T10:00:00".to_owned()),
        time_zone: Some("Asia/Jakarta".to_owned()),
        duration_minutes: Some(60),
        rrule: Some("FREQ=WEEKLY;COUNT=6".to_owned()),
        attendee_ids: Some(vec![attendee.to_string()]),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_series_edit_whose_attendee_list_includes_the_organizer_is_a_no_op() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let invitee = member(&db.pool, org_id).await;
    let service = EventService::new(db.pool.clone());

    let master = service
        .create(&owner, weekly_standup(invitee.user_id))
        .await
        .unwrap();
    assert_eq!(master.attendees.len(), 2);

    let patch = UpdateEvent {
        edit_scope: Some("all".to_owned()),
        // The organizer re-sent in the list must not count as a change: validation drops them.
        attendee_ids: Some(Some(vec![
            owner.user_id.to_string(),
            invitee.user_id.to_string(),
        ])),
        ..Default::default()
    };
    let updated = service.update(&owner, master.id, patch).await.unwrap();
    assert_eq!(updated.id, master.id);
    assert_eq!(updated.updated_at, master.updated_at);
    assert_eq!(updated.attendees.len(), 2);

    let (audits,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM audit_logs \
         WHERE org_id = $1 AND action = 'calendar.event_updated'",
    )
    .bind(org_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(audits, 0, "a no-op series edit writes no audit row");

    let (exceptions,): (i64,) =
        sqlx::query_as("SELECT count(*) FROM calendar_events WHERE series_id = $1")
            .bind(master.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(
        exceptions, 0,
        "a no-op series edit creates no exception row"
    );
}
