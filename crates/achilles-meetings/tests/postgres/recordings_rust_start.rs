//! PostgreSQL tests for a start and a stop with the `rust` recorder chosen, and for the comparing
//! pass of a server without an Egress plane.

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_core::config::RecordingConfig;
use achilles_meetings::recordings_for_test::{ReconcileMemory, rust_reconcile_once};
use achilles_meetings::{
    EgressPlane, LogKeyring, MAX_WAITING_COMPOSE_SECONDS, MeetingError, RecordingEndReason,
    RecordingService, RecordingStatus, RecordingWakes, run_rust_recording_reconcile,
};
use serde_json::json;
use sqlx::{AssertSqlSafe, PgPool};
use tokio::sync::watch;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{composing_recording, last_changed_payload};
use crate::recordings_consent_support::admitted;
use crate::recordings_support::{
    EgressCall, FakeEgressPlane, RecordingFixture, default_recording_config,
    make_recording_service, setup_live_meeting,
};
use crate::support::caller;

const MASTER_KEY: [u8; 32] = [7_u8; 32];

/// The service of a server whose new recordings use the `rust` recorder.
fn rust_service(
    pool: &PgPool,
    egress: Option<&Arc<FakeEgressPlane>>,
    wakes: &RecordingWakes,
) -> RecordingService {
    service_with(pool, egress, &default_recording_config(), wakes)
        .with_rust_recorder(Arc::new(LogKeyring::new(MASTER_KEY)))
}

/// The service of a server whose new recordings use Go Egress.
fn egress_service(
    pool: &PgPool,
    egress: Option<&Arc<FakeEgressPlane>>,
    wakes: &RecordingWakes,
) -> RecordingService {
    service_with(pool, egress, &default_recording_config(), wakes)
}

fn service_with(
    pool: &PgPool,
    egress: Option<&Arc<FakeEgressPlane>>,
    config: &RecordingConfig,
    wakes: &RecordingWakes,
) -> RecordingService {
    let plane = egress.map(|plane| Arc::clone(plane) as Arc<dyn EgressPlane>);
    make_recording_service(pool.clone(), plane, config, wakes.clone())
}

