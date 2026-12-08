//! Webhook, reaper, RPC job handlers, and membership hook PostgreSQL tests.

use std::sync::Arc;

use achilles_auth::{MembershipHook, OrgRole};
use achilles_db::jobs::{JobOutcome, JobRegistry, run_due_jobs_for_org};
use achilles_meetings::{
    CreateMeetingInput, KIND_DELETE_ROOM, KIND_REAP, KIND_REMOVE_PARTICIPANT, MediaError,
    MediaPlane, MeetingStatus, MeetingsMembershipHook, WebhookOutcome, apply_livekit_webhook,
    register_job_handlers,
};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, MediaCall, caller, insert_member, insert_org, make_service};

#[tokio::test]
async fn webhook_handles_join_leave_stale_sid_replay_deactivated_and_invalid() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let p2 = insert_member(&db.pool, org, "P2", OrgRole::Member).await;
    let p3_deact = insert_member(&db.pool, org, "P3", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Webhook Test".to_owned(),
                participant_ids: vec![p2.to_string(), p3_deact.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;
    let room = format!("m_{mid}");

    // Invalid payloads -> Invalid.
    assert_eq!(
        apply_livekit_webhook(&db.pool, b"not json").await.unwrap(),
        WebhookOutcome::Invalid
    );
    assert_eq!(
        apply_livekit_webhook(&db.pool, br#"{"id":"","event":"x"}"#)
            .await
            .unwrap(),
        WebhookOutcome::Invalid
    );

    // Join to an idle meeting schedules delete_room.
    let host_pid: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(mid)
    .bind(host)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    let p2_pid: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(mid)
    .bind(p2)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    let p3_pid: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(mid)
    .bind(p3_deact)
    .fetch_one(&db.pool)
    .await
    .unwrap();

    let idle_evt = serde_json::to_vec(&json!({
        "id": "evt_idle",
        "event": "participant_joined",
        "room": { "name": room },
        "participant": { "identity": host_pid.to_string(), "sid": "PA_1" },
        "extraField": 123
    }))
    .unwrap();
    assert_eq!(
        apply_livekit_webhook(&db.pool, &idle_evt).await.unwrap(),
        WebhookOutcome::Handled
    );
    let del_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = $2 AND status = 'pending'",
    )
    .bind(org)
    .bind(KIND_DELETE_ROOM)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(del_count, 1);

    // Move meeting to live via join.
    svc.join_meeting(&host_c, mid).await.unwrap();

    // Non-UUID identity & missing sid -> Handled no-op.
    let bad_id_evt = serde_json::to_vec(&json!({
        "id": "evt_bad_id",
        "event": "participant_joined",
        "room": { "name": room },
        "participant": { "identity": "not-a-uuid", "sid": "PA_x" }
    }))
    .unwrap();
    assert_eq!(
        apply_livekit_webhook(&db.pool, &bad_id_evt).await.unwrap(),
        WebhookOutcome::Handled
    );
    let missing_sid_evt = serde_json::to_vec(&json!({
        "id": "evt_no_sid",
        "event": "participant_joined",
        "room": { "name": room },
        "participant": { "identity": host_pid.to_string() }
    }))
    .unwrap();
    assert_eq!(
        apply_livekit_webhook(&db.pool, &missing_sid_evt)
            .await
            .unwrap(),
        WebhookOutcome::Handled
    );

    // Valid participant_joined -> connected, empty_since cleared.
    let join_evt = serde_json::to_vec(&json!({
        "id": "evt_join_1",
        "event": "participant_joined",
        "room": { "name": room },
        "participant": { "identity": host_pid.to_string(), "sid": "PA_host" }
    }))
    .unwrap();
    assert_eq!(
        apply_livekit_webhook(&db.pool, &join_evt).await.unwrap(),
        WebhookOutcome::Handled
    );
    let row = sqlx::query("SELECT empty_since FROM meetings WHERE id = $1")
        .bind(mid)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert!(
        row.try_get::<Option<String>, _>("empty_since")
            .unwrap()
            .is_none()
    );

    // Replay of evt_join_1 does nothing.
    assert_eq!(
        apply_livekit_webhook(&db.pool, &join_evt).await.unwrap(),
        WebhookOutcome::Handled
    );

    // Stale sid on participant_left changes nothing.
    let stale_leave = serde_json::to_vec(&json!({
        "id": "evt_stale_left",
        "event": "participant_left",
        "room": { "name": room },
        "participant": { "identity": host_pid.to_string(), "sid": "PA_old" }
    }))
    .unwrap();
    apply_livekit_webhook(&db.pool, &stale_leave).await.unwrap();
    let still_conn: bool = sqlx::query_scalar(
        "SELECT connected_at IS NOT NULL FROM meeting_participants WHERE id = $1",
    )
    .bind(host_pid)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(still_conn);

    // Deactivated member joining schedules remove_participant and does not connect.
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org)
        .bind(p3_deact)
        .execute(&db.pool)
        .await
        .unwrap();
    let deact_join = serde_json::to_vec(&json!({
        "id": "evt_deact_join",
        "event": "participant_joined",
        "room": { "name": room },
        "participant": { "identity": p3_pid.to_string(), "sid": "PA_deact" }
    }))
    .unwrap();
    apply_livekit_webhook(&db.pool, &deact_join).await.unwrap();
    let rem_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = $2 AND status = 'pending'",
    )
    .bind(org)
    .bind(KIND_REMOVE_PARTICIPANT)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(rem_count, 1);

    // room_finished clears connections and sets empty_since.
    let p2_join = serde_json::to_vec(&json!({
        "id": "evt_p2_join",
        "event": "participant_joined",
        "room": { "name": room },
        "participant": { "identity": p2_pid.to_string(), "sid": "PA_p2" }
    }))
    .unwrap();
    apply_livekit_webhook(&db.pool, &p2_join).await.unwrap();
    let finished_evt = serde_json::to_vec(&json!({
        "id": "evt_finished",
        "event": "room_finished",
        "room": { "name": room }
    }))
    .unwrap();
    apply_livekit_webhook(&db.pool, &finished_evt)
        .await
        .unwrap();
    let any_conn: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM meeting_participants WHERE meeting_id = $1 AND connected_at IS NOT NULL)",
    )
    .bind(mid)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(!any_conn);

    db.finish().await;
}

