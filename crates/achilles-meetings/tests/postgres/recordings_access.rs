//! PostgreSQL tests for `recordings/access.rs` ("who may watch"), matching
//! `MeetingService::readable_sessions` across all admission states and roster transitions.

use std::collections::BTreeSet;

use achilles_auth::{MembershipHook, OrgRole};
use achilles_meetings::recordings_for_test::{
    ReadableRecording, find_readable_recording, list_readable_recordings,
};
use achilles_meetings::{
    AddParticipantsInput, MeetingsMembershipHook, ReadableSessions, RecordingStatus,
    UpdateMeetingSettingsInput,
};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_support::{
    add_roster_with_all_states, create_recording_in_status, setup_live_meeting,
};
use crate::support::{caller, insert_member, insert_org};

async fn assert_list_matches_readable_sessions(
    pool: &sqlx::PgPool,
    service: &achilles_meetings::MeetingService,
    org_id: Uuid,
    user_id: Uuid,
    meeting_id: Uuid,
    all_recordings: &[(Uuid, i32)],
) {
    let c = caller(org_id, user_id, OrgRole::Member);
    let expected_sessions = service.readable_sessions(&c, meeting_id).await.unwrap();

    let mut conn = pool.acquire().await.unwrap();
    let listed = list_readable_recordings(&mut conn, org_id, user_id, meeting_id, None, 100)
        .await
        .unwrap();
    let listed_ids: BTreeSet<Uuid> = listed.iter().map(|r| r.recording.id).collect();

    let expected_ids: BTreeSet<Uuid> = match expected_sessions {
        ReadableSessions::All => all_recordings.iter().map(|(id, _)| *id).collect(),
        ReadableSessions::Only(sessions) => all_recordings
            .iter()
            .filter(|(_, sn)| sessions.contains(sn))
            .map(|(id, _)| *id)
            .collect(),
    };

    assert_eq!(listed_ids, expected_ids, "mismatch for user {user_id}");

    for (rec_id, _) in all_recordings {
        let found = find_readable_recording(&mut conn, org_id, user_id, meeting_id, *rec_id)
            .await
            .unwrap();
        assert_eq!(
            found.is_some(),
            expected_ids.contains(rec_id),
            "find_readable_recording mismatch for user {user_id}, rec {rec_id}"
        );
    }
}

