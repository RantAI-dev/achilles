//! Idempotent calendar event creation against PostgreSQL: replay, mismatch,
//! concurrency, scoping, hard delete, deactivation and key-burning rules.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_calendar::{
    CalendarError, Caller, ContactsError, CreateEvent, CreateRoom, EventService, RoomService,
};
use achilles_contacts::teams::{CreateTeam, TeamService};
use achilles_core::idempotency::IdempotencyHeader;
use achilles_perm::PgPermissionService;
use serde_json::json;
use sqlx::PgPool;
use tokio::sync::Barrier;
use uuid::Uuid;

use super::pg::TestDb;
use super::setup_org_and_users;

async fn member(pool: &PgPool, org_id: Uuid, role: &str) -> Caller {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
    )
    .bind(user_id)
    .bind(format!("Member {}", user_id.simple()))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(user_id)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
    let role = match role {
        "owner" => OrgRole::Owner,
        "admin" => OrgRole::Admin,
        "guest" => OrgRole::Guest,
        _ => OrgRole::Member,
    };
    Caller {
        user_id,
        org_id,
        role,
        request_id: None,
    }
}

fn timed(title: &str, room_id: Option<Uuid>, start_local: &str, minutes: i64) -> CreateEvent {
    CreateEvent {
        title: title.to_owned(),
        room_id: room_id.map(|id| id.to_string()),
        is_all_day: Some(false),
        start_local: Some(start_local.to_owned()),
        time_zone: Some("Asia/Jakarta".to_owned()),
        duration_minutes: Some(minutes),
        ..Default::default()
    }
}

fn key_header(key: &str) -> IdempotencyHeader<'_> {
    IdempotencyHeader::Present(key)
}

async fn count(pool: &PgPool, sql: &'static str, org_id: Uuid) -> i64 {
    sqlx::query_scalar(sql)
        .bind(org_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn room(pool: &PgPool, owner: &Caller) -> Uuid {
    RoomService::new(pool.clone())
        .create(
            owner,
            CreateRoom {
                name: format!("Room {}", Uuid::now_v7().simple()),
                floor: None,
                capacity: 8,
                equipment: None,
                color: None,
                is_approval_required: None,
                notes: None,
            },
        )
        .await
        .unwrap()
        .id
}

#[tokio::test]
async fn replay_after_commit_returns_first_event_without_duplicates() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let attendee_a = member(&db.pool, org_id, "member").await;
    let attendee_b = member(&db.pool, org_id, "member").await;
    let svc = EventService::new(db.pool.clone());

    let mut first_input = timed("Planning", None, "2027-02-01T09:00:00", 60);
    first_input.attendee_ids = Some(vec![
        attendee_b.user_id.to_string(),
        attendee_a.user_id.to_string(),
        owner.user_id.to_string(),
    ]);
    first_input.conference = Some(json!({"b": 1, "a": {"y": 2, "x": 1}}));
    first_input.reminder_minutes = Some(15);
    let first = svc
        .create_with_key(&owner, first_input, key_header("evt-1"))
        .await
        .unwrap();

    // Same request with reversed attendees (organizer dropped) and reordered
    // conference keys replays the first event.
    let mut replay_input = timed("Planning", None, "2027-02-01T09:00:00", 60);
    replay_input.attendee_ids = Some(vec![
        attendee_a.user_id.to_string(),
        attendee_b.user_id.to_string(),
    ]);
    replay_input.conference = Some(json!({"a": {"x": 1, "y": 2}, "b": 1}));
    replay_input.reminder_minutes = Some(15);
    let replay = svc
        .create_with_key(&owner, replay_input, key_header("evt-1"))
        .await
        .unwrap();
    assert_eq!(replay.id, first.id);

    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM calendar_events WHERE org_id = $1",
            org_id
        )
        .await,
        1
    );
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM calendar_event_attendees WHERE org_id = $1",
            org_id
        )
        .await,
        3
    );
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'calendar.event_created'",
            org_id
        )
        .await,
        1
    );
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = 'calendar.reminder'",
            org_id
        )
        .await,
        1
    );

    db.finish().await;
}