#[tokio::test]
async fn reaper_boundaries_old_epoch_delete_room_skip_and_rpc_retries() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(
        db.pool.clone(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    );
    let host_c = caller(org, host, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Reaper Test".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;
    let room = format!("m_{mid}");
    svc.join_meeting(&host_c, mid).await.unwrap();

    // Set started_at and empty_since to a known timestamp (now() - 59s) so advancing 0s is 59s,
    // advancing 1s is 60s.
    sqlx::query(
        "UPDATE meetings SET started_at = now() - interval '59 seconds', empty_since = now() - interval '59 seconds' WHERE id = $1",
    )
    .bind(mid)
    .execute(&db.pool)
    .await
    .unwrap();

    // Insert an old-epoch reap job that is already due; it should do nothing.
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, dedupe_key, payload, run_at) \
         VALUES ($1, $2, $3, $4, $5, now() - interval '1 second')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(KIND_REAP)
    .bind(format!("{mid}:0"))
    .bind(json!({ "meetingId": mid.to_string(), "reapEpoch": 0 }))
    .execute(&db.pool)
    .await
    .unwrap();

    let registry_no_media =
        register_job_handlers(JobRegistry::new(), None).expect("register handlers");
    let report = run_due_jobs_for_org(&db.pool, &registry_no_media, org, Some(KIND_REAP), 0, 10)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        svc.get_meeting(&host_c, mid).await.unwrap().meeting.status,
        MeetingStatus::Live
    );

    // Force current reap job due at 59s (1s before 60s): should NOT close, should reschedule.
    sqlx::query("UPDATE scheduled_jobs SET run_at = now() WHERE org_id = $1 AND kind = $2 AND status = 'pending'")
        .bind(org)
        .bind(KIND_REAP)
        .execute(&db.pool)
        .await
        .unwrap();
    let report = run_due_jobs_for_org(&db.pool, &registry_no_media, org, Some(KIND_REAP), 0, 10)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        svc.get_meeting(&host_c, mid).await.unwrap().meeting.status,
        MeetingStatus::Live
    );

    // Advance 2 seconds (past 60s): closes with empty, schedules delete_room at DB now().
    let report = run_due_jobs_for_org(&db.pool, &registry_no_media, org, Some(KIND_REAP), 2, 10)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    let closed = svc.get_meeting(&host_c, mid).await.unwrap();
    assert_eq!(closed.meeting.status, MeetingStatus::Ended);

    // delete_room with None media retries.
    let report = run_due_jobs_for_org(
        &db.pool,
        &registry_no_media,
        org,
        Some(KIND_DELETE_ROOM),
        0,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.retried, 1);

    // With media returning NotFound, delete_room succeeds.
    *media.delete_room_error.lock().unwrap() = Some(MediaError::NotFound);
    let _ = media.take_calls();
    let registry_with_media = register_job_handlers(
        JobRegistry::new(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    )
    .unwrap();
    let report = run_due_jobs_for_org(
        &db.pool,
        &registry_with_media,
        org,
        Some(KIND_DELETE_ROOM),
        100,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        media.take_calls(),
        vec![MediaCall::DeleteRoom { room: room.clone() }]
    );

    // delete_room skips RPC if meeting is live again (scheduled meeting).
    let sched = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Sched".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    svc.join_meeting(&host_c, sched.meeting.id).await.unwrap();
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, dedupe_key, payload, run_at) \
         VALUES ($1, $2, $3, NULL, $4, now())",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(KIND_DELETE_ROOM)
    .bind(json!({ "meetingId": sched.meeting.id.to_string(), "roomName": format!("m_{}", sched.meeting.id) }))
    .execute(&db.pool)
    .await
    .unwrap();
    let _ = media.take_calls();
    let report = run_due_jobs_for_org(
        &db.pool,
        &registry_with_media,
        org,
        Some(KIND_DELETE_ROOM),
        0,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 1);
    assert!(media.take_calls().is_empty());

    // 12h max_duration inclusive test even with a connected participant.
    sqlx::query("UPDATE meetings SET started_at = now() - interval '12 hours' WHERE id = $1")
        .bind(sched.meeting.id)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE meeting_participants SET livekit_sid = 'PA_h', connected_at = now() WHERE meeting_id = $1",
    )
    .bind(sched.meeting.id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE scheduled_jobs SET run_at = now() WHERE org_id = $1 AND kind = $2 AND status = 'pending'")
        .bind(org)
        .bind(KIND_REAP)
        .execute(&db.pool)
        .await
        .unwrap();
    let report = run_due_jobs_for_org(&db.pool, &registry_with_media, org, Some(KIND_REAP), 0, 10)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        svc.get_meeting(&host_c, sched.meeting.id)
            .await
            .unwrap()
            .meeting
            .status,
        MeetingStatus::Idle
    );

    // Check JobOutcome::Succeeded is reachable.
    let _ = JobOutcome::Succeeded;

    db.finish().await;
}

