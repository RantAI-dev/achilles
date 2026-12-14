//! PostgreSQL tests for reconcile concurrency, scheduler job non-interference, pool-of-2
//! execution, stray sweep, loop wake/tick/shutdown, and `revert_idle_after_create_failure`.

use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_db::jobs::{JobRegistry, run_due_jobs_for_org};
use achilles_meetings::calls::{
    CallMediaKind, KIND_RING_TIMEOUT, StartCallInput, register_call_job_handlers,
};
use achilles_meetings::recordings_for_test::{
    ReconcileTimings, run_recording_reconcile_with_timings,
};
use achilles_meetings::{
    AddParticipantsInput, BoxFuture, CreateMeetingInput, EgressJob, EgressPlane, EgressStatus,
    JoinGrant, JoinToken, KIND_REMOVE_PARTICIPANT, MediaError, MediaPlane, MeetingError,
    RecordingEndReason, RecordingReconcileDeps, RecordingStatus, RecordingWakes, RoomConfig,
    apply_livekit_webhook_event, reconcile_once, register_job_handlers,
};
use serde_json::json;
use sqlx::Row;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::calls_service::{insert_dm, make_call_service};
use crate::pg::TestDb;
use crate::recordings_support::{
    EgressCall, FakeEgressPlane, create_recording_in_status, default_recording_config,
    make_recording_service, recording_status_and_reason, setup_live_meeting,
};
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

fn storage_key_of(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.mp4",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

fn make_deps(
    pool: sqlx::PgPool,
    fake: &Arc<FakeEgressPlane>,
    enabled: bool,
    wakes: RecordingWakes,
) -> RecordingReconcileDeps {
    RecordingReconcileDeps {
        pool,
        egress: Arc::clone(fake) as Arc<dyn EgressPlane>,
        enabled,
        wakes,
    }
}

struct BlockingFailMedia {
    entered: Arc<Notify>,
    release: Arc<Notify>,
}

impl MediaPlane for BlockingFailMedia {
    fn create_room<'a>(
        &'a self,
        _room: &'a str,
        _config: RoomConfig,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async move {
            self.entered.notify_one();
            self.release.notified().await;
            Err(MediaError::Upstream(502))
        })
    }

    fn delete_room<'a>(&'a self, _room: &'a str) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn remove_participant<'a>(
        &'a self,
        _room: &'a str,
        _identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn mute_participant<'a>(
        &'a self,
        _room: &'a str,
        _identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn mute_all<'a>(
        &'a self,
        _room: &'a str,
        _keep_identity: &'a str,
    ) -> BoxFuture<'a, Result<(), MediaError>> {
        Box::pin(async { Ok(()) })
    }

    fn issue_join_token(
        &self,
        _room: &str,
        _grant: &JoinGrant,
        now_secs: i64,
    ) -> Result<JoinToken, MediaError> {
        Ok(JoinToken {
            token: "tok".to_owned(),
            expires_at_secs: now_secs + 60,
        })
    }
}

