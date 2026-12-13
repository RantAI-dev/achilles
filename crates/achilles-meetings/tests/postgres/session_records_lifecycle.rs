//! PostgreSQL tests for meeting session numbering and access records across start, end, reap,
//! failed room creation, and repeat join.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_meetings::{
    CreateMeetingInput, KIND_REAP, MediaError, MediaPlane, MeetingStatus, ReadableSessions,
    register_job_handlers, session_readers_for_test,
};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

async fn meeting_session_number(pool: &PgPool, meeting_id: Uuid) -> i32 {
    sqlx::query_scalar("SELECT session_number FROM meetings WHERE id = $1")
        .bind(meeting_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn session_record_joined_at(
    pool: &PgPool,
    meeting_id: Uuid,
    org_id: Uuid,
    user_id: Uuid,
    session_number: i32,
) -> Option<Option<String>> {
    let row = sqlx::query(
        "SELECT to_char(joined_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS joined_at \
         FROM meeting_participant_sessions \
         WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3 AND session_number = $4",
    )
    .bind(meeting_id)
    .bind(org_id)
    .bind(user_id)
    .bind(session_number)
    .fetch_optional(pool)
    .await
    .unwrap();
    row.map(|r| r.try_get("joined_at").unwrap())
}

#[tokio::test]
async fn start_records_admitted_even_without_connect_and_skips_lobby_pending() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let admitted_stay_away = insert_member(&db.pool, org, "Admitted", OrgRole::Member).await;
    let pending_lobby = insert_member(&db.pool, org, "Pending", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let adm_c = caller(org, admitted_stay_away, OrgRole::Member);
    let pend_c = caller(org, pending_lobby, OrgRole::Member);

    // Meeting without lobby: admitted participant gets session 1 on start even if never connecting.
    let m_open = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Open".to_owned(),
                participant_ids: vec![admitted_stay_away.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let open_id = m_open.meeting.id;
    assert_eq!(meeting_session_number(&db.pool, open_id).await, 0);
    assert_eq!(
        svc.readable_sessions(&host_c, open_id).await.unwrap(),
        ReadableSessions::All
    );
    assert_eq!(
        svc.readable_sessions(&adm_c, open_id).await.unwrap(),
        ReadableSessions::Only(vec![])
    );

    svc.join_meeting(&host_c, open_id).await.unwrap();
    assert_eq!(meeting_session_number(&db.pool, open_id).await, 1);
    assert_eq!(
        svc.readable_sessions(&host_c, open_id).await.unwrap(),
        ReadableSessions::All
    );
    assert_eq!(
        svc.readable_sessions(&adm_c, open_id).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        session_record_joined_at(&db.pool, open_id, org, admitted_stay_away, 1).await,
        Some(None)
    );

    {
        let mut conn = db.pool.acquire().await.unwrap();
        let mut expected = vec![(org, host), (org, admitted_stay_away)];
        expected.sort();
        assert_eq!(
            session_readers_for_test(&mut conn, open_id, 1)
                .await
                .unwrap(),
            expected
        );
    }

    // Meeting with lobby: pending participant is not recorded on start.
    let m_lobby = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Lobby".to_owned(),
                participant_ids: vec![pending_lobby.to_string()],
                is_lobby_enabled: true,
            },
        )
        .await
        .unwrap();
    let lobby_id = m_lobby.meeting.id;
    svc.join_meeting(&host_c, lobby_id).await.unwrap();
    assert_eq!(meeting_session_number(&db.pool, lobby_id).await, 1);
    assert_eq!(
        svc.readable_sessions(&host_c, lobby_id).await.unwrap(),
        ReadableSessions::All
    );
    assert_eq!(
        svc.readable_sessions(&pend_c, lobby_id).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    assert_eq!(
        session_record_joined_at(&db.pool, lobby_id, org, pending_lobby, 1).await,
        None
    );

    db.finish().await;
}

#[tokio::test]
async fn end_by_host_and_restart_increments_session_and_idle_end_is_noop() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let p2 = insert_member(&db.pool, org, "P2", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let p2_c = caller(org, p2, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Recurring".to_owned(),
                participant_ids: vec![p2.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    // Host end of an idle scheduled meeting changes nothing.
    svc.end_meeting(&host_c, mid).await.unwrap();
    assert_eq!(meeting_session_number(&db.pool, mid).await, 0);
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );

    // Session 1.
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(meeting_session_number(&db.pool, mid).await, 1);
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );

    // End by host back to idle: keeps session 1.
    svc.end_meeting(&host_c, mid).await.unwrap();
    assert_eq!(meeting_session_number(&db.pool, mid).await, 1);
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );

    // Ending again while idle changes nothing.
    svc.end_meeting(&host_c, mid).await.unwrap();
    assert_eq!(meeting_session_number(&db.pool, mid).await, 1);
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );

    // Start again -> session 2; p2 reads [1, 2], host reads All.
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(meeting_session_number(&db.pool, mid).await, 2);
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );

    db.finish().await;
}

