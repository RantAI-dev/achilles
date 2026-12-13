//! PostgreSQL service tests for W3-6: kick/end job writes, room rotation, session reset,
//! guarded remove_participant/delete_room handlers, and webhook handling for deleted rows.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_meetings::{
    AdmissionState, CreateMeetingInput, KIND_DELETE_ROOM, KIND_REAP, KIND_REMOVE_PARTICIPANT,
    MediaPlane, MeetingStatus, UpdateMeetingSettingsInput, WebhookOutcome, apply_livekit_webhook,
    register_job_handlers,
};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::support::{FakeMediaPlane, MediaCall, caller, insert_member, insert_org, make_service};

async fn run_due_jobs(db: &TestDb, org_id: Uuid, kind: &str, media: Arc<dyn MediaPlane>) {
    let registry = register_job_handlers(JobRegistry::new(), Some(media)).unwrap();
    let now_ms: i64 = sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    run_due_jobs_for_org(&db.pool, &registry, org_id, Some(kind), now_ms + 1_000, 50)
        .await
        .unwrap();
}

#[tokio::test]
async fn kick_on_idle_vs_live_and_skip_if_admitted_guard() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let alice = insert_member(&db.pool, org, "Alice", OrgRole::Member).await;
    let bob = insert_member(&db.pool, org, "Bob", OrgRole::Member).await;
    let carol = insert_member(&db.pool, org, "Carol", OrgRole::Member).await;
    let dave = insert_member(&db.pool, org, "Dave", OrgRole::Member).await;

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
                kind: "scheduled".to_owned(),
                title: "Kick Jobs".to_owned(),
                participant_ids: vec![
                    alice.to_string(),
                    bob.to_string(),
                    carol.to_string(),
                    dave.to_string(),
                ],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;

    // Kick on idle writes no remove_participant job.
    let kicked_idle = svc.kick_participant(&host_c, mid, alice).await.unwrap();
    assert_eq!(
        kicked_idle
            .participants
            .iter()
            .find(|p| p.user_id == alice)
            .unwrap()
            .admission_state,
        AdmissionState::Rejected
    );
    let idle_jobs: i64 =
        sqlx::query_scalar("SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = $2")
            .bind(org)
            .bind(KIND_REMOVE_PARTICIPANT)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(idle_jobs, 0);

    // Go live, re-admit Alice, kick Bob (not connected) and Carol (connected).
    svc.admit_participant(&host_c, mid, alice).await.unwrap();
    svc.join_meeting(&host_c, mid).await.unwrap();
    let carol_pid: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(mid)
    .bind(carol)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    let room = format!("m_{mid}");
    let joined_evt = json!({
        "id": "evt-carol-join",
        "event": "participant_joined",
        "room": { "name": room },
        "participant": { "identity": carol_pid.hyphenated().to_string(), "sid": "PA_carol" }
    });
    assert_eq!(
        apply_livekit_webhook(&db.pool, joined_evt.to_string().as_bytes())
            .await
            .unwrap(),
        WebhookOutcome::Handled
    );

    // Kick Bob while not connected: writes one remove_participant with skipIfAdmitted: true.
    svc.kick_participant(&host_c, mid, bob).await.unwrap();
    // Kick Carol while connected (last connected): writes remove_participant + restarts empty timer.
    svc.kick_participant(&host_c, mid, carol).await.unwrap();

    let rows = sqlx::query(
        "SELECT payload FROM scheduled_jobs WHERE org_id = $1 AND kind = $2 AND status = 'pending' ORDER BY id ASC",
    )
    .bind(org)
    .bind(KIND_REMOVE_PARTICIPANT)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 2);
    for row in &rows {
        let payload: Value = row.try_get("payload").unwrap();
        assert_eq!(payload["skipIfAdmitted"], json!(true));
    }

    let empty_since_set: bool =
        sqlx::query_scalar("SELECT empty_since IS NOT NULL FROM meetings WHERE id = $1")
            .bind(mid)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert!(empty_since_set);

    let pending_reap: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = $2 AND status = 'pending'",
    )
    .bind(org)
    .bind(KIND_REAP)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(pending_reap, 1);

    // Dave is connected, kicked and re-admitted without reconnecting: LiveKit still holds his
    // pre-kick connection while the database says disconnected, so his job must still remove him.
    let pid = |user: Uuid| {
        let pool = db.pool.clone();
        async move {
            sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
            )
            .bind(mid)
            .bind(user)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let dave_pid = pid(dave).await;
    let bob_pid = pid(bob).await;
    let joined = |id: &str, identity: Uuid, sid: &str| {
        json!({
            "id": id,
            "event": "participant_joined",
            "room": { "name": format!("m_{mid}") },
            "participant": { "identity": identity.hyphenated().to_string(), "sid": sid }
        })
        .to_string()
    };
    apply_livekit_webhook(
        &db.pool,
        joined("evt-dave-join", dave_pid, "PA_dave").as_bytes(),
    )
    .await
    .unwrap();
    svc.kick_participant(&host_c, mid, dave).await.unwrap();
    svc.admit_participant(&host_c, mid, dave).await.unwrap();

    // Re-admit Bob and let him reconnect before the job runs: Bob's guarded job skips RPC.
    // Deactivate Carol's membership after re-admitting Carol: Carol's guarded job STILL removes!
    svc.admit_participant(&host_c, mid, bob).await.unwrap();
    apply_livekit_webhook(
        &db.pool,
        joined("evt-bob-join", bob_pid, "PA_bob").as_bytes(),
    )
    .await
    .unwrap();
    svc.admit_participant(&host_c, mid, carol).await.unwrap();
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org)
        .bind(carol)
        .execute(&db.pool)
        .await
        .unwrap();

    let _ = media.take_calls();
    run_due_jobs(
        &db,
        org,
        KIND_REMOVE_PARTICIPANT,
        Arc::clone(&media) as Arc<dyn MediaPlane>,
    )
    .await;
    let calls = media.take_calls();
    assert_eq!(
        calls,
        vec![
            MediaCall::RemoveParticipant {
                room: room.clone(),
                identity: carol_pid.hyphenated().to_string(),
            },
            MediaCall::RemoveParticipant {
                room: room.clone(),
                identity: dave_pid.hyphenated().to_string(),
            },
        ]
    );
    let dave_connected: bool = sqlx::query_scalar(
        "SELECT connected_at IS NOT NULL FROM meeting_participants WHERE id = $1",
    )
    .bind(dave_pid)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(!dave_connected);

    db.finish().await;
}

