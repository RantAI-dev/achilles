//! Service tests: create, list, get, join, check order, compensating revert, guest, org isolation, seed.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_meetings::{
    CreateMeetingInput, KIND_REAP, MediaError, MediaPlane, MeetingError, MeetingKind,
    MeetingStatus, SeedMeetingInput, SeedMeetingParticipant, register_job_handlers,
};
use sqlx::Row;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, MediaCall, caller, insert_member, insert_org, make_service};

#[tokio::test]
async fn unavailable_without_media_plane_and_guest_cannot_create() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let member = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let guest = insert_member(&db.pool, org, "Bob", OrgRole::Guest).await;

    let no_media_svc = make_service(db.pool.clone(), None);
    let alice = caller(org, member, OrgRole::Member);
    assert!(matches!(
        no_media_svc
            .create_meeting(
                &alice,
                CreateMeetingInput {
                    kind: "instant".to_owned(),
                    title: "Standup".to_owned(),
                    participant_ids: vec![],
                    is_lobby_enabled: false,
                }
            )
            .await,
        Err(MeetingError::Unavailable)
    ));
    assert!(matches!(
        no_media_svc.list_meetings(&alice, None, None).await,
        Err(MeetingError::Unavailable)
    ));
    assert!(matches!(
        no_media_svc.get_meeting(&alice, Uuid::now_v7()).await,
        Err(MeetingError::Unavailable)
    ));
    assert!(matches!(
        no_media_svc.join_meeting(&alice, Uuid::now_v7()).await,
        Err(MeetingError::Unavailable)
    ));

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let bob = caller(org, guest, OrgRole::Guest);
    assert!(matches!(
        svc.create_meeting(
            &bob,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Guest tries".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            }
        )
        .await,
        Err(MeetingError::PermissionDenied)
    ));

    db.finish().await;
}