async fn rows(pool: &PgPool, table: &str) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn status_of(pool: &PgPool, id: Uuid) -> String {
    sqlx::query_scalar("SELECT status FROM meeting_recordings WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn age(pool: &PgPool, id: Uuid) {
    sqlx::query(
        "UPDATE meeting_recordings SET started_at = now() - interval '2 minutes' WHERE id = $1",
    )
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
}

async fn audit_actions(pool: &PgPool, recording_id: Uuid) -> Vec<String> {
    sqlx::query_scalar("SELECT action FROM audit_logs WHERE object_id = $1 ORDER BY created_at, id")
        .bind(recording_id)
        .fetch_all(pool)
        .await
        .unwrap()
}

/// Whether the comparing task was woken since the last look.
async fn woken(wakes: &RecordingWakes) -> bool {
    tokio::time::timeout(Duration::from_millis(50), wakes.reconcile.notified())
        .await
        .is_ok()
}

fn host_of(fix: &RecordingFixture) -> achilles_meetings::Caller {
    caller(fix.org_id, fix.host_id, OrgRole::Member)
}

#[tokio::test]
async fn a_rust_start_answers_starting_and_calls_no_plane() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let fake = FakeEgressPlane::new();
    let service = rust_service(&db.pool, Some(&fake), &RecordingWakes::new(None));

    let started = service
        .start_from_connection(&host_of(&fix), fix.meeting_id, Some("PA_host"))
        .await
        .unwrap();

    assert_eq!(started.status, RecordingStatus::Starting);
    // The first word about a recording already says what the pages may do with the devices.
    let first = last_changed_payload(&db.pool, started.id).await;
    assert_eq!(
        (
            &first["status"],
            &first["isConsentEnforced"],
            &first["isOptIn"]
        ),
        (&json!("starting"), &json!(false), &json!(true))
    );
    assert_eq!(fake.calls(), Vec::<EgressCall>::new());
    let (backend, job, views): (String, String, i64) = sqlx::query_as(
        "SELECT r.recorder_backend, j.status, j.consent_view_seq \
         FROM meeting_recordings r \
         JOIN meeting_recording_jobs j ON j.recording_id = r.id AND j.kind = 'capture' \
         WHERE r.id = $1",
    )
    .bind(started.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        (backend.as_str(), job.as_str(), views),
        ("rust", "queued", 1)
    );
    let (key_id, salt): (String, Vec<u8>) = sqlx::query_as(
        "SELECT master_key_id, key_salt FROM meeting_recording_log_keys WHERE recording_id = $1",
    )
    .bind(started.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(key_id, LogKeyring::new(MASTER_KEY).master_key_id());
    assert_eq!(salt.len(), 32);
    assert_ne!(salt, vec![0_u8; 32]);
    let source: String =
        sqlx::query_scalar("SELECT source FROM meeting_recording_consents WHERE recording_id = $1")
            .bind(started.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(source, "host_start");
    assert_eq!(
        audit_actions(&db.pool, started.id).await,
        ["meeting.recording_started"]
    );
}

#[tokio::test]
async fn a_rust_start_needs_neither_a_plane_nor_the_egress_switch() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let off = RecordingConfig {
        egress_enabled: false,
        ..default_recording_config()
    };
    let wakes = RecordingWakes::new(None);
    let service = service_with(&db.pool, None, &off, &wakes)
        .with_rust_recorder(Arc::new(LogKeyring::new(MASTER_KEY)));

    let started = service.start(&host_of(&fix), fix.meeting_id).await.unwrap();

    assert_eq!(started.status, RecordingStatus::Starting);
}

#[tokio::test]
async fn a_rust_start_keeps_the_rights_the_quota_and_one_recording_at_a_time() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let wakes = RecordingWakes::new(None);
    let service = rust_service(&db.pool, None, &wakes);

    let member = admitted(&db.pool, &fix, "Rina Wijaya", OrgRole::Member).await;
    let refused = service.start(&member.caller, fix.meeting_id).await;
    assert!(
        matches!(refused, Err(MeetingError::PermissionDenied)),
        "{refused:?}"
    );

    let full = RecordingConfig {
        org_quota_bytes: 0,
        ..default_recording_config()
    };
    let refused = service_with(&db.pool, None, &full, &wakes)
        .with_rust_recorder(Arc::new(LogKeyring::new(MASTER_KEY)))
        .start(&host_of(&fix), fix.meeting_id)
        .await;
    assert!(
        matches!(refused, Err(MeetingError::RecordingStorageLimitReached)),
        "{refused:?}"
    );
    assert_eq!(rows(&db.pool, "meeting_recordings").await, 0);
    assert_eq!(rows(&db.pool, "meeting_recording_jobs").await, 0);
    assert_eq!(rows(&db.pool, "meeting_recording_log_keys").await, 0);

    service.start(&host_of(&fix), fix.meeting_id).await.unwrap();
    let second = service.start(&host_of(&fix), fix.meeting_id).await;
    assert!(
        matches!(second, Err(MeetingError::RecordingAlreadyActive)),
        "{second:?}"
    );
}

#[tokio::test]
async fn a_full_queue_refuses_a_rust_start_and_no_egress_start() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let waiting = composing_recording(&db.pool, &fix).await;
    sqlx::query("UPDATE meeting_recordings SET duration_seconds = $2 WHERE id = $1")
        .bind(waiting)
        .bind(i32::try_from(MAX_WAITING_COMPOSE_SECONDS).unwrap())
        .execute(&db.pool)
        .await
        .unwrap();
    let wakes = RecordingWakes::new(None);
    let fake = FakeEgressPlane::new();
    let tables = [
        "meeting_recording_jobs",
        "meeting_recording_log_keys",
        "meeting_recording_consents",
        "audit_logs",
        "outbox_events",
    ];
    let mut before = Vec::new();
    for table in tables {
        before.push(rows(&db.pool, table).await);
    }

    let refused = rust_service(&db.pool, Some(&fake), &wakes)
        .start_from_connection(&host_of(&fix), fix.meeting_id, Some("PA_host"))
        .await;
    assert!(
        matches!(refused, Err(MeetingError::RecordingQueueFull)),
        "{refused:?}"
    );
    assert_eq!(rows(&db.pool, "meeting_recordings").await, 1);
    // A refused start tells the page nothing and asks nobody to stay.
    for (table, count) in tables.into_iter().zip(before) {
        assert_eq!(rows(&db.pool, table).await, count, "{table}");
    }

    egress_service(&db.pool, Some(&fake), &wakes)
        .start(&host_of(&fix), fix.meeting_id)
        .await
        .unwrap();
}

