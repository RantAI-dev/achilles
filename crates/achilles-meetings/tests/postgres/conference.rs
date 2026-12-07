//! W3-6 acceptance: the real `ConferenceProvisioner` and `LiveMeetingAvailability`, used only through the
//! `achilles-core` ports the way Calendar will. Written by the lead before the build.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::meetings::{
    ConferenceError, ConferenceProvisioner, LiveMeetingAvailability, ProvisionConferenceRequest,
};
use achilles_meetings::{MediaPlane, MeetingsConferenceProvisioner, PgLiveMeetingAvailability};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermissionService, PgPermissionService, Relation, Subject,
    SubjectType,
};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

const WEB_ORIGIN: &str = "https://work.example.test";

fn provisioner(pool: &PgPool) -> Arc<dyn ConferenceProvisioner> {
    Arc::new(MeetingsConferenceProvisioner::new(pool.clone(), WEB_ORIGIN))
}

fn request(
    org_id: Uuid,
    host: Uuid,
    event: Uuid,
    title: &str,
    attendees: &[Uuid],
) -> ProvisionConferenceRequest {
    ProvisionConferenceRequest {
        org_id,
        host_user_id: host,
        calendar_event_id: event,
        title: title.to_owned(),
        attendee_user_ids: attendees.to_vec(),
    }
}

async fn is_participant(
    pool: &PgPool,
    org_id: Uuid,
    user_id: Uuid,
    role: OrgRole,
    meeting_id: Uuid,
) -> bool {
    has_relation(pool, org_id, user_id, role, meeting_id, "participant").await
}

async fn has_relation(
    pool: &PgPool,
    org_id: Uuid,
    user_id: Uuid,
    role: OrgRole,
    meeting_id: Uuid,
    relation: &str,
) -> bool {
    let perm = PgPermissionService::new(pool.clone());
    let kind = if role == OrgRole::Guest {
        SubjectType::Guest
    } else {
        SubjectType::User
    };
    perm.check(
        OrgId::new(org_id).unwrap(),
        &Subject::new(kind, user_id).unwrap(),
        &Relation::new(relation).unwrap(),
        &ObjectRef::new(ObjectType::new("meeting").unwrap(), meeting_id).unwrap(),
    )
    .await
    .unwrap()
}