#[tokio::test]
async fn mismatched_body_with_same_key_conflicts_and_keeps_original() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());

    let first = svc
        .create_with_key(
            &owner,
            timed("Alpha", None, "2027-02-01T09:00:00", 30),
            key_header("evt-2"),
        )
        .await
        .unwrap();
    let err = svc
        .create_with_key(
            &owner,
            timed("Beta", None, "2027-02-01T09:00:00", 30),
            key_header("evt-2"),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(err, CalendarError::Contacts(ContactsError::Conflict(_))),
        "{err:?}"
    );
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM calendar_events WHERE org_id = $1",
            org_id
        )
        .await,
        1
    );
    let stored: (String,) = sqlx::query_as("SELECT title FROM calendar_events WHERE id = $1")
        .bind(first.id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(stored.0, "Alpha");

    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_same_key_same_body_all_replay_one_event() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());
    let barrier = Arc::new(Barrier::new(4));

    let mut handles = Vec::new();
    for _ in 0..4 {
        let svc = svc.clone();
        let owner = owner.clone();
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            svc.create_with_key(
                &owner,
                timed("Race", None, "2027-02-01T09:00:00", 30),
                key_header("evt-race"),
            )
            .await
        }));
    }
    let mut ids = Vec::new();
    for handle in handles {
        ids.push(handle.await.unwrap().unwrap().id);
    }
    assert!(ids.iter().all(|id| *id == ids[0]));
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM calendar_events WHERE org_id = $1",
            org_id
        )
        .await,
        1
    );

    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_same_key_different_body_one_wins_rest_conflict() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());
    let barrier = Arc::new(Barrier::new(4));

    let mut handles = Vec::new();
    for idx in 0..4 {
        let svc = svc.clone();
        let owner = owner.clone();
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            svc.create_with_key(
                &owner,
                timed(&format!("Race{idx}"), None, "2027-02-01T09:00:00", 30),
                key_header("evt-race2"),
            )
            .await
        }));
    }
    let mut oks = 0;
    let mut conflicts = 0;
    for handle in handles {
        match handle.await.unwrap() {
            Ok(_) => oks += 1,
            Err(CalendarError::Contacts(ContactsError::Conflict(_))) => conflicts += 1,
            Err(other) => panic!("unexpected outcome: {other:?}"),
        }
    }
    assert_eq!(oks, 1);
    assert_eq!(conflicts, 3);
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM calendar_events WHERE org_id = $1",
            org_id
        )
        .await,
        1
    );

    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_same_key_with_room_never_conflicts_with_itself() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let svc = EventService::new(db.pool.clone());
    let barrier = Arc::new(Barrier::new(4));

    let mut handles = Vec::new();
    for _ in 0..4 {
        let svc = svc.clone();
        let owner = owner.clone();
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            svc.create_with_key(
                &owner,
                timed("RoomRace", Some(room_id), "2027-02-01T09:00:00", 30),
                key_header("evt-room"),
            )
            .await
        }));
    }
    let mut ids = Vec::new();
    for handle in handles {
        ids.push(handle.await.unwrap().unwrap().id);
    }
    assert!(ids.iter().all(|id| *id == ids[0]));
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM room_bookings WHERE org_id = $1",
            org_id
        )
        .await,
        1
    );

    db.finish().await;
}

#[tokio::test]
async fn replay_after_room_archived_and_attendee_deactivated_still_succeeds() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let attendee = member(&db.pool, org_id, "member").await;
    let room_id = room(&db.pool, &owner).await;
    let svc = EventService::new(db.pool.clone());

    let mut input = timed("Roomy", Some(room_id), "2027-02-01T09:00:00", 30);
    input.attendee_ids = Some(vec![attendee.user_id.to_string()]);
    let first = svc
        .create_with_key(&owner, input.clone(), key_header("evt-3"))
        .await
        .unwrap();

    sqlx::query("UPDATE meeting_rooms SET archived_at = now() WHERE id = $1")
        .bind(room_id)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org_id)
        .bind(attendee.user_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let replay = svc
        .create_with_key(&owner, input, key_header("evt-3"))
        .await
        .unwrap();
    assert_eq!(replay.id, first.id);

    db.finish().await;
}

#[tokio::test]
async fn replay_after_hard_delete_is_404_and_mismatch_is_409() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());

    let first = svc
        .create_with_key(
            &owner,
            timed("Doomed", None, "2027-02-01T09:00:00", 30),
            key_header("evt-4"),
        )
        .await
        .unwrap();
    sqlx::query("DELETE FROM calendar_events WHERE id = $1")
        .bind(first.id)
        .execute(&db.pool)
        .await
        .unwrap();

    let same = svc
        .create_with_key(
            &owner,
            timed("Doomed", None, "2027-02-01T09:00:00", 30),
            key_header("evt-4"),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(same, CalendarError::Contacts(ContactsError::NotFound)),
        "{same:?}"
    );
    let diff = svc
        .create_with_key(
            &owner,
            timed("Other", None, "2027-02-01T09:00:00", 30),
            key_header("evt-4"),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(diff, CalendarError::Contacts(ContactsError::Conflict(_))),
        "{diff:?}"
    );
    assert_eq!(org_id, owner.org_id);

    db.finish().await;
}

