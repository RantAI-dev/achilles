//! PostgreSQL tests for LiveKit recording webhooks (`egress_*`, recorder `participant_*`,
//! orphans, malformed payloads, and deduplication).

use achilles_auth::OrgRole;
use achilles_meetings::{
    RecordingEndReason, RecordingStatus, WebhookApplied, WebhookOutcome,
    apply_livekit_webhook_event,
};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_support::{
    create_recording_in_status, recording_status_and_reason, setup_live_meeting,
};
use crate::support::caller;

fn storage_key_of(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.mp4",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

#[tokio::test]
async fn webhook_recorder_identity_never_touches_participants_sessions_or_reap() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    sqlx::query("UPDATE meetings SET empty_since = now() WHERE id = $1")
        .bind(fix.meeting_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let jobs_before: i64 = sqlx::query_scalar("SELECT count(*) FROM scheduled_jobs")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    let participants_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meeting_participants WHERE meeting_id = $1")
            .bind(fix.meeting_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    let sessions_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM meeting_participant_sessions WHERE meeting_id = $1",
    )
    .bind(fix.meeting_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();

    let uuid_identity = Uuid::now_v7().to_string();
    for (idx, participant) in [
        json!({ "identity": uuid_identity, "sid": "PA_eg1", "kind": "EGRESS" }),
        json!({ "identity": Uuid::now_v7().to_string(), "sid": "PA_eg2", "kind": 2 }),
        json!({ "identity": Uuid::now_v7().to_string(), "sid": "PA_eg3", "permission": { "hidden": true } }),
        json!({ "identity": "EG_prefix_only", "sid": "PA_eg4" }),
    ]
    .into_iter()
    .enumerate()
    {
        let join_body = serde_json::to_vec(&json!({
            "id": format!("evt_rec_join_{idx}"),
            "event": "participant_joined",
            "room": { "name": fix.room_name },
            "participant": participant,
        }))
        .unwrap();
        let applied = apply_livekit_webhook_event(&db.pool, &join_body)
            .await
            .unwrap();
        assert_eq!(applied.outcome, WebhookOutcome::Handled);
        assert!(!applied.wake_reconcile);
        assert!(!applied.wake_hash);

        let left_body = serde_json::to_vec(&json!({
            "id": format!("evt_rec_left_{idx}"),
            "event": "participant_left",
            "room": { "name": fix.room_name },
            "participant": participant,
        }))
        .unwrap();
        let applied_left = apply_livekit_webhook_event(&db.pool, &left_body)
            .await
            .unwrap();
        assert_eq!(applied_left.outcome, WebhookOutcome::Handled);
    }

    // Even if a recorder uses an actual participant UUID as its identity, `kind = "EGRESS"` /
    // `hidden = true` stops before participant handling.
    let host_pid: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(fix.meeting_id)
    .bind(fix.host_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    let host_uuid_recorder_join = serde_json::to_vec(&json!({
        "id": "evt_rec_host_uuid",
        "event": "participant_joined",
        "room": { "name": fix.room_name },
        "participant": { "identity": host_pid.to_string(), "sid": "PA_fake", "kind": "EGRESS" }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &host_uuid_recorder_join)
        .await
        .unwrap();

    let host_connected: Option<String> =
        sqlx::query_scalar("SELECT livekit_sid FROM meeting_participants WHERE id = $1")
            .bind(host_pid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(host_connected, None);

    let empty_since_still_set: bool =
        sqlx::query_scalar("SELECT empty_since IS NOT NULL FROM meetings WHERE id = $1")
            .bind(fix.meeting_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert!(empty_since_still_set);

    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM meeting_participants WHERE meeting_id = $1"
        )
        .bind(fix.meeting_id)
        .fetch_one(&db.pool)
        .await
        .unwrap(),
        participants_before
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM meeting_participant_sessions WHERE meeting_id = $1"
        )
        .bind(fix.meeting_id)
        .fetch_one(&db.pool)
        .await
        .unwrap(),
        sessions_before
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM scheduled_jobs")
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        jobs_before
    );

    db.finish().await;
}

#[tokio::test]
async fn webhook_recorder_join_leave_matching_and_normal_stop_flow() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Stopping,
    )
    .await;
    // The id came from an `egress_*` event carrying our storage key, never from a participant
    // identity.
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_join_1' WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // 1. Recorder `participant_joined` matched by `egress_id` never stores or changes the id.
    let rec_join = serde_json::to_vec(&json!({
        "id": "evt_rj_1",
        "event": "participant_joined",
        "room": { "name": fix.room_name },
        "participant": { "identity": "EG_join_1", "kind": "EGRESS" }
    }))
    .unwrap();
    let applied = apply_livekit_webhook_event(&db.pool, &rec_join)
        .await
        .unwrap();
    assert_eq!(
        applied,
        WebhookApplied {
            outcome: WebhookOutcome::Handled,
            wake_reconcile: false,
            wake_hash: false,
        }
    );
    assert_eq!(
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT egress_id FROM meeting_recordings WHERE id = $1"
        )
        .bind(rec_id)
        .fetch_one(&db.pool)
        .await
        .unwrap()
        .as_deref(),
        Some("EG_join_1")
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::HostStopped)
        )
    );

    // 2. Recorder `participant_left` matched by exact `egress_id` sets `recorder_left_at` and wakes reconcile.
    let rec_left = serde_json::to_vec(&json!({
        "id": "evt_rl_1",
        "event": "participant_left",
        "room": { "name": fix.room_name },
        "participant": { "identity": "EG_join_1", "kind": "EGRESS" }
    }))
    .unwrap();
    let applied_left = apply_livekit_webhook_event(&db.pool, &rec_left)
        .await
        .unwrap();
    assert_eq!(
        applied_left,
        WebhookApplied {
            outcome: WebhookOutcome::Handled,
            wake_reconcile: true,
            wake_hash: false,
        }
    );
    let left_set: bool = sqlx::query_scalar(
        "SELECT recorder_left_at IS NOT NULL FROM meeting_recordings WHERE id = $1",
    )
    .bind(rec_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(left_set);

    // 3. `participant_joined` again clears `recorder_left_at`.
    let rec_rejoin = serde_json::to_vec(&json!({
        "id": "evt_rj_2",
        "event": "participant_joined",
        "room": { "name": fix.room_name },
        "participant": { "identity": "EG_join_1", "kind": "EGRESS" }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &rec_rejoin)
        .await
        .unwrap();
    let left_cleared: bool =
        sqlx::query_scalar("SELECT recorder_left_at IS NULL FROM meeting_recordings WHERE id = $1")
            .bind(rec_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert!(left_cleared);

    // 4. `participant_left` with `EG_<id>` when the DB stores `<id>` (the stripped spelling).
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'bare_123' WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let left_prefixed = serde_json::to_vec(&json!({
        "id": "evt_rl_prefixed",
        "event": "participant_left",
        "participant": { "identity": "EG_bare_123" }
    }))
    .unwrap();
    let applied_prefixed = apply_livekit_webhook_event(&db.pool, &left_prefixed)
        .await
        .unwrap();
    assert!(applied_prefixed.wake_reconcile);
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT recorder_left_at IS NOT NULL FROM meeting_recordings WHERE id = $1"
        )
        .bind(rec_id)
        .fetch_one(&db.pool)
        .await
        .unwrap()
    );

    // A UUID identity names no egress id: nothing is written, but the left still asks for a
    // comparing pass.
    sqlx::query("UPDATE meeting_recordings SET recorder_left_at = NULL WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let left_room = serde_json::to_vec(&json!({
        "id": "evt_rl_room",
        "event": "participant_left",
        "room": { "name": fix.room_name },
        "participant": { "identity": Uuid::now_v7().to_string(), "permission": { "hidden": true } }
    }))
    .unwrap();
    let applied_room = apply_livekit_webhook_event(&db.pool, &left_room)
        .await
        .unwrap();
    assert!(applied_room.wake_reconcile);
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT recorder_left_at IS NULL FROM meeting_recordings WHERE id = $1"
        )
        .bind(rec_id)
        .fetch_one(&db.pool)
        .await
        .unwrap()
    );

    // 5. `egress_ended` with finished file finishes the normal stop flow -> `processing` (`host_stopped`).
    let ended = serde_json::to_vec(&json!({
        "id": "evt_stop_finish",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "bare_123",
            "roomName": fix.room_name,
            "status": "EGRESS_COMPLETE",
            "fileResults": [{
                "filename": storage_key_of(fix.org_id, rec_id),
                "location": "https://s3.local/done.mp4",
                "size": 8192,
                "duration": "15900000000"
            }]
        }
    }))
    .unwrap();
    let applied_end = apply_livekit_webhook_event(&db.pool, &ended).await.unwrap();
    assert!(applied_end.wake_hash);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::HostStopped)
        )
    );
    let dur: Option<i32> =
        sqlx::query_scalar("SELECT duration_seconds FROM meeting_recordings WHERE id = $1")
            .bind(rec_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(dur, Some(15));

    db.finish().await;
}

