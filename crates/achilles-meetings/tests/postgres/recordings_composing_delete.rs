//! PostgreSQL tests for deleting a `rust` recording: by its host through the service, and by SQL
//! with its meeting or its organization. Each way leaves a purge row and, for a row that held a
//! file key, the orphan key, and no job, key or log object row.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_meetings::recordings_for_test::{ReasonRule, recording_output_key};
use achilles_meetings::{
    EgressPlane, HashOutcome, MeetingError, RecordingEndReason, RecordingService, RecordingStatus,
    RecordingWakes, hash_once,
};
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{
    PurgeState, add_log_object, age_purge_row, assert_purge_written_again, claim_hash_attempt,
    composed_recording, composing_recording, events_of, purge_of, rows_of, run_end_capture,
    run_processing_to_composing, rust_recording_in,
};
use crate::recordings_hash_support::{FakeRecordingBlobStore, make_deps};
use crate::recordings_support::{
    FakeEgressPlane, RecordingFixture, default_recording_config, make_recording_service,
    setup_live_meeting,
};
use crate::support::{caller, insert_member};

const CHILD_TABLES: [&str; 3] = [
    "meeting_recording_jobs",
    "meeting_recording_log_objects",
    "meeting_recording_log_keys",
];

fn service(pool: &PgPool) -> RecordingService {
    make_recording_service(
        pool.clone(),
        Some(FakeEgressPlane::new() as Arc<dyn EgressPlane>),
        &default_recording_config(),
        RecordingWakes::new(None),
    )
}

async fn orphan_keys(pool: &PgPool) -> BTreeSet<String> {
    sqlx::query_scalar("SELECT storage_key FROM meeting_recording_orphan_keys")
        .fetch_all(pool)
        .await
        .unwrap()
        .into_iter()
        .collect()
}

async fn exists(pool: &PgPool, recording_id: Uuid) -> bool {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM meeting_recordings WHERE id = $1)")
        .bind(recording_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The recording and its child rows are gone, and its purge row was written `version` times.
async fn assert_gone_with_purge(pool: &PgPool, recording_id: Uuid, version: i64, label: &str) {
    assert!(!exists(pool, recording_id).await, "{label}: row");
    for table in CHILD_TABLES {
        assert_eq!(
            rows_of(pool, table, recording_id).await,
            0,
            "{label}: {table}"
        );
    }
    let purge = purge_of(pool, recording_id)
        .await
        .unwrap_or_else(|| panic!("{label}: purge row"));
    assert_eq!(purge.version, version, "{label}: purge version");
    assert_eq!(
        (purge.passes, purge.empty_passes, purge.is_due),
        (0, 0, true),
        "{label}: purge counters"
    );
}

fn plain_key(fix: &RecordingFixture, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.mp4",
        fix.org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

/// One `rust` recording in each state a cascade can meet, and what each must leave behind.
struct Doomed {
    recording: Uuid,
    composing: Uuid,
    /// Back in `composing` after a rejected file, so its key is the key of that compose run.
    recomposing: Uuid,
    processing: Uuid,
    /// Failed before the delete, so its purge row is already there, in the state `failed_purge`.
    failed: Uuid,
    failed_purge: PurgeState,
    expected_orphans: BTreeSet<String>,
}

async fn doomed_recordings(pool: &PgPool, fix: &RecordingFixture) -> Doomed {
    let composing = composing_recording(pool, fix).await;

    let recomposing = composed_recording(pool, fix, 4).await;
    let claim = claim_hash_attempt(pool, recomposing).await;
    assert!(run_processing_to_composing(pool, recomposing, claim, Duration::from_secs(60)).await);

    let processing = composed_recording(pool, fix, 2).await;

    let failed = rust_recording_in(pool, fix, RecordingStatus::Recording).await;
    assert!(
        run_end_capture(
            pool,
            failed,
            RecordingEndReason::EgressLost,
            ReasonRule::KeepFirst
        )
        .await
    );
    let failed_purge = age_purge_row(pool, failed).await;
    assert_eq!(failed_purge.version, 1);

    // The active one last: only one recording is active at a time.
    let recording = rust_recording_in(pool, fix, RecordingStatus::Recording).await;
    add_log_object(pool, recording, 1, 0).await;

    let expected_orphans = [
        plain_key(fix, composing),
        recording_output_key(fix.org_id, recomposing, 4),
        recording_output_key(fix.org_id, processing, 2),
    ]
    .into_iter()
    .collect();
    Doomed {
        recording,
        composing,
        recomposing,
        processing,
        failed,
        failed_purge,
        expected_orphans,
    }
}

async fn assert_cascade_left_only_purges_and_orphan_keys(pool: &PgPool, doomed: &Doomed) {
    // The purge row of the failed recording was there before: the delete wrote it again. The
    // other rows are new.
    for (rec, version, label) in [
        (doomed.recording, 1, "recording"),
        (doomed.composing, 1, "composing"),
        (doomed.recomposing, 1, "composing again"),
        (doomed.processing, 1, "processing"),
        (doomed.failed, 2, "failed"),
    ] {
        assert_gone_with_purge(pool, rec, version, label).await;
    }
    assert_purge_written_again(pool, doomed.failed, &doomed.failed_purge, "failed").await;
    assert_eq!(orphan_keys(pool).await, doomed.expected_orphans);
    let purges: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recording_purges")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(purges, 5);
}

#[tokio::test]
async fn the_host_deletes_a_composing_recording_and_its_key_and_log_go_with_it() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let member_id = insert_member(&db.pool, fix.org_id, "Member", OrgRole::Member).await;
    let member = caller(fix.org_id, member_id, OrgRole::Member);
    let svc = service(&db.pool);

    let rec = composing_recording(&db.pool, &fix).await;
    add_log_object(&db.pool, rec, 1, 1).await;

    // Somebody who is not in the meeting does not learn that it exists.
    assert!(matches!(
        svc.delete(&member, fix.meeting_id, rec).await,
        Err(MeetingError::NotFound)
    ));
    assert!(exists(&db.pool, rec).await);

    svc.delete(&host, fix.meeting_id, rec).await.unwrap();

    assert_gone_with_purge(&db.pool, rec, 1, "service delete").await;
    assert_eq!(
        orphan_keys(&db.pool).await,
        [plain_key(&fix, rec)].into_iter().collect()
    );
    assert_eq!(
        events_of(&db.pool, rec, "meeting.recording_deleted").await,
        1
    );
    let audited: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs \
         WHERE action = 'meeting.recording_deleted' AND object_id = $1",
    )
    .bind(rec)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(audited, 1);

    // A second delete finds nothing.
    assert!(matches!(
        svc.delete(&host, fix.meeting_id, rec).await,
        Err(MeetingError::NotFound)
    ));

    db.finish().await;
}