#[tokio::test]
async fn replay_after_caller_deactivated_is_unauthenticated() {
    let db = TestDb::new().await;
    let (org_id, _owner, _guest) = setup_org_and_users(&db.pool).await;
    let actor = member(&db.pool, org_id, "member").await;
    let svc = EventService::new(db.pool.clone());

    svc.create_with_key(
        &actor,
        timed("Mine", None, "2027-02-01T09:00:00", 30),
        key_header("evt-5"),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org_id)
        .bind(actor.user_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let err = svc
        .create_with_key(
            &actor,
            timed("Mine", None, "2027-02-01T09:00:00", 30),
            key_header("evt-5"),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(err, CalendarError::Contacts(ContactsError::Unauthenticated)),
        "{err:?}"
    );

    db.finish().await;
}

#[tokio::test]
async fn validation_and_room_conflict_do_not_burn_the_key() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let room_id = room(&db.pool, &owner).await;
    let svc = EventService::new(db.pool.clone());

    let invalid = svc
        .create_with_key(
            &owner,
            timed("", None, "2027-02-01T09:00:00", 30),
            key_header("evt-6"),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(invalid, CalendarError::Contacts(ContactsError::Invalid(_))),
        "{invalid:?}"
    );
    svc.create_with_key(
        &owner,
        timed("Fixed", None, "2027-02-01T09:00:00", 30),
        key_header("evt-6"),
    )
    .await
    .unwrap();

    // Occupy the room slot, then collide with the keyed create.
    svc.create(
        &owner,
        timed("Holder", Some(room_id), "2027-02-02T09:00:00", 30),
    )
    .await
    .unwrap();
    let clash = svc
        .create_with_key(
            &owner,
            timed("Clash", Some(room_id), "2027-02-02T09:00:00", 30),
            key_header("evt-7"),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(clash, CalendarError::RoomBookingConflict),
        "{clash:?}"
    );
    svc.create_with_key(
        &owner,
        timed("Clash", Some(room_id), "2027-02-02T11:00:00", 30),
        key_header("evt-7"),
    )
    .await
    .unwrap();
    assert_eq!(org_id, owner.org_id);

    db.finish().await;
}

#[tokio::test]
async fn invalid_keys_are_400_and_do_not_burn_a_valid_retry() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());

    for bad in ["", "sys.foo", "has space", &"a".repeat(129)] {
        let err = svc
            .create_with_key(
                &owner,
                timed("Keyed", None, "2027-02-01T09:00:00", 30),
                IdempotencyHeader::Present(bad),
            )
            .await
            .unwrap_err();
        match err {
            CalendarError::Contacts(ContactsError::Invalid(errors)) => {
                assert!(
                    errors
                        .iter()
                        .any(|e| e.field == "Idempotency-Key" && e.code == "invalid"),
                    "{errors:?}"
                );
            }
            other => panic!("expected Invalid for {bad:?}, got {other:?}"),
        }
    }
    let malformed = svc
        .create_with_key(
            &owner,
            timed("Keyed", None, "2027-02-01T09:00:00", 30),
            IdempotencyHeader::Malformed,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        malformed,
        CalendarError::Contacts(ContactsError::Invalid(_))
    ));

    svc.create_with_key(
        &owner,
        timed("Keyed", None, "2027-02-01T09:00:00", 30),
        key_header("good-key"),
    )
    .await
    .unwrap();

    db.finish().await;
}

#[tokio::test]
async fn same_key_other_actor_or_team_scope_is_independent() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let other_actor = member(&db.pool, org_id, "member").await;
    let svc = EventService::new(db.pool.clone());

    let mine = svc
        .create_with_key(
            &owner,
            timed("Scoped", None, "2027-02-01T09:00:00", 30),
            key_header("shared"),
        )
        .await
        .unwrap();
    let theirs = svc
        .create_with_key(
            &other_actor,
            timed("Scoped", None, "2027-02-01T09:00:00", 30),
            key_header("shared"),
        )
        .await
        .unwrap();
    assert_ne!(mine.id, theirs.id);

    // The same key string under the team_create scope is a different claim.
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(db.pool.clone()));
    let teams = TeamService::new(db.pool.clone(), perm);
    let lead = member(&db.pool, org_id, "member").await;
    let team = teams
        .create_with_key(
            &owner,
            CreateTeam {
                handle: "scoped-team".to_owned(),
                name: "Scoped Team".to_owned(),
                description: String::new(),
                lead_id: lead.user_id.to_string(),
                member_ids: Vec::new(),
                auto_space: false,
            },
            key_header("shared"),
        )
        .await
        .unwrap();
    assert_ne!(team.id, mine.id);

    db.finish().await;
}