async fn roster(pool: &PgPool, meeting_id: Uuid) -> Vec<(Uuid, String, String)> {
    sqlx::query_as::<_, (Uuid, String, String)>(
        "SELECT user_id, role, admission_state FROM meeting_participants WHERE meeting_id = $1 ORDER BY user_id",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn meeting_row(
    pool: &PgPool,
    meeting_id: Uuid,
) -> (String, String, Option<Uuid>, Option<String>) {
    sqlx::query_as::<_, (String, String, Option<Uuid>, Option<String>)>(
        "SELECT kind, status, calendar_event_id, end_reason FROM meetings WHERE id = $1",
    )
    .bind(meeting_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn pending_jobs(pool: &PgPool, org_id: Uuid, kind: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = $2 AND status = 'pending'",
    )
    .bind(org_id)
    .bind(kind)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn mark_connected(pool: &PgPool, meeting_id: Uuid, user_id: Uuid) {
    sqlx::query(
        "UPDATE meeting_participants SET livekit_sid = $3, connected_at = now() \
         WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(meeting_id)
    .bind(user_id)
    .bind(format!("PA_{user_id}"))
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn provision_creates_one_scheduled_meeting_per_event_and_syncs_the_roster() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Northwind").await;
    let other_org = insert_org(&db.pool, "Contoso").await;
    let host = insert_member(&db.pool, org, "Ayu", OrgRole::Member).await;
    let budi = insert_member(&db.pool, org, "Budi", OrgRole::Member).await;
    let citra = insert_member(&db.pool, org, "Citra", OrgRole::Guest).await;
    let dewi = insert_member(&db.pool, org, "Dewi", OrgRole::Admin).await;
    let stranger = insert_member(&db.pool, other_org, "Eko", OrgRole::Member).await;
    let port = provisioner(&db.pool);
    let series = Uuid::now_v7();

    let first = port
        .provision(request(
            org,
            host,
            series,
            "  Weekly planning  ",
            &[budi, citra, stranger, host, budi],
        ))
        .await
        .unwrap();
    assert_eq!(
        first.join_url,
        format!("{WEB_ORIGIN}/meetings/{}", first.meeting_id)
    );
    let first_title: String = sqlx::query_scalar("SELECT title FROM meetings WHERE id = $1")
        .bind(first.meeting_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(first_title, "Weekly planning");
    let (kind, status, event, end_reason) = meeting_row(&db.pool, first.meeting_id).await;
    assert_eq!(
        (kind.as_str(), status.as_str(), event, end_reason),
        ("scheduled", "idle", Some(series), None)
    );
    let mut expected = vec![
        (host, "host".to_owned(), "admitted".to_owned()),
        (budi, "participant".to_owned(), "admitted".to_owned()),
        (citra, "participant".to_owned(), "admitted".to_owned()),
    ];
    expected.sort();
    assert_eq!(roster(&db.pool, first.meeting_id).await, expected);
    assert!(is_participant(&db.pool, org, citra, OrgRole::Guest, first.meeting_id).await);
    assert!(
        has_relation(
            &db.pool,
            org,
            host,
            OrgRole::Member,
            first.meeting_id,
            "host"
        )
        .await
    );
    assert!(is_participant(&db.pool, org, host, OrgRole::Member, first.meeting_id).await);
    assert!(
        !has_relation(
            &db.pool,
            org,
            budi,
            OrgRole::Member,
            first.meeting_id,
            "host"
        )
        .await
    );
    assert!(
        !is_participant(
            &db.pool,
            other_org,
            stranger,
            OrgRole::Member,
            first.meeting_id
        )
        .await
    );

    // The same series again: one meeting id, new title, Dewi added, Budi removed while idle.
    sqlx::query("UPDATE meetings SET is_lobby_enabled = true WHERE id = $1")
        .bind(first.meeting_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let second = port
        .provision(request(
            org,
            host,
            series,
            "Weekly planning (moved)",
            &[citra, dewi],
        ))
        .await
        .unwrap();
    assert_eq!(second, first);
    let title: String = sqlx::query_scalar("SELECT title FROM meetings WHERE id = $1")
        .bind(first.meeting_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(title, "Weekly planning (moved)");
    let mut expected = vec![
        (host, "host".to_owned(), "admitted".to_owned()),
        (citra, "participant".to_owned(), "admitted".to_owned()),
        (dewi, "participant".to_owned(), "pending".to_owned()),
    ];
    expected.sort();
    assert_eq!(roster(&db.pool, first.meeting_id).await, expected);
    assert!(!is_participant(&db.pool, org, budi, OrgRole::Member, first.meeting_id).await);
    assert!(is_participant(&db.pool, org, dewi, OrgRole::Admin, first.meeting_id).await);
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meetings WHERE calendar_event_id = $1")
            .bind(series)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(count, 1);

    // The organizer cannot change behind the meeting's back.
    let moved = port
        .provision(request(org, dewi, series, "Weekly planning", &[citra]))
        .await;
    assert!(
        matches!(moved, Err(ConferenceError::Invalid(_))),
        "{moved:?}"
    );

    // Another org's event with the same id is another meeting.
    let other_host = insert_member(&db.pool, other_org, "Fajar", OrgRole::Member).await;
    let other = port
        .provision(request(
            other_org,
            other_host,
            series,
            "Their planning",
            &[],
        ))
        .await
        .unwrap();
    assert_ne!(other.meeting_id, first.meeting_id);

    db.finish().await;
}

#[tokio::test]
async fn provision_refuses_a_guest_or_inactive_host() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Northwind").await;
    let guest = insert_member(&db.pool, org, "Gita", OrgRole::Guest).await;
    let gone = insert_member(&db.pool, org, "Hadi", OrgRole::Member).await;
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org)
        .bind(gone)
        .execute(&db.pool)
        .await
        .unwrap();
    let port = provisioner(&db.pool);
    let host = insert_member(&db.pool, org, "Indah", OrgRole::Member).await;
    let bad = [
        request(org, guest, Uuid::now_v7(), "Retro", &[]),
        request(org, gone, Uuid::now_v7(), "Retro", &[]),
        request(org, Uuid::now_v7(), Uuid::now_v7(), "Retro", &[]),
        request(org, host, Uuid::now_v7(), "   ", &[]),
        request(org, host, Uuid::now_v7(), &"x".repeat(201), &[]),
        request(org, host, Uuid::nil(), "Retro", &[]),
        request(Uuid::nil(), host, Uuid::now_v7(), "Retro", &[]),
    ];
    for req in bad {
        let result = port.provision(req).await;
        assert!(
            matches!(result, Err(ConferenceError::Invalid(_))),
            "{result:?}"
        );
    }
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(org)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(count, 0);
    db.finish().await;
}

#[tokio::test]
async fn concurrent_provisions_of_one_event_return_one_meeting() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Northwind").await;
    let host = insert_member(&db.pool, org, "Ayu", OrgRole::Member).await;
    let budi = insert_member(&db.pool, org, "Budi", OrgRole::Member).await;
    let port = provisioner(&db.pool);
    let event = Uuid::now_v7();
    let (a, b) = tokio::join!(
        port.provision(request(org, host, event, "Kickoff", &[budi])),
        port.provision(request(org, host, event, "Kickoff", &[budi])),
    );
    assert_eq!(a.unwrap().meeting_id, b.unwrap().meeting_id);
    db.finish().await;
}

#[tokio::test]
async fn dropping_an_attendee_from_a_live_meeting_removes_and_evicts_them() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Northwind").await;
    let host = insert_member(&db.pool, org, "Ayu", OrgRole::Member).await;
    let budi = insert_member(&db.pool, org, "Budi", OrgRole::Member).await;
    let port = provisioner(&db.pool);
    let event = Uuid::now_v7();
    let link = port
        .provision(request(org, host, event, "Design review", &[budi]))
        .await
        .unwrap();

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    svc.join_meeting(&caller(org, budi, OrgRole::Member), link.meeting_id)
        .await
        .unwrap();
    mark_connected(&db.pool, link.meeting_id, budi).await;
    let before = pending_jobs(&db.pool, org, "meetings.remove_participant").await;

    let identity: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(link.meeting_id)
    .bind(budi)
    .fetch_one(&db.pool)
    .await
    .unwrap();

    port.provision(request(org, host, event, "Design review", &[]))
        .await
        .unwrap();
    let rows = roster(&db.pool, link.meeting_id).await;
    assert_eq!(rows, vec![(host, "host".to_owned(), "admitted".to_owned())]);
    assert!(!is_participant(&db.pool, org, budi, OrgRole::Member, link.meeting_id).await);
    assert_eq!(
        pending_jobs(&db.pool, org, "meetings.remove_participant").await,
        before + 1
    );
    let payload_identity: String = sqlx::query_scalar(
        "SELECT payload->>'identity' FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'meetings.remove_participant' AND status = 'pending' \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(org)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(payload_identity, identity.hyphenated().to_string());

    // Added back later: a fresh admitted row and tuple.
    port.provision(request(org, host, event, "Design review", &[budi]))
        .await
        .unwrap();
    assert!(is_participant(&db.pool, org, budi, OrgRole::Member, link.meeting_id).await);
    let mut expected = vec![
        (host, "host".to_owned(), "admitted".to_owned()),
        (budi, "participant".to_owned(), "admitted".to_owned()),
    ];
    expected.sort();
    assert_eq!(roster(&db.pool, link.meeting_id).await, expected);
    db.finish().await;
}

#[tokio::test]
async fn cancel_ends_the_meeting_for_good_and_ignores_other_orgs() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Northwind").await;
    let other_org = insert_org(&db.pool, "Contoso").await;
    let host = insert_member(&db.pool, org, "Ayu", OrgRole::Member).await;
    let port = provisioner(&db.pool);
    let event = Uuid::now_v7();
    let link = port
        .provision(request(org, host, event, "Offsite planning", &[]))
        .await
        .unwrap();

    port.cancel(other_org, link.meeting_id).await.unwrap();
    assert_eq!(meeting_row(&db.pool, link.meeting_id).await.1, "idle");
    port.cancel(org, Uuid::now_v7()).await.unwrap();

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    svc.join_meeting(&caller(org, host, OrgRole::Member), link.meeting_id)
        .await
        .unwrap();
    mark_connected(&db.pool, link.meeting_id, host).await;
    let before = pending_jobs(&db.pool, org, "meetings.delete_room").await;

    port.cancel(org, link.meeting_id).await.unwrap();
    let (_, status, _, end_reason) = meeting_row(&db.pool, link.meeting_id).await;
    assert_eq!(
        (status.as_str(), end_reason.as_deref()),
        ("ended", Some("host_ended"))
    );
    assert_eq!(
        pending_jobs(&db.pool, org, "meetings.delete_room").await,
        before + 1
    );
    let any_connected: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM meeting_participants WHERE meeting_id = $1 AND connected_at IS NOT NULL)",
    )
    .bind(link.meeting_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(!any_connected);
    assert_eq!(pending_jobs(&db.pool, org, "meetings.reap").await, 0);

    port.cancel(org, link.meeting_id).await.unwrap();
    assert_eq!(
        pending_jobs(&db.pool, org, "meetings.delete_room").await,
        before + 1
    );

    let again = port
        .provision(request(org, host, event, "Offsite planning", &[]))
        .await
        .unwrap();
    assert_ne!(again.meeting_id, link.meeting_id);
    db.finish().await;
}

#[tokio::test]
async fn availability_lists_only_connected_people_in_live_meetings_of_the_org() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Northwind").await;
    let other_org = insert_org(&db.pool, "Contoso").await;
    let host = insert_member(&db.pool, org, "Ayu", OrgRole::Member).await;
    let budi = insert_member(&db.pool, org, "Budi", OrgRole::Member).await;
    let citra = insert_member(&db.pool, org, "Citra", OrgRole::Member).await;
    let other_host = insert_member(&db.pool, other_org, "Eko", OrgRole::Member).await;
    let port = provisioner(&db.pool);
    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));

    let live = port
        .provision(request(
            org,
            host,
            Uuid::now_v7(),
            "Standup",
            &[budi, citra],
        ))
        .await
        .unwrap();
    let second = port
        .provision(request(org, host, Uuid::now_v7(), "Retro", &[budi]))
        .await
        .unwrap();
    svc.join_meeting(&caller(org, host, OrgRole::Member), live.meeting_id)
        .await
        .unwrap();
    svc.join_meeting(&caller(org, host, OrgRole::Member), second.meeting_id)
        .await
        .unwrap();
    mark_connected(&db.pool, live.meeting_id, host).await;
    mark_connected(&db.pool, live.meeting_id, budi).await;
    mark_connected(&db.pool, second.meeting_id, budi).await;
    let theirs = port
        .provision(request(other_org, other_host, Uuid::now_v7(), "Sync", &[]))
        .await
        .unwrap();
    svc.join_meeting(
        &caller(other_org, other_host, OrgRole::Member),
        theirs.meeting_id,
    )
    .await
    .unwrap();
    mark_connected(&db.pool, theirs.meeting_id, other_host).await;

    let availability: Arc<dyn LiveMeetingAvailability> =
        Arc::new(PgLiveMeetingAvailability::new(db.pool.clone()));
    let mut expected = vec![host, budi];
    expected.sort();
    assert_eq!(
        availability
            .users_in_meeting(org, &[budi, citra, host, other_host])
            .await
            .unwrap(),
        expected
    );
    assert_eq!(
        availability.users_in_meeting(org, &[]).await.unwrap(),
        Vec::<Uuid>::new()
    );
    assert_eq!(
        availability
            .users_in_meeting(other_org, &[budi, host])
            .await
            .unwrap(),
        Vec::<Uuid>::new()
    );
    assert_eq!(
        availability
            .users_in_meeting(other_org, &[other_host])
            .await
            .unwrap(),
        vec![other_host]
    );
    db.finish().await;
}