#[tokio::test]
async fn webhook_recorder_joined_never_stores_egress_id_and_own_start_answer_wins() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    // R2 is `starting` with a null id in the room; a late joined event of another recording's
    // recorder (`EG_1`) must not store an `egress_id` on R2.
    let r2 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;
    let late_join = serde_json::to_vec(&json!({
        "id": "evt_late_join_eg1",
        "event": "participant_joined",
        "room": { "name": fix.room_name },
        "participant": { "identity": "EG_1", "kind": "EGRESS" }
    }))
    .unwrap();
    let applied = apply_livekit_webhook_event(&db.pool, &late_join)
        .await
        .unwrap();
    assert_eq!(
        applied,
        WebhookApplied {
            outcome: WebhookOutcome::Handled,
            wake_reconcile: false,
            wake_hash: false,
        }
    );
    assert_eq!(
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT egress_id FROM meeting_recordings WHERE id = $1"
        )
        .bind(r2)
        .fetch_one(&db.pool)
        .await
        .unwrap(),
        None
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, r2).await,
        (RecordingStatus::Starting, None)
    );

    // R2's own start answer `EG_2` (an `egress_*` event with R2's storage key) is stored and R2
    // records.
    let own_start = serde_json::to_vec(&json!({
        "id": "evt_own_start_eg2",
        "event": "egress_started",
        "egressInfo": {
            "egressId": "EG_2",
            "roomName": fix.room_name,
            "status": "EGRESS_ACTIVE",
            "roomComposite": { "fileOutputs": [{ "filepath": storage_key_of(fix.org_id, r2) }] }
        }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &own_start)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT egress_id FROM meeting_recordings WHERE id = $1"
        )
        .bind(r2)
        .fetch_one(&db.pool)
        .await
        .unwrap()
        .as_deref(),
        Some("EG_2")
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, r2).await,
        (RecordingStatus::Recording, None)
    );

    db.finish().await;
}