#[tokio::test]
async fn expired_key_reuse_creates_a_new_event_and_rrule_variants_replay() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());

    let mut recurring = timed("Weekly", None, "2027-02-01T09:00:00", 30);
    recurring.rrule = Some("FREQ=WEEKLY;COUNT=3".to_owned());
    let first = svc
        .create_with_key(&owner, recurring.clone(), key_header("evt-8"))
        .await
        .unwrap();

    // INTERVAL=1 canonicalizes away, so this is the same request.
    let mut variant = recurring.clone();
    variant.rrule = Some("FREQ=WEEKLY;INTERVAL=1;COUNT=3".to_owned());
    let replay = svc
        .create_with_key(&owner, variant, key_header("evt-8"))
        .await
        .unwrap();
    assert_eq!(replay.id, first.id);

    // Malformed RRULE with a fresh key is a 400 that burns nothing.
    let mut broken = timed("Broken", None, "2027-02-01T09:00:00", 30);
    broken.rrule = Some("freq=weekly".to_owned());
    let err = svc
        .create_with_key(&owner, broken, key_header("evt-9"))
        .await
        .unwrap_err();
    assert!(
        matches!(err, CalendarError::Contacts(ContactsError::Invalid(_))),
        "{err:?}"
    );
    let mut fixed = timed("Broken", None, "2027-02-01T09:00:00", 30);
    fixed.rrule = Some("FREQ=WEEKLY;COUNT=3".to_owned());
    svc.create_with_key(&owner, fixed, key_header("evt-9"))
        .await
        .unwrap();

    // Expire the first key: reuse claims anew and creates a second event.
    sqlx::query(
        "UPDATE idempotency_keys SET expires_at = now() - interval '1 minute' \
         WHERE org_id = $1 AND request_key = 'evt-8'",
    )
    .bind(org_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let renewed = svc
        .create_with_key(&owner, recurring, key_header("evt-8"))
        .await
        .unwrap();
    assert_ne!(renewed.id, first.id);

    db.finish().await;
}

#[tokio::test]
async fn lost_commit_reply_is_503_and_same_key_retry_replays_first_event() {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());
    let losing = svc.clone().with_commit_seam_for_test(Arc::new(move |tx| {
        Box::pin(async move {
            tx.commit().await?;
            Err(sqlx::Error::Io(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "reply lost",
            )))
        })
    }));

    let err = losing
        .create_with_key(
            &owner,
            timed("Lost", None, "2027-02-01T09:00:00", 30),
            key_header("evt-lost"),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(
            err,
            CalendarError::Contacts(ContactsError::CommitUnknown(_))
        ),
        "{err:?}"
    );
    let api: achilles_core::error::ApiError = err.into();
    assert_eq!(api.status(), 503);

    let stored_id: Uuid = sqlx::query_scalar("SELECT id FROM calendar_events WHERE org_id = $1")
        .bind(org_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    let retried = svc
        .create_with_key(
            &owner,
            timed("Lost", None, "2027-02-01T09:00:00", 30),
            key_header("evt-lost"),
        )
        .await
        .unwrap();
    assert_eq!(retried.id, stored_id);
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM calendar_events WHERE org_id = $1",
            org_id
        )
        .await,
        1
    );

    db.finish().await;
}

#[tokio::test]
async fn malformed_rrule_collects_with_other_field_errors() {
    let db = TestDb::new().await;
    let (_org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let svc = EventService::new(db.pool.clone());

    let mut broken = timed("", None, "2027-02-01T09:00:00", 30);
    broken.rrule = Some("freq=weekly".to_owned());
    let err = svc
        .create_with_key(&owner, broken, key_header("evt-rrule"))
        .await
        .unwrap_err();
    match err {
        CalendarError::Contacts(ContactsError::Invalid(errors)) => {
            let fields: Vec<&str> = errors.iter().map(|e| e.field.as_str()).collect();
            assert!(fields.contains(&"/title"), "{fields:?}");
            assert!(fields.contains(&"/rrule"), "{fields:?}");
        }
        other => panic!("expected Invalid, got {other:?}"),
    }

    let mut fixed = timed("Fixed", None, "2027-02-01T09:00:00", 30);
    fixed.rrule = Some("FREQ=WEEKLY;COUNT=3".to_owned());
    svc.create_with_key(&owner, fixed, key_header("evt-rrule"))
        .await
        .unwrap();

    db.finish().await;
}