#[tokio::test]
async fn readable_recordings_match_readable_sessions_across_all_states_and_transitions() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, true).await;
    let roster = add_roster_with_all_states(&db.pool, &fix).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);

    let mut recordings: Vec<(Uuid, i32)> = Vec::new();
    // Session 1 recordings across multiple statuses.
    let s1_ready = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        1,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Ready,
    )
    .await;
    recordings.push((s1_ready, 1));
    let s1_failed = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        1,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Failed,
    )
    .await;
    recordings.push((s1_failed, 1));

    // Close session 1, turn lobby off, add `absent_invited` and `added_later` (session 2).
    fix.service
        .end_meeting(&host_c, fix.meeting_id)
        .await
        .unwrap();
    fix.service
        .update_settings(
            &host_c,
            fix.meeting_id,
            UpdateMeetingSettingsInput {
                is_locked: None,
                is_lobby_enabled: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let absent_invited =
        insert_member(&db.pool, fix.org_id, "AbsentInvited", OrgRole::Member).await;
    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            AddParticipantsInput {
                user_ids: vec![absent_invited.to_string()],
            },
        )
        .await
        .unwrap();

    // Start session 2 (lobby is off -> admitted, pending, waiting, absent_invited get session 2; rejected stays rejected).
    let joined_s2 = fix
        .service
        .join_meeting(&host_c, fix.meeting_id)
        .await
        .unwrap();
    let added_later = insert_member(&db.pool, fix.org_id, "AddedLater", OrgRole::Member).await;
    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            AddParticipantsInput {
                user_ids: vec![added_later.to_string()],
            },
        )
        .await
        .unwrap();

    let s2_processing = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        2,
        &joined_s2.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    recordings.push((s2_processing, 2));

    let to_kick = insert_member(&db.pool, fix.org_id, "Kicked", OrgRole::Member).await;
    let to_deactivate = insert_member(&db.pool, fix.org_id, "Deactivated", OrgRole::Member).await;
    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            AddParticipantsInput {
                user_ids: vec![to_kick.to_string(), to_deactivate.to_string()],
            },
        )
        .await
        .unwrap();
    fix.service
        .kick_participant(&host_c, fix.meeting_id, to_kick)
        .await
        .unwrap();
    {
        let mut tx = db.pool.begin().await.unwrap();
        sqlx::query(
            "UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2",
        )
        .bind(fix.org_id)
        .bind(to_deactivate)
        .execute(&mut *tx)
        .await
        .unwrap();
        MeetingsMembershipHook::default()
            .membership_changed(&mut tx, fix.org_id, to_deactivate, false)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    for uid in [
        fix.host_id,
        roster.admitted,
        roster.pending,
        roster.waiting,
        roster.rejected,
        absent_invited,
        added_later,
        to_kick,
        to_deactivate,
    ] {
        assert_list_matches_readable_sessions(
            &db.pool,
            &fix.service,
            fix.org_id,
            uid,
            fix.meeting_id,
            &recordings,
        )
        .await;
    }

    // Specific assertions for added_later (only session 2) and rejected/kicked/deactivated (empty).
    {
        let mut conn = db.pool.acquire().await.unwrap();
        let added_list = list_readable_recordings(
            &mut conn,
            fix.org_id,
            added_later,
            fix.meeting_id,
            None,
            100,
        )
        .await
        .unwrap();
        assert_eq!(
            added_list
                .iter()
                .map(|r| r.recording.id)
                .collect::<Vec<_>>(),
            vec![s2_processing]
        );

        // Other organization sees nothing.
        let other_org = insert_org(&db.pool, "OtherOrg").await;
        let other_user = insert_member(&db.pool, other_org, "Outsider", OrgRole::Member).await;
        assert!(
            list_readable_recordings(&mut conn, other_org, other_user, fix.meeting_id, None, 100)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            find_readable_recording(&mut conn, other_org, other_user, fix.meeting_id, s1_ready,)
                .await
                .unwrap()
                .is_none()
        );
    }

    db.finish().await;
}

#[tokio::test]
async fn pagination_returns_newest_first_with_storage_facts_and_cursor() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    let r1 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Failed,
    )
    .await;
    let r2 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Ready,
    )
    .await;
    let r3 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;

    // Make `created_at` strictly ordered so newest-first order is deterministic regardless of same-ms inserts.
    sqlx::query(
        "UPDATE meeting_recordings SET created_at = now() - interval '3 minutes' WHERE id = $1",
    )
    .bind(r1)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE meeting_recordings SET created_at = now() - interval '2 minutes' WHERE id = $1",
    )
    .bind(r2)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE meeting_recordings SET created_at = now() - interval '1 minutes' WHERE id = $1",
    )
    .bind(r3)
    .execute(&db.pool)
    .await
    .unwrap();

    let mut conn = db.pool.acquire().await.unwrap();
    let page1: Vec<ReadableRecording> =
        list_readable_recordings(&mut conn, fix.org_id, fix.host_id, fix.meeting_id, None, 2)
            .await
            .unwrap();
    assert_eq!(page1.len(), 2);
    assert_eq!(page1[0].recording.id, r3);
    assert!(page1[0].blob_id.is_none());
    assert_eq!(page1[1].recording.id, r2);
    assert!(page1[1].blob_id.is_some());

    let cursor = (page1[1].cursor_created_at.as_str(), page1[1].recording.id);
    let page2 = list_readable_recordings(
        &mut conn,
        fix.org_id,
        fix.host_id,
        fix.meeting_id,
        Some(cursor),
        2,
    )
    .await
    .unwrap();
    assert_eq!(page2.len(), 1);
    assert_eq!(page2[0].recording.id, r1);
    assert!(page2[0].blob_id.is_none());
    drop(conn);

    db.finish().await;
}