#[tokio::test]
async fn reconcile_blocked_in_livekit_allows_kick_and_ring_timeout_and_runs_on_pool_of_2() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let bob = insert_member(&db.pool, fix.org_id, "Bob", OrgRole::Member).await;
    let callee = insert_member(&db.pool, fix.org_id, "Callee", OrgRole::Member).await;

    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            AddParticipantsInput {
                user_ids: vec![bob.to_string()],
            },
        )
        .await
        .unwrap();

    // Schedule a kick (`meetings.remove_participant`) and a call `calls.ring_timeout` in the
    // same organization.
    fix.service
        .kick_participant(&host_c, fix.meeting_id, bob)
        .await
        .unwrap();

    let dm = insert_dm(&db.pool, fix.org_id, fix.host_id, callee).await;
    let fake_media = FakeMediaPlane::new();
    let call_svc = make_call_service(
        db.pool.clone(),
        Some(Arc::clone(&fake_media) as Arc<dyn MediaPlane>),
    );
    call_svc
        .start_call(
            &host_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();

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
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_gate_test' WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let fake = FakeEgressPlane::new();
    let mut lr_gate = fake.push_list_room_gate();
    let mut hr_gate = fake.push_has_recorder_gate();
    let mut stop_gate = fake.push_stop_gate();
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_gate_test".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(true));

    let deps = make_deps(db.pool.clone(), &fake, false, RecordingWakes::new(None));
    let pass_task = tokio::spawn(async move { reconcile_once(&deps).await });

    lr_gate.wait_entered().await;

    // While `list_room` is blocked: kick job runs to completion!
    let registry = JobRegistry::new();
    let registry = register_job_handlers(
        registry,
        Some(Arc::clone(&fake_media) as Arc<dyn MediaPlane>),
    )
    .unwrap();
    let registry =
        register_call_job_handlers(registry, Some(fake_media as Arc<dyn MediaPlane>)).unwrap();
    let kick_rep = run_due_jobs_for_org(
        &db.pool,
        &registry,
        fix.org_id,
        Some(KIND_REMOVE_PARTICIPANT),
        0,
        10,
    )
    .await
    .unwrap();
    assert_eq!(kick_rep.succeeded, 1);

    lr_gate.release();
    hr_gate.wait_entered().await;
    hr_gate.release();
    stop_gate.wait_entered().await;

    // While `stop` is blocked: `calls.ring_timeout` runs to completion!
    let ring_rep = run_due_jobs_for_org(
        &db.pool,
        &registry,
        fix.org_id,
        Some(KIND_RING_TIMEOUT),
        35,
        10,
    )
    .await
    .unwrap();
    assert_eq!(ring_rep.succeeded, 1);

    stop_gate.release();
    pass_task.await.unwrap().unwrap();

    // Pool of size 2 must be enough for `reconcile_once` (1 guard connection + 1 working connection)
    // including active rows, LiveKit stop, and stray sweep.
    let opts = PgConnectOptions::from_str(&std::env::var("TEST_DATABASE_URL").unwrap())
        .unwrap()
        .database(db.db_name());
    let small_pool = PgPoolOptions::new()
        .max_connections(2)
        .connect_with(opts)
        .await
        .unwrap();
    let small_deps = make_deps(small_pool.clone(), &fake, true, RecordingWakes::new(None));
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_gate_test".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(true));
    fake.push_list_active_answer(Ok(vec![EgressJob {
        egress_id: "EG_small_stray".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: Some(storage_key_of(fix.org_id, Uuid::now_v7())),
        status: EgressStatus::Active,
        file: None,
    }]));
    let small_rep = tokio::time::timeout(Duration::from_secs(10), reconcile_once(&small_deps))
        .await
        .expect("reconcile_once must finish on a pool of 2")
        .unwrap();
    assert_eq!(small_rep.active_checked, 1);
    assert!(small_rep.stray_sweep_ran);
    assert_eq!(small_rep.strays_stopped, 1);
    small_pool.close().await;

    db.finish().await;
}

