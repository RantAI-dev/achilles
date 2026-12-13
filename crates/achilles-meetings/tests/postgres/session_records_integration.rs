//! PostgreSQL tests for calendar roster sync, deactivation, event cancel, calls, and org/guest
//! isolation.

use std::sync::Arc;

use achilles_auth::{MembershipHook, OrgRole};
use achilles_core::meetings::{ConferenceProvisioner, ProvisionConferenceRequest};
use achilles_meetings::calls::{CallMediaKind, CallService, StartCallInput, register_call_card};
use achilles_meetings::{
    CreateMeetingInput, MediaPlane, MeetingError, MeetingStatus, MeetingsConferenceProvisioner,
    MeetingsMembershipHook, ReadableSessions, session_readers_for_test,
};
use achilles_message::CardRegistry;
use achilles_perm::PgPermissionService;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

#[tokio::test]
async fn calendar_roster_sync_removal_gives_not_found_and_readd_gives_running_session_only() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let attendee = insert_member(&db.pool, org, "Attendee", OrgRole::Member).await;
    let bystander = insert_member(&db.pool, org, "Bystander", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let provisioner = MeetingsConferenceProvisioner::new(db.pool.clone(), "https://work.example");
    let host_c = caller(org, host, OrgRole::Member);
    let att_c = caller(org, attendee, OrgRole::Member);
    let by_c = caller(org, bystander, OrgRole::Member);

    let event_id = Uuid::now_v7();
    let link = provisioner
        .provision(ProvisionConferenceRequest {
            org_id: org,
            host_user_id: host,
            calendar_event_id: event_id,
            title: "Weekly Sync".to_owned(),
            attendee_user_ids: vec![attendee, bystander],
        })
        .await
        .unwrap();
    let mid = link.meeting_id;

    // Session 1 runs and closes back to idle.
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&att_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    svc.end_meeting(&host_c, mid).await.unwrap();

    // Session 2 starts, then roster sync removes `attendee`.
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&att_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );

    provisioner
        .sync_roster(
            mid,
            ProvisionConferenceRequest {
                org_id: org,
                host_user_id: host,
                calendar_event_id: event_id,
                title: "Weekly Sync".to_owned(),
                attendee_user_ids: vec![bystander],
            },
        )
        .await
        .unwrap();

    assert!(matches!(
        svc.readable_sessions(&att_c, mid).await,
        Err(MeetingError::NotFound)
    ));
    assert_eq!(
        svc.readable_sessions(&by_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );

    // Re-adding `attendee` during session 2 gives session 2 only, not 1.
    provisioner
        .sync_roster(
            mid,
            ProvisionConferenceRequest {
                org_id: org,
                host_user_id: host,
                calendar_event_id: event_id,
                title: "Weekly Sync".to_owned(),
                attendee_user_ids: vec![attendee, bystander],
            },
        )
        .await
        .unwrap();

    assert_eq!(
        svc.readable_sessions(&att_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![2])
    );
    assert_eq!(
        svc.readable_sessions(&by_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1, 2])
    );
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );

    db.finish().await;
}