#[tokio::test]
async fn webhook_recorder_left_and_join_match_only_by_egress_id() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    // R1 already finished (`processing`) owning `EG_1`; R2 records in the same room with `EG_2`.
    let r1 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_1' WHERE id = $1")
        .bind(r1)
        .execute(&db.pool)
        .await
        .unwrap();
    let r2 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_2' WHERE id = $1")
        .bind(r2)
        .execute(&db.pool)
        .await
        .unwrap();

    // A late left of R1's recorder matches no active row: nothing is written on R2 or R1, but the
    // left still asks for a comparing pass.
    let late_left = serde_json::to_vec(&json!({
        "id": "evt_late_left_eg1",
        "event": "participant_left",
        "room": { "name": fix.room_name },
        "participant": { "identity": "EG_1", "kind": "EGRESS" }
    }))
    .unwrap();
    let applied_left = apply_livekit_webhook_event(&db.pool, &late_left)
        .await
        .unwrap();
    assert_eq!(
        applied_left,
        WebhookApplied {
            outcome: WebhookOutcome::Handled,
            wake_reconcile: true,
            wake_hash: false,
        }
    );
    for rec in [r1, r2] {
        assert!(
            sqlx::query_scalar::<_, bool>(
                "SELECT recorder_left_at IS NULL FROM meeting_recordings WHERE id = $1"
            )
            .bind(rec)
            .fetch_one(&db.pool)
            .await
            .unwrap(),
            "recorder_left_at must stay null for {rec}"
        );
    }

    // R2's own recorder leaves: R2 is stamped. A late joined of R1's recorder must not clear it.
    let own_left = serde_json::to_vec(&json!({
        "id": "evt_own_left_eg2",
        "event": "participant_left",
        "room": { "name": fix.room_name },
        "participant": { "identity": "EG_2", "kind": "EGRESS" }
    }))
    .unwrap();
    let applied_own_left = apply_livekit_webhook_event(&db.pool, &own_left)
        .await
        .unwrap();
    assert!(applied_own_left.wake_reconcile);
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT recorder_left_at IS NOT NULL FROM meeting_recordings WHERE id = $1"
        )
        .bind(r2)
        .fetch_one(&db.pool)
        .await
        .unwrap()
    );
    let late_join = serde_json::to_vec(&json!({
        "id": "evt_late_join_eg1",
        "event": "participant_joined",
        "room": { "name": fix.room_name },
        "participant": { "identity": "EG_1", "kind": "EGRESS" }
    }))
    .unwrap();
    let applied_join = apply_livekit_webhook_event(&db.pool, &late_join)
        .await
        .unwrap();
    assert_eq!(
        applied_join,
        WebhookApplied {
            outcome: WebhookOutcome::Handled,
            wake_reconcile: false,
            wake_hash: false,
        }
    );
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT recorder_left_at IS NOT NULL FROM meeting_recordings WHERE id = $1"
        )
        .bind(r2)
        .fetch_one(&db.pool)
        .await
        .unwrap()
    );

    // R2's own recorder rejoining clears the stamp.
    let own_join = serde_json::to_vec(&json!({
        "id": "evt_own_join_eg2",
        "event": "participant_joined",
        "room": { "name": fix.room_name },
        "participant": { "identity": "EG_2", "kind": "EGRESS" }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &own_join)
        .await
        .unwrap();
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT recorder_left_at IS NULL FROM meeting_recordings WHERE id = $1"
        )
        .bind(r2)
        .fetch_one(&db.pool)
        .await
        .unwrap()
    );

    db.finish().await;
}