#[tokio::test]
async fn end_rotates_room_resets_session_and_delete_room_guard_runs_old_room() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let guest = insert_member(&db.pool, org, "Guest", OrgRole::Guest).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(
        db.pool.clone(),
        Some(Arc::clone(&media) as Arc<dyn MediaPlane>),
    );
    let host_c = caller(org, host, OrgRole::Member);

    // Idle instant meeting end writes no delete_room job.
    let instant = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Idle Instant".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let ended_idle = svc.end_meeting(&host_c, instant.meeting.id).await.unwrap();
    assert_eq!(ended_idle.meeting.status, MeetingStatus::Ended);
    let del_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = $2")
            .bind(org)
            .bind(KIND_DELETE_ROOM)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(del_count, 0);

    // Scheduled meeting with lobby on: start session 1, lock + deny guest, then end.
    let sched = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Weekly".to_owned(),
                participant_ids: vec![guest.to_string()],
                is_lobby_enabled: true,
            },
        )
        .await
        .unwrap();
    let mid = sched.meeting.id;
    let first_join = svc.join_meeting(&host_c, mid).await.unwrap();
    assert_eq!(first_join.room_name, format!("m_{mid}"));
    svc.deny_participant(&host_c, mid, guest).await.unwrap();
    svc.update_settings(
        &host_c,
        mid,
        UpdateMeetingSettingsInput {
            is_locked: Some(true),
            is_lobby_enabled: None,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let closed = svc.end_meeting(&host_c, mid).await.unwrap();
    assert_eq!(closed.meeting.status, MeetingStatus::Idle);
    assert!(!closed.meeting.is_locked);
    assert!(closed.meeting.is_lobby_enabled);
    assert_eq!(
        closed
            .participants
            .iter()
            .find(|p| p.user_id == guest)
            .unwrap()
            .admission_state,
        AdmissionState::Pending
    );

    // Start session 2 BEFORE running the delete_room job for session 1!
    let second_join = svc.join_meeting(&host_c, mid).await.unwrap();
    assert_ne!(second_join.room_name, first_join.room_name);
    assert!(second_join.room_name.starts_with(&format!("m_{mid}_")));

    // Also enqueue a delete_room job targeting the CURRENT live room (should be skipped by guard).
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, dedupe_key, payload, run_at) \
         VALUES ($1, $2, $3, NULL, $4, now())",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(KIND_DELETE_ROOM)
    .bind(json!({ "meetingId": mid, "roomName": second_join.room_name }))
    .execute(&db.pool)
    .await
    .unwrap();

    let _ = media.take_calls();
    run_due_jobs(
        &db,
        org,
        KIND_DELETE_ROOM,
        Arc::clone(&media) as Arc<dyn MediaPlane>,
    )
    .await;
    let calls = media.take_calls();
    assert_eq!(
        calls,
        vec![MediaCall::DeleteRoom {
            room: first_join.room_name,
        }]
    );

    db.finish().await;
}