#[tokio::test]
async fn the_host_delete_keeps_refusing_active_and_processing_rust_recordings() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let svc = service(&db.pool);

    let processing = composed_recording(&db.pool, &fix, 1).await;
    let active = rust_recording_in(&db.pool, &fix, RecordingStatus::Stopping).await;
    for rec in [processing, active] {
        assert!(matches!(
            svc.delete(&host, fix.meeting_id, rec).await,
            Err(MeetingError::Conflict(_))
        ));
        assert!(exists(&db.pool, rec).await);
        assert_eq!(purge_of(&db.pool, rec).await, None);
    }

    // After a rejected file the same recording is composing again, and now it can go. Its key is
    // the key of the compose run that was rejected.
    let claim = claim_hash_attempt(&db.pool, processing).await;
    assert!(
        run_processing_to_composing(&db.pool, processing, claim, Duration::from_secs(60)).await
    );
    svc.delete(&host, fix.meeting_id, processing).await.unwrap();
    assert_gone_with_purge(&db.pool, processing, 1, "composing again").await;
    assert_eq!(
        orphan_keys(&db.pool).await,
        [recording_output_key(fix.org_id, processing, 1)]
            .into_iter()
            .collect()
    );

    db.finish().await;
}

#[tokio::test]
async fn deleting_a_ready_recording_by_sql_writes_its_purge_row_again() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    let ready = composed_recording(&db.pool, &fix, 1).await;
    let deps = make_deps(db.pool.clone(), FakeRecordingBlobStore::new());
    assert_eq!(hash_once(&deps).await.unwrap(), HashOutcome::Ready);
    let earlier = age_purge_row(&db.pool, ready).await;
    assert_eq!(earlier.version, 1);

    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(ready)
        .execute(&db.pool)
        .await
        .unwrap();

    assert_gone_with_purge(&db.pool, ready, 2, "ready").await;
    assert_purge_written_again(&db.pool, ready, &earlier, "ready").await;
    // A ready file belongs to its blob, so no orphan key names it.
    assert_eq!(orphan_keys(&db.pool).await, BTreeSet::new());

    db.finish().await;
}

#[tokio::test]
async fn a_meeting_deleted_by_sql_leaves_purge_rows_and_orphan_keys_only() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let doomed = doomed_recordings(&db.pool, &fix).await;

    sqlx::query("DELETE FROM meetings WHERE id = $1")
        .bind(fix.meeting_id)
        .execute(&db.pool)
        .await
        .unwrap();

    assert_cascade_left_only_purges_and_orphan_keys(&db.pool, &doomed).await;

    db.finish().await;
}

#[tokio::test]
async fn an_organization_deleted_by_sql_leaves_purge_rows_and_orphan_keys_only() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let doomed = doomed_recordings(&db.pool, &fix).await;

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(fix.org_id)
        .execute(&db.pool)
        .await
        .unwrap();

    assert_cascade_left_only_purges_and_orphan_keys(&db.pool, &doomed).await;
    // The purge rows name the organization that is gone, so the purge still finds its objects.
    let orgs: BTreeSet<Uuid> = sqlx::query_scalar("SELECT org_id FROM meeting_recording_purges")
        .fetch_all(&db.pool)
        .await
        .unwrap()
        .into_iter()
        .collect();
    assert_eq!(orgs, [fix.org_id].into_iter().collect());

    db.finish().await;
}