#[tokio::test]
async fn reap_empty_and_max_duration_preserve_session_records() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let p2 = insert_member(&db.pool, org, "P2", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(
        db.pool.clone(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    );
    let host_c = caller(org, host, OrgRole::Member);
    let p2_c = caller(org, p2, OrgRole::Member);
    let registry = register_job_handlers(JobRegistry::new(), Some(media as Arc<dyn MediaPlane>))
        .expect("register handlers");

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Reap Sessions".to_owned(),
                participant_ids: vec![p2.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    // Session 1: reap empty after 61 s.
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(meeting_session_number(&db.pool, mid).await, 1);
    let report = run_due_jobs_for_org(&db.pool, &registry, org, Some(KIND_REAP), 61, 10)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        svc.get_meeting(&host_c, mid).await.unwrap().meeting.status,
        MeetingStatus::Idle
    );
    assert_eq!(meeting_session_number(&db.pool, mid).await, 1);
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );

    // Session 2: reap max duration (12h).
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(meeting_session_number(&db.pool, mid).await, 2);
    sqlx::query("UPDATE meetings SET started_at = now() - interval '12 hours' WHERE id = $1")
        .bind(mid)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE meeting_participants SET livekit_sid = 'PA_h', connected_at = now() WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(mid)
    .bind(host)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE scheduled_jobs SET run_at = now() WHERE org_id = $1 AND kind = $2 AND status = 'pending'",
    )
    .bind(org)
    .bind(KIND_REAP)
    .execute(&db.pool)
    .await
    .unwrap();
    let report = run_due_jobs_for_org(&db.pool, &registry, org, Some(KIND_REAP), 0, 10)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        svc.get_meeting(&host_c, mid).await.unwrap().meeting.status,
        MeetingStatus::Idle
    );
    assert_eq!(meeting_session_number(&db.pool, mid).await, 2);
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );

    db.finish().await;
}

#[tokio::test]
async fn failed_room_creation_leaves_session_1_and_next_join_makes_2() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let p2 = insert_member(&db.pool, org, "P2", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(
        db.pool.clone(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    );
    let host_c = caller(org, host, OrgRole::Member);
    let p2_c = caller(org, p2, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Fail Create".to_owned(),
                participant_ids: vec![p2.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    *media.create_room_error.lock().unwrap() = Some(MediaError::Upstream(500));
    let err = svc.join_meeting(&host_c, mid).await.unwrap_err();
    assert!(matches!(
        err,
        achilles_meetings::MeetingError::UpstreamFailed(_)
    ));

    assert_eq!(
        svc.get_meeting(&host_c, mid).await.unwrap().meeting.status,
        MeetingStatus::Idle
    );
    assert_eq!(meeting_session_number(&db.pool, mid).await, 1);
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );

    // Next join succeeds and makes session 2.
    *media.create_room_error.lock().unwrap() = None;
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.get_meeting(&host_c, mid).await.unwrap().meeting.status,
        MeetingStatus::Live
    );
    assert_eq!(meeting_session_number(&db.pool, mid).await, 2);
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );

    db.finish().await;
}

#[tokio::test]
async fn second_join_of_live_meeting_does_not_start_new_session() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let p2 = insert_member(&db.pool, org, "P2", OrgRole::Member).await;
    let bystander = insert_member(&db.pool, org, "Bystander", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let p2_c = caller(org, p2, OrgRole::Member);
    let bystander_c = caller(org, bystander, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Second Join".to_owned(),
                participant_ids: vec![p2.to_string(), bystander.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(meeting_session_number(&db.pool, mid).await, 1);

    svc.join_meeting(&p2_c, mid).await.unwrap();
    assert_eq!(meeting_session_number(&db.pool, mid).await, 1);
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        svc.readable_sessions(&bystander_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );

    db.finish().await;
}