#[tokio::test]
async fn reconcile_stray_sweep_stops_non_active_ignores_foreign_and_respects_flag_and_race() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let fake = FakeEgressPlane::new();

    let rec_proc = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let rec_ready = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Ready,
    )
    .await;
    let rec_failed = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Failed,
    )
    .await;
    let rec_active = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_active' WHERE id = $1")
        .bind(rec_active)
        .execute(&db.pool)
        .await
        .unwrap();
    let missing_id = Uuid::now_v7();

    // 1. Flag off (`enabled = false`): active rows still settle, stray sweep does NOT run.
    sqlx::query(
        "UPDATE meeting_recordings SET started_at = now() - interval '246 minutes' WHERE id = $1",
    )
    .bind(rec_active)
    .execute(&db.pool)
    .await
    .unwrap();
    let deps_off = make_deps(db.pool.clone(), &fake, false, RecordingWakes::new(None));
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_active".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(true));
    let rep_off = reconcile_once(&deps_off).await.unwrap();
    assert!(!rep_off.stray_sweep_ran);
    assert_eq!(
        recording_status_and_reason(&db.pool, rec_active).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MaxDuration)
        )
    );
    assert!(
        !fake
            .take_calls()
            .iter()
            .any(|c| matches!(c, EgressCall::ListActive))
    );

    // 2. Flag on (`enabled = true`): stops missing, processing, ready, failed; keeps active and
    //    foreign keys untouched.
    let deps_on = make_deps(db.pool.clone(), &fake, true, RecordingWakes::new(None));
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_active".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Ending,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(true));
    fake.push_list_active_answer(Ok(vec![
        EgressJob {
            egress_id: "EG_stray_missing".to_owned(),
            room_name: "r1".to_owned(),
            requested_key: Some(storage_key_of(fix.org_id, missing_id)),
            status: EgressStatus::Active,
            file: None,
        },
        EgressJob {
            egress_id: "EG_stray_proc".to_owned(),
            room_name: "r2".to_owned(),
            requested_key: Some(storage_key_of(fix.org_id, rec_proc)),
            status: EgressStatus::Active,
            file: None,
        },
        EgressJob {
            egress_id: "EG_stray_ready".to_owned(),
            room_name: "r3".to_owned(),
            requested_key: Some(storage_key_of(fix.org_id, rec_ready)),
            status: EgressStatus::Active,
            file: None,
        },
        EgressJob {
            egress_id: "EG_stray_failed".to_owned(),
            room_name: "r4".to_owned(),
            requested_key: Some(storage_key_of(fix.org_id, rec_failed)),
            status: EgressStatus::Active,
            file: None,
        },
        EgressJob {
            egress_id: "EG_active".to_owned(),
            room_name: fix.room_name.clone(),
            requested_key: Some(storage_key_of(fix.org_id, rec_active)),
            status: EgressStatus::Ending,
            file: None,
        },
        EgressJob {
            egress_id: "EG_foreign_1".to_owned(),
            room_name: "other".to_owned(),
            requested_key: Some("other/recording.mp4".to_owned()),
            status: EgressStatus::Active,
            file: None,
        },
        EgressJob {
            egress_id: "EG_foreign_2".to_owned(),
            room_name: "other2".to_owned(),
            requested_key: None,
            status: EgressStatus::Active,
            file: None,
        },
    ]));
    let rep_on = reconcile_once(&deps_on).await.unwrap();
    assert!(rep_on.stray_sweep_ran);
    assert_eq!(rep_on.strays_stopped, 4);
    let stopped_ids: Vec<String> = fake
        .take_calls()
        .into_iter()
        .filter_map(|c| match c {
            EgressCall::Stop { egress_id } => Some(egress_id),
            _ => None,
        })
        .collect();
    assert_eq!(
        stopped_ids,
        vec![
            "EG_stray_missing",
            "EG_stray_proc",
            "EG_stray_ready",
            "EG_stray_failed",
        ]
    );

    // 3. Row inserted AFTER `list_active` answered is NOT treated as a stray.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_active)
        .execute(&db.pool)
        .await
        .unwrap();
    let new_rec_id = Uuid::now_v7();
    let mut la_gate = fake.push_list_active_gate();
    fake.push_list_active_answer(Ok(vec![EgressJob {
        egress_id: "EG_inserted_during_list".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: Some(storage_key_of(fix.org_id, new_rec_id)),
        status: EgressStatus::Active,
        file: None,
    }]));
    let deps_race = deps_on.clone();
    let sweep_task = tokio::spawn(async move { reconcile_once(&deps_race).await });
    la_gate.wait_entered().await;

    sqlx::query(
        "INSERT INTO meeting_recordings \
             (id, org_id, meeting_id, session_number, status, livekit_room_name, storage_key) \
         VALUES ($1, $2, $3, $4, 'starting', $5, $6)",
    )
    .bind(new_rec_id)
    .bind(fix.org_id)
    .bind(fix.meeting_id)
    .bind(fix.session_number)
    .bind(&fix.room_name)
    .bind(storage_key_of(fix.org_id, new_rec_id))
    .execute(&db.pool)
    .await
    .unwrap();

    la_gate.release();
    let rep_race = sweep_task.await.unwrap().unwrap();
    assert_eq!(rep_race.strays_stopped, 0);
    assert!(
        !fake
            .take_calls()
            .iter()
            .any(|c| matches!(c, EgressCall::Stop { .. }))
    );

    db.finish().await;
}