#[tokio::test]
async fn membership_hook_evicts_connected_participant_and_schedules_remove() {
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

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Hook Test".to_owned(),
                participant_ids: vec![p2.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;
    svc.join_meeting(&host_c, mid).await.unwrap();

    let p2_pid: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(mid)
    .bind(p2)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    let join_evt = serde_json::to_vec(&json!({
        "id": "evt_hook_join",
        "event": "participant_joined",
        "room": { "name": format!("m_{mid}") },
        "participant": { "identity": p2_pid.to_string(), "sid": "PA_p2" }
    }))
    .unwrap();
    apply_livekit_webhook(&db.pool, &join_evt).await.unwrap();

    let mut tx = db.pool.begin().await.unwrap();
    MeetingsMembershipHook::default()
        .membership_changed(&mut tx, org, p2, false)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let is_conn: bool = sqlx::query_scalar(
        "SELECT connected_at IS NOT NULL FROM meeting_participants WHERE id = $1",
    )
    .bind(p2_pid)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(!is_conn);

    let registry = register_job_handlers(
        JobRegistry::new(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    )
    .unwrap();
    let _ = media.take_calls();
    let report = run_due_jobs_for_org(
        &db.pool,
        &registry,
        org,
        Some(KIND_REMOVE_PARTICIPANT),
        0,
        10,
    )
    .await
    .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        media.take_calls(),
        vec![MediaCall::RemoveParticipant {
            room: format!("m_{mid}"),
            identity: p2_pid.to_string(),
        }]
    );

    db.finish().await;
}