#[tokio::test]
async fn create_validates_all_fields_and_permits_guest_invitee_and_isolates_orgs() {
    let db = TestDb::new().await;
    let org_a = insert_org(&db.pool, "Org A").await;
    let org_b = insert_org(&db.pool, "Org B").await;
    let alice = insert_member(&db.pool, org_a, "Alice", OrgRole::Member).await;
    let bob_guest = insert_member(&db.pool, org_a, "Bob Guest", OrgRole::Guest).await;
    let carol_other = insert_member(&db.pool, org_b, "Carol", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice_c = caller(org_a, alice, OrgRole::Member);

    let err = svc
        .create_meeting(
            &alice_c,
            CreateMeetingInput {
                kind: "call".to_owned(),
                title: "  ".to_owned(),
                participant_ids: vec![
                    "bad".to_owned(),
                    alice.to_string(),
                    carol_other.to_string(),
                    bob_guest.to_string(),
                    bob_guest.to_string(),
                ],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap_err();

    let MeetingError::Invalid(fields) = err else {
        panic!("expected Invalid, got {err:?}");
    };
    let names: Vec<&str> = fields.iter().map(|f| f.field.as_str()).collect();
    assert!(names.contains(&"/kind"), "{names:?}");
    assert!(names.contains(&"/title"), "{names:?}");
    assert!(names.contains(&"/participantIds/0"), "{names:?}");
    assert!(names.contains(&"/participantIds/1"), "{names:?}");
    assert!(names.contains(&"/participantIds/2"), "{names:?}");
    assert!(names.contains(&"/participantIds/4"), "{names:?}");

    let created = svc
        .create_meeting(
            &alice_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "  Design Review  ".to_owned(),
                participant_ids: vec![bob_guest.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(created.meeting.title, "Design Review");
    assert_eq!(created.meeting.status, MeetingStatus::Idle);
    assert_eq!(created.participants.len(), 2);

    // Guest invitee passes perm check for get, list, and join.
    let bob_c = caller(org_a, bob_guest, OrgRole::Guest);
    let fetched = svc.get_meeting(&bob_c, created.meeting.id).await.unwrap();
    assert_eq!(fetched.meeting.id, created.meeting.id);

    let listed = svc.list_meetings(&bob_c, None, None).await.unwrap();
    assert_eq!(listed.data.len(), 1);

    let joined = svc.join_meeting(&bob_c, created.meeting.id).await.unwrap();
    assert_eq!(joined.server_url, "wss://meet.example.test");

    // Another org's member gets not_found.
    let carol_c = caller(org_b, carol_other, OrgRole::Member);
    assert!(matches!(
        svc.get_meeting(&carol_c, created.meeting.id).await,
        Err(MeetingError::NotFound)
    ));
    assert!(matches!(
        svc.join_meeting(&carol_c, created.meeting.id).await,
        Err(MeetingError::NotFound)
    ));

    db.finish().await;
}

#[tokio::test]
async fn join_check_order_resets_empty_timer_and_reverts_on_create_room_failure() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let guest_p = insert_member(&db.pool, org, "Guest", OrgRole::Guest).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(
        db.pool.clone(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    );
    let host_c = caller(org, host, OrgRole::Member);
    let guest_c = caller(org, guest_p, OrgRole::Guest);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Check Order".to_owned(),
                participant_ids: vec![guest_p.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    // 1. Failing create_room reverts idle -> live -> idle.
    *media.create_room_error.lock().unwrap() = Some(MediaError::Upstream(502));
    let err = svc.join_meeting(&host_c, mid).await.unwrap_err();
    assert!(matches!(err, MeetingError::UpstreamFailed(_)));
    let after_fail = svc.get_meeting(&host_c, mid).await.unwrap();
    assert_eq!(after_fail.meeting.status, MeetingStatus::Idle);
    assert!(after_fail.meeting.started_at.is_none());
    let pending_reaps: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = 'meetings.reap' AND status = 'pending'",
    )
    .bind(org)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(pending_reaps, 0);

    // 2. Successful join transitions idle -> live and schedules reap.
    *media.create_room_error.lock().unwrap() = None;
    let _ = media.take_calls();
    let joined = svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(joined.room_name, format!("m_{mid}"));
    assert!(matches!(
        media.take_calls().as_slice(),
        [
            MediaCall::CreateRoom { .. },
            MediaCall::IssueJoinToken { .. }
        ]
    ));

    let epoch_1: i32 = sqlx::query_scalar("SELECT reap_epoch FROM meetings WHERE id = $1")
        .bind(mid)
        .fetch_one(&db.pool)
        .await
        .unwrap();

    // 3. Second join on live empty meeting resets empty timer and bumps epoch.
    svc.join_meeting(&guest_c, mid).await.unwrap();
    let epoch_2: i32 = sqlx::query_scalar("SELECT reap_epoch FROM meetings WHERE id = $1")
        .bind(mid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert!(epoch_2 > epoch_1);

    // 4. Check order: ended > locked > not_admitted (even with lobby off).
    sqlx::query("UPDATE meeting_participants SET admission_state = 'waiting' WHERE meeting_id = $1 AND user_id = $2")
        .bind(mid)
        .bind(guest_p)
        .execute(&db.pool)
        .await
        .unwrap();
    assert!(matches!(
        svc.join_meeting(&guest_c, mid).await,
        Err(MeetingError::MeetingNotAdmitted)
    ));

    sqlx::query("UPDATE meetings SET is_locked = true WHERE id = $1")
        .bind(mid)
        .execute(&db.pool)
        .await
        .unwrap();
    assert!(matches!(
        svc.join_meeting(&guest_c, mid).await,
        Err(MeetingError::MeetingLocked)
    ));
    // Host bypasses lock.
    svc.join_meeting(&host_c, mid).await.unwrap();

    sqlx::query("UPDATE meetings SET status = 'ended', ended_at = now(), end_reason = 'host_ended' WHERE id = $1")
        .bind(mid)
        .execute(&db.pool)
        .await
        .unwrap();
    assert!(matches!(
        svc.join_meeting(&guest_c, mid).await,
        Err(MeetingError::MeetingEnded)
    ));
    assert!(matches!(
        svc.join_meeting(&host_c, mid).await,
        Err(MeetingError::MeetingEnded)
    ));

    db.finish().await;
}

#[tokio::test]
async fn seed_meeting_in_tx_works_without_media_plane() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alex = insert_member(&db.pool, org, "Alex", OrgRole::Owner).await;
    let chris = insert_member(&db.pool, org, "Chris", OrgRole::Member).await;

    let svc = make_service(db.pool.clone(), None);
    let mut tx = db.pool.begin().await.unwrap();
    let fixed_id = Uuid::now_v7();
    let seeded = svc
        .seed_meeting_in_tx(
            &mut tx,
            &caller(org, alex, OrgRole::Owner),
            SeedMeetingInput {
                id: fixed_id,
                host_participant_id: Uuid::now_v7(),
                kind: MeetingKind::Scheduled,
                title: "Weekly Sync".to_owned(),
                participants: vec![SeedMeetingParticipant {
                    id: Uuid::now_v7(),
                    user_id: chris,
                    role: OrgRole::Member,
                }],
            },
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();

    assert_eq!(seeded.meeting.id, fixed_id);
    assert_eq!(seeded.participants.len(), 2);

    let row = sqlx::query("SELECT status FROM meetings WHERE id = $1")
        .bind(fixed_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(row.try_get::<String, _>("status").unwrap(), "idle");

    db.finish().await;
}

#[tokio::test]
async fn detail_carries_participant_id_equal_to_join_identity() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let guest = insert_member(&db.pool, org, "Guest", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let guest_c = caller(org, guest, OrgRole::Member);

    let created = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Participant Ids".to_owned(),
                participant_ids: vec![guest.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = created.meeting.id;
    assert_eq!(created.participants.len(), 2);

    // Every row carries a participantId, serialized under that name.
    let json = serde_json::to_value(&created).unwrap();
    for row in json["participants"].as_array().unwrap() {
        assert!(
            row["participantId"].as_str().is_some_and(|s| !s.is_empty()),
            "{row}"
        );
    }

    let detail = svc.get_meeting(&guest_c, mid).await.unwrap();
    let host_row = detail
        .participants
        .iter()
        .find(|p| p.user_id == host)
        .unwrap();
    let guest_row = detail
        .participants
        .iter()
        .find(|p| p.user_id == guest)
        .unwrap();

    // The participantId is the identity the join token carries.
    let guest_join = svc.join_meeting(&guest_c, mid).await.unwrap();
    assert_eq!(
        guest_join.identity,
        guest_row.participant_id.hyphenated().to_string()
    );
    let host_join = svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        host_join.identity,
        host_row.participant_id.hyphenated().to_string()
    );

    db.finish().await;
}

#[tokio::test]
async fn participant_identity_survives_a_reap() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let guest = insert_member(&db.pool, org, "Guest", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(
        db.pool.clone(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    );
    let host_c = caller(org, host, OrgRole::Member);
    let guest_c = caller(org, guest, OrgRole::Member);

    let created = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Reap Identity".to_owned(),
                participant_ids: vec![guest.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = created.meeting.id;
    let guest_before = created
        .participants
        .iter()
        .find(|p| p.user_id == guest)
        .unwrap()
        .participant_id;
    let first_identity = svc.join_meeting(&guest_c, mid).await.unwrap().identity;
    assert_eq!(first_identity, guest_before.hyphenated().to_string());

    // Empty for 59 s, then advance past the 60 s threshold so the reaper closes the
    // scheduled meeting back to idle (the pattern in webhook_and_jobs).
    sqlx::query(
        "UPDATE meetings SET started_at = now() - interval '59 seconds', empty_since = now() - interval '59 seconds' WHERE id = $1",
    )
    .bind(mid)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE scheduled_jobs SET run_at = now() WHERE org_id = $1 AND kind = $2 AND status = 'pending'")
        .bind(org)
        .bind(KIND_REAP)
        .execute(&db.pool)
        .await
        .unwrap();
    let registry = register_job_handlers(
        JobRegistry::new(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    )
    .unwrap();
    let report = run_due_jobs_for_org(&db.pool, &registry, org, Some(KIND_REAP), 2, 10)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        svc.get_meeting(&host_c, mid).await.unwrap().meeting.status,
        MeetingStatus::Idle
    );

    // After the reap the same participant row (and identity) joins again.
    let second_identity = svc.join_meeting(&guest_c, mid).await.unwrap().identity;
    assert_eq!(second_identity, first_identity);
    let after = svc.get_meeting(&guest_c, mid).await.unwrap();
    let guest_after = after
        .participants
        .iter()
        .find(|p| p.user_id == guest)
        .unwrap();
    assert_eq!(guest_after.participant_id, guest_before);

    db.finish().await;
}

#[tokio::test]
async fn meetings_list_rejects_cursor_timestamp_postgresql_would_refuse() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let member = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let alice = caller(org, member, OrgRole::Member);

    // Cursor `ca` is `aaaa-aa-aaTaa:aa:aa.aaaaaaZ`: PostgreSQL refuses the `timestamptz` cast,
    // so the list must answer 400 `invalid_request`, never 500.
    let bad_cursor = "eyJ2IjoxLCJjYSI6ImFhYWEtYWEtYWFUYWE6YWE6YWEuYWFhYWFhWiIsImlkIjoiMDAwMDAwMDAtMDAwMC0wMDAwLTAwMDAtMDAwMDAwMDAwMDAxIn0";
    let api = ApiError::from(
        svc.list_meetings(&alice, None, Some(bad_cursor))
            .await
            .unwrap_err(),
    );
    assert_eq!(api.code(), ErrorCode::InvalidRequest);
    assert_eq!(api.status(), 400);

    db.finish().await;
}