#[tokio::test]
async fn webhook_egress_end_reasons_recovery_and_duplicate_egress_id() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);

    // 1. `Starting` + `egress_started` (Starting) only binds id; `egress_updated` (Ending) keeps status;
    //    `egress_updated` (Active) -> `recording`.
    let r1 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;
    for (idx, status_str, expected_status) in [
        ("1", "EGRESS_STARTING", RecordingStatus::Starting),
        ("2", "EGRESS_ENDING", RecordingStatus::Starting),
        ("3", "EGRESS_ACTIVE", RecordingStatus::Recording),
    ] {
        let body = serde_json::to_vec(&json!({
            "id": format!("evt_status_{idx}"),
            "event": "egress_updated",
            "egressInfo": {
                "egressId": "EG_r1",
                "roomName": fix.room_name,
                "status": status_str,
                "roomComposite": {
                    "fileOutputs": [{ "filepath": storage_key_of(fix.org_id, r1) }]
                }
            }
        }))
        .unwrap();
        apply_livekit_webhook_event(&db.pool, &body).await.unwrap();
        assert_eq!(
            recording_status_and_reason(&db.pool, r1).await.0,
            expected_status
        );
    }

    // 2. `LimitReached` with duration >= 4h - 60s -> `MaxDuration`.
    let limit_dur = serde_json::to_vec(&json!({
        "id": "evt_limit_dur",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_r1",
            "roomName": fix.room_name,
            "status": "EGRESS_LIMIT_REACHED",
            "fileResults": [{
                "filename": storage_key_of(fix.org_id, r1),
                "location": "https://s3.local/r1.mp4",
                "size": 1024,
                "duration": "14340000000000"
            }]
        }
    }))
    .unwrap();
    assert!(
        apply_livekit_webhook_event(&db.pool, &limit_dur)
            .await
            .unwrap()
            .wake_hash
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, r1).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::MaxDuration)
        )
    );

    // 3. `LimitReached` with duration < 4h - 60s -> `MaxSize`.
    let r2 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    let limit_size = serde_json::to_vec(&json!({
        "id": "evt_limit_size",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_r2",
            "roomName": fix.room_name,
            "status": "EGRESS_LIMIT_REACHED",
            "fileResults": [{
                "filename": storage_key_of(fix.org_id, r2),
                "location": "https://s3.local/r2.mp4",
                "size": 4_294_967_296_i64,
                "duration": "60000000000"
            }]
        }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &limit_size)
        .await
        .unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, r2).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::MaxSize)
        )
    );

    // 4. Egress ended by itself in a live meeting -> `EgressInterrupted`.
    let r3 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    let self_end = serde_json::to_vec(&json!({
        "id": "evt_self_end",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_r3",
            "roomName": fix.room_name,
            "status": "EGRESS_ABORTED",
            "fileResults": [{
                "filename": storage_key_of(fix.org_id, r3),
                "location": "https://s3.local/r3.mp4",
                "size": 1000
            }]
        }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &self_end)
        .await
        .unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, r3).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::EgressInterrupted)
        )
    );

    // 5. Egress ended without finished file -> `Failed(EgressLost)`, then late `egress_ended` with
    //    file recovers it to `Processing(EgressInterrupted)`.
    let r4 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    let no_file = serde_json::to_vec(&json!({
        "id": "evt_no_file",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_r4",
            "roomName": fix.room_name,
            "status": "EGRESS_FAILED",
            "roomComposite": { "fileOutputs": [{ "filepath": storage_key_of(fix.org_id, r4) }] }
        }
    }))
    .unwrap();
    let applied_no_file = apply_livekit_webhook_event(&db.pool, &no_file)
        .await
        .unwrap();
    assert!(!applied_no_file.wake_hash);
    assert_eq!(
        recording_status_and_reason(&db.pool, r4).await,
        (
            RecordingStatus::Failed,
            Some(RecordingEndReason::EgressLost)
        )
    );

    let recover = serde_json::to_vec(&json!({
        "id": "evt_recover",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_r4",
            "roomName": fix.room_name,
            "status": "EGRESS_COMPLETE",
            "fileResults": [{
                "filename": storage_key_of(fix.org_id, r4),
                "location": "https://s3.local/r4.mp4",
                "size": 2048
            }]
        }
    }))
    .unwrap();
    assert!(
        apply_livekit_webhook_event(&db.pool, &recover)
            .await
            .unwrap()
            .wake_hash
    );
    assert_eq!(
        recording_status_and_reason(&db.pool, r4).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::EgressInterrupted)
        )
    );

    // 6. Egress ended after meeting closed (no prior reason on row) -> `MeetingEnded`.
    let r5 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    fix.service
        .end_meeting(&host_c, fix.meeting_id)
        .await
        .unwrap();
    // Simulate a row that still had `end_reason = NULL` (e.g. closed before row inserted / test setup)
    // OR check `Active` on a starting row after meeting closed -> `Stopping(MeetingEnded)`.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(r5)
        .execute(&db.pool)
        .await
        .unwrap();
    let r6 = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Starting,
    )
    .await;
    let active_after_close = serde_json::to_vec(&json!({
        "id": "evt_active_closed",
        "event": "egress_started",
        "egressInfo": {
            "egressId": "EG_r6",
            "roomName": fix.room_name,
            "status": "EGRESS_ACTIVE",
            "roomComposite": { "fileOutputs": [{ "filepath": storage_key_of(fix.org_id, r6) }] }
        }
    }))
    .unwrap();
    let applied_closed = apply_livekit_webhook_event(&db.pool, &active_after_close)
        .await
        .unwrap();
    assert!(applied_closed.wake_reconcile);
    assert_eq!(
        recording_status_and_reason(&db.pool, r6).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MeetingEnded)
        )
    );

    // Clear `end_reason` via `apply_job` on a fresh `Starting` row after close with terminal file -> `MeetingEnded`.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(r6)
        .execute(&db.pool)
        .await
        .unwrap();
    let fix2 = setup_live_meeting(&db.pool, false).await;
    let host2 = caller(fix2.org_id, fix2.host_id, OrgRole::Member);
    let r7 = create_recording_in_status(
        &db.pool,
        fix2.org_id,
        fix2.meeting_id,
        fix2.session_number,
        &fix2.room_name,
        Some(fix2.host_id),
        RecordingStatus::Starting,
    )
    .await;
    fix2.service
        .end_meeting(&host2, fix2.meeting_id)
        .await
        .unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, r7).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MeetingEnded)
        )
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(r7)
        .execute(&db.pool)
        .await
        .unwrap();
    // Test `r8` (whose meeting is now `idle` with rotated room, so `meeting_is_live_in_room` is false).
    let r8 = create_recording_in_status(
        &db.pool,
        fix2.org_id,
        fix2.meeting_id,
        fix2.session_number,
        &fix2.room_name,
        Some(fix2.host_id),
        RecordingStatus::Recording,
    )
    .await;
    // `fix2.meeting_id` is now `idle` with rotated room, so `meeting_is_live_in_room` is false.
    let ended_closed = serde_json::to_vec(&json!({
        "id": "evt_ended_closed",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_r8",
            "roomName": fix2.room_name,
            "status": "EGRESS_COMPLETE",
            "fileResults": [{
                "filename": storage_key_of(fix2.org_id, r8),
                "location": "https://s3.local/r8.mp4",
                "size": 1024
            }]
        }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &ended_closed)
        .await
        .unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, r8).await,
        (
            RecordingStatus::Processing,
            Some(RecordingEndReason::MeetingEnded)
        )
    );

    // 7. An event with `EG_r1` (already on `r1`) but the key of `r9` never moves the id to `r9`,
    //    does not fail or error-loop, and commits the dedupe row.
    let r9 = create_recording_in_status(
        &db.pool,
        fix2.org_id,
        fix2.meeting_id,
        fix2.session_number,
        &fix2.room_name,
        Some(fix2.host_id),
        RecordingStatus::Starting,
    )
    .await;
    let dup_event = serde_json::to_vec(&json!({
        "id": "evt_dup_egress_id",
        "event": "egress_started",
        "egressInfo": {
            "egressId": "EG_r1",
            "roomName": fix2.room_name,
            "status": "EGRESS_ACTIVE",
            "roomComposite": { "fileOutputs": [{ "filepath": storage_key_of(fix2.org_id, r9) }] }
        }
    }))
    .unwrap();
    assert_eq!(
        apply_livekit_webhook_event(&db.pool, &dup_event)
            .await
            .unwrap()
            .outcome,
        WebhookOutcome::Handled
    );
    assert_eq!(
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT egress_id FROM meeting_recordings WHERE id = $1"
        )
        .bind(r9)
        .fetch_one(&db.pool)
        .await
        .unwrap(),
        None
    );
    let dedupe_committed: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM livekit_webhook_events WHERE event_id = 'evt_dup_egress_id')",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(dedupe_committed);

    db.finish().await;
}

