//! PostgreSQL tests for a start and a stop with the `rust` recorder chosen.

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::config::RecordingConfig;
use achilles_meetings::{
    EgressPlane, LogKeyring, MAX_WAITING_COMPOSE_SECONDS, MeetingError, RecordingService,
    RecordingStatus, RecordingWakes,
};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::composing_recording;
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

async fn audit_actions(pool: &PgPool, recording_id: Uuid) -> Vec<String> {
    sqlx::query_scalar("SELECT action FROM audit_logs WHERE object_id = $1 ORDER BY created_at, id")
        .bind(recording_id)
        .fetch_all(pool)
        .await
        .unwrap()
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

    let refused = rust_service(&db.pool, Some(&fake), &wakes)
        .start(&host_of(&fix), fix.meeting_id)
        .await;
    assert!(
        matches!(refused, Err(MeetingError::RecordingQueueFull)),
        "{refused:?}"
    );
    assert_eq!(rows(&db.pool, "meeting_recordings").await, 1);

    egress_service(&db.pool, Some(&fake), &wakes)
        .start(&host_of(&fix), fix.meeting_id)
        .await
        .unwrap();
}