#[tokio::test]
async fn webhook_for_deleted_participant_row_in_live_room_schedules_removal() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let guest = insert_member(&db.pool, org, "Guest", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);

    let m = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Deleted Row".to_owned(),
                participant_ids: vec![guest.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = m.meeting.id;
    let joined = svc.join_meeting(&host_c, mid).await.unwrap();

    let guest_pid: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(mid)
    .bind(guest)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    sqlx::query("DELETE FROM meeting_participants WHERE id = $1")
        .bind(guest_pid)
        .execute(&db.pool)
        .await
        .unwrap();

    let evt = json!({
        "id": "evt-deleted-row",
        "event": "participant_joined",
        "room": { "name": joined.room_name },
        "participant": { "identity": guest_pid.hyphenated().to_string(), "sid": "PA_gone" }
    });
    assert_eq!(
        apply_livekit_webhook(&db.pool, evt.to_string().as_bytes())
            .await
            .unwrap(),
        WebhookOutcome::Handled
    );

    let rows = sqlx::query(
        "SELECT payload FROM scheduled_jobs WHERE org_id = $1 AND kind = $2 AND status = 'pending'",
    )
    .bind(org)
    .bind(KIND_REMOVE_PARTICIPANT)
    .fetch_all(&db.pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 1);
    let payload: Value = rows[0].try_get("payload").unwrap();
    assert_eq!(
        payload["identity"],
        json!(guest_pid.hyphenated().to_string())
    );
    assert!(payload.get("skipIfAdmitted").is_none());

    db.finish().await;
}

/// A media plane whose `delete_room` checks, from another connection, whether the meeting row is
/// still locked by the job. Every other call is unused by the delete_room handler.
struct LockProbeMedia {
    pool: sqlx::PgPool,
    meeting_id: Uuid,
    row_locked_during_rpc: std::sync::Mutex<Option<bool>>,
}

impl MediaPlane for LockProbeMedia {
    fn create_room<'a>(
        &'a self,
        _room: &'a str,
        _config: achilles_meetings::RoomConfig,
    ) -> achilles_meetings::BoxFuture<'a, Result<(), achilles_meetings::MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn delete_room<'a>(
        &'a self,
        _room: &'a str,
    ) -> achilles_meetings::BoxFuture<'a, Result<(), achilles_meetings::MediaError>> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.unwrap();
            sqlx::query("SET LOCAL lock_timeout = '200ms'")
                .execute(&mut *tx)
                .await
                .unwrap();
            let probe = sqlx::query("SELECT 1 FROM meetings WHERE id = $1 FOR UPDATE")
                .bind(self.meeting_id)
                .execute(&mut *tx)
                .await;
            let locked = match probe {
                Ok(_) => false,
                Err(sqlx::Error::Database(err)) if err.code().as_deref() == Some("55P03") => true,
                Err(err) => panic!("lock probe failed: {err}"),
            };
            *self.row_locked_during_rpc.lock().unwrap() = Some(locked);
            Ok(())
        })
    }

    fn remove_participant<'a>(
        &'a self,
        _room: &'a str,
        _identity: &'a str,
    ) -> achilles_meetings::BoxFuture<'a, Result<(), achilles_meetings::MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn mute_participant<'a>(
        &'a self,
        _room: &'a str,
        _identity: &'a str,
    ) -> achilles_meetings::BoxFuture<'a, Result<(), achilles_meetings::MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn mute_all<'a>(
        &'a self,
        _room: &'a str,
        _keep_identity: &'a str,
    ) -> achilles_meetings::BoxFuture<'a, Result<(), achilles_meetings::MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn issue_join_token(
        &self,
        _room: &str,
        _grant: &achilles_meetings::JoinGrant,
        _now_secs: i64,
    ) -> Result<achilles_meetings::JoinToken, achilles_meetings::MediaError> {
        Err(achilles_meetings::MediaError::Transport(
            "unused".to_owned(),
        ))
    }
}

// The first session keeps the room name `m_{id}`, so a join that turns the meeting live between the
// job's read and its DeleteRoom call would lose its room. The job must hold the row through the call.
#[tokio::test]
async fn delete_room_holds_the_meeting_row_through_the_rpc() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let svc = make_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let host_c = caller(org, host, OrgRole::Member);

    let created = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Supplier contract review".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid = created.meeting.id;

    // What the webhook writes after a stale join to the idle room.
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, dedupe_key, payload, run_at) \
         VALUES ($1, $2, $3, NULL, $4, now())",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(KIND_DELETE_ROOM)
    .bind(json!({ "meetingId": mid, "roomName": format!("m_{mid}") }))
    .execute(&db.pool)
    .await
    .unwrap();

    let probe = Arc::new(LockProbeMedia {
        pool: db.pool.clone(),
        meeting_id: mid,
        row_locked_during_rpc: std::sync::Mutex::new(None),
    });
    run_due_jobs(
        &db,
        org,
        KIND_DELETE_ROOM,
        Arc::clone(&probe) as Arc<dyn MediaPlane>,
    )
    .await;

    assert_eq!(*probe.row_locked_during_rpc.lock().unwrap(), Some(true));

    db.finish().await;
}