#[tokio::test]
async fn webhook_orphans_malformed_egress_info_non_our_keys_and_dedupe() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    // 1. Existing row with wrong room or wrong org key or already-bound different egress_id NEVER becomes an orphan.
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    let wrong_room = serde_json::to_vec(&json!({
        "id": "evt_wrong_room",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_wrong_room",
            "roomName": "other_room",
            "status": "EGRESS_COMPLETE",
            "fileResults": [{
                "filename": storage_key_of(fix.org_id, rec_id),
                "location": "https://s3.local/x.mp4",
                "size": 1024
            }]
        }
    }))
    .unwrap();
    let applied_wrong_room = apply_livekit_webhook_event(&db.pool, &wrong_room)
        .await
        .unwrap();
    assert!(!applied_wrong_room.wake_hash);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_id).await.0,
        RecordingStatus::Recording
    );

    let wrong_org_key = storage_key_of(Uuid::now_v7(), rec_id);
    let wrong_key = serde_json::to_vec(&json!({
        "id": "evt_wrong_key",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_wrong_key",
            "roomName": fix.room_name,
            "status": "EGRESS_COMPLETE",
            "roomComposite": { "fileOutputs": [{ "filepath": wrong_org_key }] }
        }
    }))
    .unwrap();
    let applied_wrong_key = apply_livekit_webhook_event(&db.pool, &wrong_key)
        .await
        .unwrap();
    assert!(!applied_wrong_key.wake_hash);

    let orphan_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(orphan_count, 0);

    // 2. Delete recording, meeting, and organization -> `egress_ended` with strict key inserts into
    //    `meeting_recording_orphan_keys` and sets `wake_hash = true`.
    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let expected_key = storage_key_of(fix.org_id, rec_id);
    let orphan_evt = serde_json::to_vec(&json!({
        "id": "evt_orphan_1",
        "event": "egress_ended",
        "egressInfo": {
            "egressId": "EG_orphan_1",
            "roomName": fix.room_name,
            "status": "EGRESS_COMPLETE",
            "fileResults": [{
                "filename": expected_key,
                "location": "https://s3.local/orphan.mp4",
                "size": 2048
            }]
        }
    }))
    .unwrap();
    let applied_orphan = apply_livekit_webhook_event(&db.pool, &orphan_evt)
        .await
        .unwrap();
    assert_eq!(
        applied_orphan,
        WebhookApplied {
            outcome: WebhookOutcome::Handled,
            wake_reconcile: false,
            wake_hash: true,
        }
    );
    let stored_orphan: Option<String> = sqlx::query_scalar(
        "SELECT storage_key FROM meeting_recording_orphan_keys WHERE storage_key = $1",
    )
    .bind(&expected_key)
    .fetch_optional(&db.pool)
    .await
    .unwrap();
    assert_eq!(stored_orphan.as_deref(), Some(expected_key.as_str()));

    // Duplicate webhook event id is deduplicated and returns wake flags false.
    let dup_orphan = apply_livekit_webhook_event(&db.pool, &orphan_evt)
        .await
        .unwrap();
    assert_eq!(
        dup_orphan,
        WebhookApplied {
            outcome: WebhookOutcome::Handled,
            wake_reconcile: false,
            wake_hash: false,
        }
    );

    // 3. Missing `egressInfo`, malformed `egressInfo`, and non-our keys all return `Handled` (NOT
    //    `Invalid`), commit their dedupe row, and change nothing else.
    for (idx, body) in [
        json!({ "id": "evt_no_info", "event": "egress_started" }),
        json!({ "id": "evt_bad_info_str", "event": "egress_ended", "egressInfo": "not-an-object" }),
        json!({ "id": "evt_bad_info_arr", "event": "egress_updated", "egressInfo": { "fileResults": 42 } }),
        json!({
            "id": "evt_other_key",
            "event": "egress_ended",
            "egressInfo": {
                "egressId": "EG_other",
                "roomName": "other",
                "status": "EGRESS_COMPLETE",
                "roomComposite": { "fileOutputs": [{ "filepath": "other/prefix/file.mp4" }] }
            }
        }),
        json!({
            "id": "evt_upper_uuid_key",
            "event": "egress_ended",
            "egressInfo": {
                "egressId": "EG_upper",
                "roomName": "other",
                "status": "EGRESS_COMPLETE",
                "roomComposite": {
                    "fileOutputs": [{
                        "filepath": format!(
                            "egress/{}/{}.mp4",
                            Uuid::now_v7().hyphenated().to_string().to_uppercase(),
                            Uuid::now_v7().hyphenated()
                        )
                    }]
                }
            }
        }),
    ]
    .into_iter()
    .enumerate()
    {
        let event_id = body["id"].as_str().unwrap().to_owned();
        let bytes = serde_json::to_vec(&body).unwrap();
        let applied = apply_livekit_webhook_event(&db.pool, &bytes)
            .await
            .unwrap();
        assert_eq!(
            applied,
            WebhookApplied {
                outcome: WebhookOutcome::Handled,
                wake_reconcile: false,
                wake_hash: false,
            },
            "case {idx}"
        );
        let deduped: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM livekit_webhook_events WHERE event_id = $1)",
        )
        .bind(&event_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert!(deduped, "case {idx} should commit dedupe row");
    }

    let orphan_total: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meeting_recording_orphan_keys")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(orphan_total, 1);

    let _ = sqlx::query("SELECT 1")
        .fetch_one(&db.pool)
        .await
        .unwrap()
        .len();

    db.finish().await;
}