#[tokio::test]
async fn reconcile_advisory_lock_skips_concurrent_pass_and_loop_wake_tick_shutdown() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let fake = FakeEgressPlane::new();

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
    sqlx::query("UPDATE meeting_recordings SET egress_id = 'EG_loop' WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // 1. Two passes at once: second skips immediately without calling LiveKit.
    let wakes = RecordingWakes::new(None);
    let deps = make_deps(db.pool.clone(), &fake, false, wakes.clone());
    let mut gate1 = fake.push_list_room_gate();
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_loop".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(true));

    let deps1 = deps.clone();
    let pass1 = tokio::spawn(async move { reconcile_once(&deps1).await });
    gate1.wait_entered().await;

    let rep2 = reconcile_once(&deps).await.unwrap();
    assert!(rep2.skipped);
    gate1.release();
    let rep1 = pass1.await.unwrap().unwrap();
    assert!(!rep1.skipped);
    let _ = fake.take_calls();

    // 2. Loop: startup pass (stray sweep + active), Notify wake during running pass gives one
    //    more pass after it (verified deterministically with a second gate, no sleep), idle pass
    //    calls LiveKit for nothing, tick fires, shutdown cancels hanging LiveKit call.
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let timings = ReconcileTimings {
        poll_interval: Duration::from_secs(60),
        stray_sweep_interval: Duration::from_secs(60),
    };

    let mut lr_gate1 = fake.push_list_room_gate();
    let mut hr_gate1 = fake.push_has_recorder_gate();
    let mut lr_gate2 = fake.push_list_room_gate();
    let mut hr_gate2 = fake.push_has_recorder_gate();
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_loop".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(true));
    fake.push_list_active_answer(Ok(Vec::new()));
    fake.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_loop".to_owned(),
        room_name: fix.room_name.clone(),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }]));
    fake.push_has_recorder_answer(Ok(true));

    let loop_deps = make_deps(db.pool.clone(), &fake, true, wakes.clone());
    let loop_task = tokio::spawn(async move {
        run_recording_reconcile_with_timings(loop_deps, timings, shutdown_rx).await;
    });
    lr_gate1.wait_entered().await;
    // Notify during a running pass -> must trigger one more pass right after pass 1 finishes.
    wakes.reconcile.notify_one();
    lr_gate1.release();
    hr_gate1.wait_entered().await;
    hr_gate1.release();

    tokio::time::timeout(Duration::from_secs(5), lr_gate2.wait_entered())
        .await
        .expect("Notify wake during running pass must trigger one more pass");
    lr_gate2.release();
    hr_gate2.wait_entered().await;
    // Delete the active row before pass 2 finishes, then verify an idle pass calls nothing.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();
    hr_gate2.release();

    shutdown_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(5), loop_task)
        .await
        .expect("loop exited on shutdown")
        .unwrap();
    let loop_calls = fake.take_calls();
    assert_eq!(
        loop_calls
            .iter()
            .filter(|c| matches!(c, EgressCall::ListActive))
            .count(),
        1,
        "stray sweep runs on pass 1 only, not on immediate wake pass 2"
    );

    // Idle pass with no active rows and sweep not due calls LiveKit for nothing.
    let idle_rep = reconcile_once(&make_deps(db.pool.clone(), &fake, false, wakes.clone()))
        .await
        .unwrap();
    assert_eq!(idle_rep, achilles_meetings::ReconcileReport::default());
    assert!(fake.take_calls().is_empty());

    let _rec_tick = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;

    let mut lr_pass1 = fake.push_list_room_gate();
    fake.push_list_room_answer(Ok(Vec::new()));
    fake.push_has_recorder_answer(Ok(true));
    let mut lr_hang = fake.push_list_room_gate();

    let (sd_tx2, sd_rx2) = watch::channel(false);
    let loop_deps2 = make_deps(db.pool.clone(), &fake, false, wakes);
    let loop_task2 = tokio::spawn(async move {
        run_recording_reconcile_with_timings(
            loop_deps2,
            ReconcileTimings {
                poll_interval: Duration::from_millis(25),
                stray_sweep_interval: Duration::from_secs(60),
            },
            sd_rx2,
        )
        .await;
    });

    lr_pass1.wait_entered().await;
    lr_pass1.release();

    // Tick automatically triggers pass 2 without a Notify wake, and blocks on `lr_hang`.
    tokio::time::timeout(Duration::from_secs(5), lr_hang.wait_entered())
        .await
        .expect("tick triggered second pass");

    // Shutdown while `list_room` hangs forever (do NOT release `lr_hang`!).
    sd_tx2.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(5), loop_task2)
        .await
        .expect("loop must cancel hanging LiveKit call on shutdown")
        .unwrap();
    let pass_lock_free: bool = sqlx::query_scalar(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('meeting_recordings_reconcile', 0))",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(pass_lock_free, "the pass lock is free once the loop ended");
    drop(lr_hang);

    db.finish().await;
}