/// The setting goes back to `egress` while a `rust` recording runs, or the server has no plane.
#[tokio::test]
async fn a_rust_recording_is_stopped_whatever_the_setting_says() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let wakes = RecordingWakes::new(None);
    let fake = FakeEgressPlane::new();

    for plane in [Some(&fake), None] {
        let started = rust_service(&db.pool, plane, &wakes)
            .start(&host_of(&fix), fix.meeting_id)
            .await
            .unwrap();
        woken(&wakes).await;

        let stopped = egress_service(&db.pool, plane, &wakes)
            .stop(&host_of(&fix), fix.meeting_id, started.id)
            .await
            .unwrap();

        assert_eq!(stopped.status, RecordingStatus::Stopping);
        assert_eq!(stopped.end_reason, Some(RecordingEndReason::HostStopped));
        assert_eq!(fake.calls(), Vec::<EgressCall>::new());
        assert!(woken(&wakes).await, "the comparing task is not woken");
        assert_eq!(
            audit_actions(&db.pool, started.id).await,
            ["meeting.recording_started", "meeting.recording_stopped"]
        );
        sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
            .bind(started.id)
            .execute(&db.pool)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn an_egress_recording_is_stopped_through_its_plane_whatever_the_setting_says() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let wakes = RecordingWakes::new(None);
    let fake = FakeEgressPlane::new();
    let started = egress_service(&db.pool, Some(&fake), &wakes)
        .start(&host_of(&fix), fix.meeting_id)
        .await
        .unwrap();
    fake.take_calls();

    // Without a plane nothing can stop it, so nothing is written either.
    let refused = rust_service(&db.pool, None, &wakes)
        .stop(&host_of(&fix), fix.meeting_id, started.id)
        .await;
    assert!(
        matches!(refused, Err(MeetingError::Unavailable)),
        "{refused:?}"
    );
    assert_eq!(status_of(&db.pool, started.id).await, "recording");

    let stopped = rust_service(&db.pool, Some(&fake), &wakes)
        .stop(&host_of(&fix), fix.meeting_id, started.id)
        .await
        .unwrap();
    assert_eq!(stopped.status, RecordingStatus::Stopping);
    assert!(
        matches!(fake.calls().as_slice(), [EgressCall::Stop { .. }]),
        "{:?}",
        fake.calls()
    );
}

#[tokio::test]
async fn without_a_plane_the_comparing_pass_looks_after_rust_recordings_only() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let wakes = RecordingWakes::new(None);
    let fake = FakeEgressPlane::new();
    let mut memory = ReconcileMemory::default();

    let egress = egress_service(&db.pool, Some(&fake), &wakes)
        .start(&host_of(&fix), fix.meeting_id)
        .await
        .unwrap();
    age(&db.pool, egress.id).await;
    sqlx::query("UPDATE meeting_recordings SET status = 'starting' WHERE id = $1")
        .bind(egress.id)
        .execute(&db.pool)
        .await
        .unwrap();
    let report = rust_reconcile_once(&db.pool, &wakes, &mut memory)
        .await
        .unwrap();
    assert_eq!(report.active_checked, 0);
    assert_eq!(status_of(&db.pool, egress.id).await, "starting");
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(egress.id)
        .execute(&db.pool)
        .await
        .unwrap();

    // A recorder that never took its job: the loop ends the start.
    let rust = rust_service(&db.pool, None, &wakes)
        .start(&host_of(&fix), fix.meeting_id)
        .await
        .unwrap();
    age(&db.pool, rust.id).await;
    let (shutdown_tx, shutdown) = watch::channel(false);
    let task = tokio::spawn(run_rust_recording_reconcile(
        db.pool.clone(),
        wakes.clone(),
        shutdown,
    ));
    tokio::time::timeout(Duration::from_secs(5), async {
        while status_of(&db.pool, rust.id).await != "failed" {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the pass ends the start");
    let reason: String =
        sqlx::query_scalar("SELECT end_reason FROM meeting_recordings WHERE id = $1")
            .bind(rust.id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(reason, RecordingEndReason::StartTimeout.as_str());
    shutdown_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("the loop stops on shutdown")
        .unwrap();
}