#[tokio::test]
async fn deactivating_member_blocks_all_sessions_via_membership_hook() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let p2 = insert_member(&db.pool, org, "P2", OrgRole::Member).await;
    let bystander = insert_member(&db.pool, org, "Bystander", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let p2_c = caller(org, p2, OrgRole::Member);
    let by_c = caller(org, bystander, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Deactivate".to_owned(),
                participant_ids: vec![p2.to_string(), bystander.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );

    // Deactivate `p2` in `org_members` + run `MeetingsMembershipHook` in the same tx.
    let mut tx = db.pool.begin().await.unwrap();
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org)
        .bind(p2)
        .execute(&mut *tx)
        .await
        .unwrap();
    MeetingsMembershipHook::default()
        .membership_changed(&mut tx, org, p2, false)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    assert_eq!(
        svc.readable_sessions(&p2_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    assert_eq!(
        svc.readable_sessions(&by_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );

    {
        let mut conn = db.pool.acquire().await.unwrap();
        let mut expected = vec![(org, host), (org, bystander)];
        expected.sort();
        assert_eq!(
            session_readers_for_test(&mut conn, mid, 1).await.unwrap(),
            expected
        );
    }

    db.finish().await;
}

#[tokio::test]
async fn event_cancelled_while_live_keeps_session_readable_after_close() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let attendee = insert_member(&db.pool, org, "Attendee", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let provisioner = MeetingsConferenceProvisioner::new(db.pool.clone(), "https://work.example");
    let host_c = caller(org, host, OrgRole::Member);
    let att_c = caller(org, attendee, OrgRole::Member);

    let link = provisioner
        .provision(ProvisionConferenceRequest {
            org_id: org,
            host_user_id: host,
            calendar_event_id: Uuid::now_v7(),
            title: "Cancel While Live".to_owned(),
            attendee_user_ids: vec![attendee],
        })
        .await
        .unwrap();
    let mid = link.meeting_id;

    svc.join_meeting(&host_c, mid).await.unwrap();
    provisioner.event_cancelled(org, mid).await.unwrap();
    assert_eq!(
        svc.get_meeting(&host_c, mid).await.unwrap().meeting.status,
        MeetingStatus::Live
    );
    assert_eq!(
        svc.readable_sessions(&att_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );

    svc.end_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.get_meeting(&host_c, mid).await.unwrap().meeting.status,
        MeetingStatus::Ended
    );
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );
    assert_eq!(
        svc.readable_sessions(&att_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );

    db.finish().await;
}

#[tokio::test]
async fn call_counts_session_number_records_nobody_and_conflicts_on_read() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;

    let conv_id = Uuid::now_v7();
    let (a, b) = if alice < bob {
        (alice, bob)
    } else {
        (bob, alice)
    };
    sqlx::query(
        "INSERT INTO conversations (id, org_id, kind, dm_key, created_by) VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(conv_id)
    .bind(org)
    .bind(format!("org:{org}:{a}:{b}"))
    .bind(alice)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO chat_channel_counters (conversation_id) VALUES ($1)")
        .bind(conv_id)
        .execute(&db.pool)
        .await
        .unwrap();
    for uid in [alice, bob] {
        sqlx::query(
            "INSERT INTO conversation_members (id, conversation_id, org_id, user_id) VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(conv_id)
        .bind(org)
        .bind(uid)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
             VALUES ($1, $2, 'conversation', $3, 'member', 'user', $4)",
        )
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(conv_id)
        .bind(uid)
        .execute(&db.pool)
        .await
        .unwrap();
    }

    let media = FakeMediaPlane::new();
    let svc = make_service(
        db.pool.clone(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    );
    let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
    let mut cards = CardRegistry::with_builtins();
    register_call_card(&mut cards).unwrap();
    let call_svc = CallService::new(
        db.pool.clone(),
        perm,
        Some(media as Arc<dyn MediaPlane>),
        Arc::new(Notify::new()),
        Arc::new(cards),
    );

    let alice_c = caller(org, alice, OrgRole::Member);
    let bob_c = caller(org, bob, OrgRole::Member);

    let started = call_svc
        .start_call(
            &alice_c,
            StartCallInput {
                conversation_id: conv_id,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let mid = started.call.snapshot.meeting_id;
    call_svc
        .accept(&bob_c, started.call.snapshot.id, Uuid::now_v7())
        .await
        .unwrap();

    svc.join_meeting(&alice_c, mid).await.unwrap();

    let session_number: i32 =
        sqlx::query_scalar("SELECT session_number FROM meetings WHERE id = $1")
            .bind(mid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(session_number, 1);

    let record_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM meeting_participant_sessions WHERE meeting_id = $1",
    )
    .bind(mid)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(record_count, 0);

    assert!(matches!(
        svc.readable_sessions(&alice_c, mid).await,
        Err(MeetingError::Conflict(_))
    ));
    assert!(matches!(
        svc.readable_sessions(&bob_c, mid).await,
        Err(MeetingError::Conflict(_))
    ));
    {
        let mut conn = db.pool.acquire().await.unwrap();
        assert!(
            session_readers_for_test(&mut conn, mid, 1)
                .await
                .unwrap()
                .is_empty()
        );
    }

    db.finish().await;
}

#[tokio::test]
async fn org_isolation_and_guest_reads_by_same_rules() {
    let db = TestDb::new().await;
    let org_a = insert_org(&db.pool, "Org A").await;
    let org_b = insert_org(&db.pool, "Org B").await;
    let host = insert_member(&db.pool, org_a, "Host", OrgRole::Member).await;
    let guest = insert_member(&db.pool, org_a, "Guest", OrgRole::Guest).await;
    let outsider = insert_member(&db.pool, org_b, "Outsider", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org_a, host, OrgRole::Member);
    let guest_c = caller(org_a, guest, OrgRole::Guest);
    let outsider_c = caller(org_b, outsider, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Isolation".to_owned(),
                participant_ids: vec![guest.to_string()],
                is_lobby_enabled: true,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    // Session 1: guest waits in lobby (not admitted) -> reads [].
    svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&guest_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    assert!(matches!(
        svc.readable_sessions(&outsider_c, mid).await,
        Err(MeetingError::NotFound)
    ));

    // Admit guest in session 1 -> reads [1]; kick in session 2 -> reads [].
    svc.admit_participant(&host_c, mid, guest).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&guest_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    svc.end_meeting(&host_c, mid).await.unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    svc.admit_participant(&host_c, mid, guest).await.unwrap();
    svc.kick_participant(&host_c, mid, guest).await.unwrap();
    assert_eq!(
        svc.readable_sessions(&guest_c, mid).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    assert_eq!(
        svc.readable_sessions(&host_c, mid).await.unwrap(),
        ReadableSessions::All
    );

    db.finish().await;
}

#[tokio::test]
async fn cross_org_participant_row_is_not_a_session_reader() {
    let db = TestDb::new().await;
    let org_a = insert_org(&db.pool, "Org A").await;
    let org_b = insert_org(&db.pool, "Org B").await;
    let host = insert_member(&db.pool, org_a, "Host", OrgRole::Member).await;
    let outsider = insert_member(&db.pool, org_b, "Outsider", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org_a, host, OrgRole::Member);
    let outsider_c = caller(org_b, outsider, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Cross Org Row".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;
    svc.join_meeting(&host_c, mid).await.unwrap();

    // Only a cross-org call may carry a participant row of another org, so no service writes
    // one on a scheduled meeting: both rows are raw SQL.
    sqlx::query(
        "INSERT INTO meeting_participants \
             (id, meeting_id, participant_org_id, user_id, role, admission_state) \
         VALUES ($1, $2, $3, $4, 'participant', 'admitted')",
    )
    .bind(Uuid::now_v7())
    .bind(mid)
    .bind(org_b)
    .bind(outsider)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO meeting_participant_sessions \
             (meeting_id, participant_org_id, user_id, session_number, joined_at) \
         VALUES ($1, $2, $3, 1, now())",
    )
    .bind(mid)
    .bind(org_b)
    .bind(outsider)
    .execute(&db.pool)
    .await
    .unwrap();

    assert!(matches!(
        svc.readable_sessions(&outsider_c, mid).await,
        Err(MeetingError::NotFound)
    ));

    {
        let mut conn = db.pool.acquire().await.unwrap();
        let readers = session_readers_for_test(&mut conn, mid, 1).await.unwrap();
        assert!(readers.contains(&(org_a, host)));
        assert!(!readers.contains(&(org_b, outsider)));
    }

    db.finish().await;
}