#[tokio::test]
async fn revert_idle_after_create_failure_stops_active_recording_in_both_branches() {
    let db = TestDb::new().await;
    let fake_egress = FakeEgressPlane::new();
    let wakes = RecordingWakes::new(None);
    let rec_svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake_egress) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        wakes.clone(),
    );

    // Branch 1: non-cancelled meeting reverts to `idle` keeping `livekit_room_name`; recording
    // started in that window becomes `stopping(meeting_ended)` and never becomes `recording`
    // even after the meeting becomes live again in the same room.
    let org_id = insert_org(&db.pool, "RevertOrg").await;
    let host_id = insert_member(&db.pool, org_id, "Host", OrgRole::Member).await;
    let host_c = caller(org_id, host_id, OrgRole::Member);

    let entered1 = Arc::new(Notify::new());
    let release1 = Arc::new(Notify::new());
    let blocking_media1: Arc<dyn MediaPlane> = Arc::new(BlockingFailMedia {
        entered: Arc::clone(&entered1),
        release: Arc::clone(&release1),
    });
    let m_svc1 = make_service(db.pool.clone(), Some(blocking_media1));
    let created1 = m_svc1
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Revert Idle Sync".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid1 = created1.meeting.id;

    let join_task1 = {
        let m_svc = make_service(
            db.pool.clone(),
            Some(Arc::new(BlockingFailMedia {
                entered: Arc::clone(&entered1),
                release: Arc::clone(&release1),
            })),
        );
        let hc = host_c.clone();
        tokio::spawn(async move { m_svc.join_meeting(&hc, mid1).await })
    };
    entered1.notified().await;

    // Recording starts while `create_room` is blocked (egress returns Starting so row is `starting`).
    fake_egress.push_start_answer(Ok(EgressJob {
        egress_id: "EG_rev_1".to_owned(),
        room_name: format!("m_{mid1}"),
        requested_key: None,
        status: EgressStatus::Starting,
        file: None,
    }));
    let started1 = rec_svc.start(&host_c, mid1).await.unwrap();
    assert_eq!(started1.status, RecordingStatus::Starting);

    release1.notify_one();
    let join_err1 = join_task1.await.unwrap().unwrap_err();
    assert!(matches!(join_err1, MeetingError::UpstreamFailed(_)));

    let row1 = sqlx::query("SELECT status, livekit_room_name FROM meetings WHERE id = $1")
        .bind(mid1)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(row1.try_get::<String, _>("status").unwrap(), "idle");
    let room1: String = row1.try_get("livekit_room_name").unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, started1.id).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MeetingEnded)
        )
    );

    // Meeting becomes live again in the SAME room; late `egress_started(Active)` and reconcile
    // must NOT move the old recording to `recording`.
    let normal_svc1 = make_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let rejoined = normal_svc1.join_meeting(&host_c, mid1).await.unwrap();
    assert_eq!(rejoined.room_name, room1);

    let hook = serde_json::to_vec(&json!({
        "id": "evt_rev1_active",
        "event": "egress_started",
        "egressInfo": {
            "egressId": "EG_rev_1",
            "roomName": room1,
            "status": "EGRESS_ACTIVE"
        }
    }))
    .unwrap();
    apply_livekit_webhook_event(&db.pool, &hook).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, started1.id).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MeetingEnded)
        )
    );

    let deps = make_deps(db.pool.clone(), &fake_egress, false, wakes);
    fake_egress.push_list_room_answer(Ok(vec![EgressJob {
        egress_id: "EG_rev_1".to_owned(),
        room_name: rejoined.room_name,
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }]));
    fake_egress.push_has_recorder_answer(Ok(true));
    reconcile_once(&deps).await.unwrap();
    assert_eq!(
        recording_status_and_reason(&db.pool, started1.id).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MeetingEnded)
        )
    );
    assert!(fake_egress.take_calls().contains(&EgressCall::Stop {
        egress_id: "EG_rev_1".to_owned(),
    }));

    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(started1.id)
        .execute(&db.pool)
        .await
        .unwrap();

    // Branch 2: `cancelled_at` stamped while `create_room` is blocked (meeting still `live` at
    // `written_epoch`) -> `revert_idle_after_create_failure` takes `if is_cancelled`, sets
    // meeting `ended` AND calls `stop_active_recording_in_tx`.
    let entered3 = Arc::new(Notify::new());
    let release3 = Arc::new(Notify::new());
    let m_svc3 = make_service(
        db.pool.clone(),
        Some(Arc::new(BlockingFailMedia {
            entered: Arc::clone(&entered3),
            release: Arc::clone(&release3),
        })),
    );
    let created3 = m_svc3
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Revert Cancelled Branch".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let mid3 = created3.meeting.id;

    let join_task3 = {
        let hc = host_c.clone();
        tokio::spawn(async move { m_svc3.join_meeting(&hc, mid3).await })
    };
    entered3.notified().await;

    fake_egress.push_start_answer(Ok(EgressJob {
        egress_id: "EG_rev_3".to_owned(),
        room_name: format!("m_{mid3}"),
        requested_key: None,
        status: EgressStatus::Active,
        file: None,
    }));
    let started3 = rec_svc.start(&host_c, mid3).await.unwrap();
    assert_eq!(started3.status, RecordingStatus::Recording);

    sqlx::query("UPDATE meetings SET cancelled_at = now() WHERE id = $1")
        .bind(mid3)
        .execute(&db.pool)
        .await
        .unwrap();

    release3.notify_one();
    let join_err3 = join_task3.await.unwrap().unwrap_err();
    assert!(matches!(join_err3, MeetingError::UpstreamFailed(_)));

    let status3: String = sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1")
        .bind(mid3)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(status3, "ended");
    assert_eq!(
        recording_status_and_reason(&db.pool, started3.id).await,
        (
            RecordingStatus::Stopping,
            Some(RecordingEndReason::MeetingEnded)
        )
    );

    db.finish().await;
}
