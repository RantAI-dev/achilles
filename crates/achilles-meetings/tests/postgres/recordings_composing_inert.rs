//! PostgreSQL tests that a recording made by Egress never meets the `composing` status or the
//! tables of a `rust` recording: through its whole life the job, log object, key and purge tables
//! stay empty, and the database refuses `composing` on its row.

use std::collections::BTreeSet;
use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_meetings::{
    Caller, EgressJob, EgressPlane, EgressStatus, HashOutcome, MediaError, RecordingService,
    RecordingStatus, RecordingStoreError, RecordingWakes, apply_livekit_webhook_event, hash_once,
    reconcile_once,
};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::pg::TestDb;
use crate::recordings_composing_support::{WORK_TABLES, rows_in};
use crate::recordings_hash_support::{FakeRecordingBlobStore, VerifyBehavior, make_deps};
use crate::recordings_support::{
    FakeEgressPlane, RecordingFixture, create_recording_in_status, default_recording_config,
    make_reconcile_deps, make_recording_service, recording_status_and_reason, setup_live_meeting,
};
use crate::support::caller;

fn storage_key_of(org_id: Uuid, recording_id: Uuid) -> String {
    format!(
        "egress/{}/{}.mp4",
        org_id.hyphenated(),
        recording_id.hyphenated()
    )
}

fn job(egress_id: &str, room: &str, status: EgressStatus) -> EgressJob {
    EgressJob {
        egress_id: egress_id.to_owned(),
        room_name: room.to_owned(),
        requested_key: None,
        status,
        file: None,
    }
}

/// Notes every status and recorder a `meeting_recordings` row is written with, from the insert on,
/// and whether the write says that something is missing from the file.
async fn install_status_log(pool: &PgPool) {
    sqlx::raw_sql(
        "CREATE TABLE seen_recording_writes ( \
             status text NOT NULL, recorder_backend text NOT NULL, has_missing boolean NOT NULL); \
         CREATE FUNCTION note_recording_write() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN \
             INSERT INTO seen_recording_writes \
             VALUES (NEW.status, NEW.recorder_backend, NEW.missing_people OR NEW.missing_pictures); \
             RETURN NULL; \
         END; $$; \
         CREATE TRIGGER trg_note_recording_write \
             AFTER INSERT OR UPDATE ON meeting_recordings \
             FOR EACH ROW EXECUTE FUNCTION note_recording_write();",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// An `egress_ended` event for `egress_id`, with the finished file or without one.
async fn egress_ended(
    pool: &PgPool,
    event_id: &str,
    fix: &RecordingFixture,
    recording_id: Uuid,
    egress_id: &str,
    has_file: bool,
) {
    let key = storage_key_of(fix.org_id, recording_id);
    let info = if has_file {
        json!({
            "egressId": egress_id,
            "roomName": fix.room_name,
            "status": "EGRESS_COMPLETE",
            "fileResults": [{
                "filename": key,
                "location": "https://s3.local/done.mp4",
                "size": 8192,
                "duration": "15900000000"
            }]
        })
    } else {
        json!({
            "egressId": egress_id,
            "roomName": fix.room_name,
            "status": "EGRESS_FAILED",
            "roomComposite": { "fileOutputs": [{ "filepath": key }] }
        })
    };
    let body =
        serde_json::to_vec(&json!({ "id": event_id, "event": "egress_ended", "egressInfo": info }))
            .unwrap();
    apply_livekit_webhook_event(pool, &body).await.unwrap();
}

struct Stage {
    pool: PgPool,
    fake: Arc<FakeEgressPlane>,
    wakes: RecordingWakes,
    svc: RecordingService,
    store: Arc<FakeRecordingBlobStore>,
}

impl Stage {
    fn new(pool: &PgPool) -> Self {
        let fake = FakeEgressPlane::new();
        let wakes = RecordingWakes::new(None);
        let svc = make_recording_service(
            pool.clone(),
            Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
            &default_recording_config(),
            wakes.clone(),
        );
        Self {
            pool: pool.clone(),
            fake,
            wakes,
            svc,
            store: FakeRecordingBlobStore::new(),
        }
    }

    async fn status(&self, recording_id: Uuid) -> RecordingStatus {
        recording_status_and_reason(&self.pool, recording_id)
            .await
            .0
    }

    async fn hash(&self) -> HashOutcome {
        hash_once(&make_deps(self.pool.clone(), self.store.clone()))
            .await
            .unwrap()
    }
}

fn host_of(fix: &RecordingFixture) -> Caller {
    caller(fix.org_id, fix.host_id, OrgRole::Member)
}

#[tokio::test]
async fn an_egress_recording_never_meets_composing_or_the_tables_of_a_rust_recording() {
    let db = TestDb::new().await;
    install_status_log(&db.pool).await;
    let stage = Stage::new(&db.pool);

    // 1. Start, record, stop, finished file, hash, ready, deleted by the host.
    let fix = setup_live_meeting(&db.pool, false).await;
    let host = host_of(&fix);
    let rec = stage.svc.start(&host, fix.meeting_id).await.unwrap().id;
    assert_eq!(stage.status(rec).await, RecordingStatus::Recording);
    stage.svc.stop(&host, fix.meeting_id, rec).await.unwrap();
    assert_eq!(stage.status(rec).await, RecordingStatus::Stopping);
    egress_ended(&db.pool, "evt_done_1", &fix, rec, "EG_fake_1", true).await;
    assert_eq!(stage.status(rec).await, RecordingStatus::Processing);
    assert_eq!(stage.hash().await, HashOutcome::Ready);
    assert_eq!(stage.status(rec).await, RecordingStatus::Ready);
    stage.svc.delete(&host, fix.meeting_id, rec).await.unwrap();

    // 2. A first start that fails and is retried once, a recorder that is lost, the file that
    //    shows up after all, a hash attempt that is tried again, ready.
    stage
        .fake
        .push_start_answer(Ok(job("EG_first", &fix.room_name, EgressStatus::Starting)));
    let retried = stage.svc.start(&host, fix.meeting_id).await.unwrap().id;
    assert_eq!(stage.status(retried).await, RecordingStatus::Starting);
    let deps = make_reconcile_deps(db.pool.clone(), &stage.fake, true, stage.wakes.clone());
    stage.fake.push_list_room_answer(Ok(vec![job(
        "EG_first",
        &fix.room_name,
        EgressStatus::Failed,
    )]));
    stage.fake.push_has_recorder_answer(Ok(false));
    stage
        .fake
        .push_start_answer(Ok(job("EG_retry", &fix.room_name, EgressStatus::Starting)));
    reconcile_once(&deps).await.unwrap();
    stage.fake.push_list_room_answer(Ok(vec![job(
        "EG_retry",
        &fix.room_name,
        EgressStatus::Active,
    )]));
    stage.fake.push_has_recorder_answer(Ok(true));
    reconcile_once(&deps).await.unwrap();
    assert_eq!(stage.status(retried).await, RecordingStatus::Recording);
    egress_ended(&db.pool, "evt_lost_2", &fix, retried, "EG_retry", false).await;
    assert_eq!(stage.status(retried).await, RecordingStatus::Failed);
    egress_ended(&db.pool, "evt_done_2", &fix, retried, "EG_retry", true).await;
    assert_eq!(stage.status(retried).await, RecordingStatus::Processing);
    stage.store.push_verify(
        &storage_key_of(fix.org_id, retried),
        VerifyBehavior::Immediate(Err(RecordingStoreError::Unavailable("busy".to_owned()))),
    );
    assert_eq!(stage.hash().await, HashOutcome::Retried);
    sqlx::query("UPDATE meeting_recordings SET processing_next_at = now() WHERE id = $1")
        .bind(retried)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(stage.hash().await, HashOutcome::Ready);
    assert_eq!(stage.status(retried).await, RecordingStatus::Ready);

    // 3. A start the media server refuses: failed, then deleted by the host.
    stage.fake.push_start_answer(Err(MediaError::Upstream(400)));
    assert!(stage.svc.start(&host, fix.meeting_id).await.is_err());
    let refused: Uuid = sqlx::query_scalar(
        "SELECT id FROM meeting_recordings WHERE meeting_id = $1 AND status = 'failed'",
    )
    .bind(fix.meeting_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    stage
        .svc
        .delete(&host, fix.meeting_id, refused)
        .await
        .unwrap();

    // 4. A file the store does not have: failed by the hash worker.
    let missing = stage.svc.start(&host, fix.meeting_id).await.unwrap().id;
    let missing_egress: String =
        sqlx::query_scalar("SELECT egress_id FROM meeting_recordings WHERE id = $1")
            .bind(missing)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    egress_ended(&db.pool, "evt_done_4", &fix, missing, &missing_egress, true).await;
    stage.store.push_verify(
        &storage_key_of(fix.org_id, missing),
        VerifyBehavior::Immediate(Err(RecordingStoreError::Missing)),
    );
    assert_eq!(stage.hash().await, HashOutcome::Failed);
    assert_eq!(stage.status(missing).await, RecordingStatus::Failed);

    // 5. A meeting and an organization deleted by SQL, with recordings in every status.
    for delete in [
        "DELETE FROM meetings WHERE id = $1",
        "DELETE FROM organizations WHERE id = (SELECT org_id FROM meetings WHERE id = $1)",
    ] {
        let doomed = setup_live_meeting(&db.pool, false).await;
        for status in [
            RecordingStatus::Ready,
            RecordingStatus::Failed,
            RecordingStatus::Processing,
            RecordingStatus::Stopping,
        ] {
            create_recording_in_status(
                &db.pool,
                doomed.org_id,
                doomed.meeting_id,
                doomed.session_number,
                &doomed.room_name,
                Some(doomed.host_id),
                status,
            )
            .await;
        }
        sqlx::query(delete)
            .bind(doomed.meeting_id)
            .execute(&db.pool)
            .await
            .unwrap();
    }

    for table in WORK_TABLES {
        assert_eq!(rows_in(&db.pool, table).await, 0, "{table}");
    }
    let seen: BTreeSet<(String, String)> =
        sqlx::query_as("SELECT DISTINCT status, recorder_backend FROM seen_recording_writes")
            .fetch_all(&db.pool)
            .await
            .unwrap()
            .into_iter()
            .collect();
    let expected: BTreeSet<(String, String)> = [
        "starting",
        "recording",
        "stopping",
        "processing",
        "ready",
        "failed",
    ]
    .into_iter()
    .map(|status| (status.to_owned(), "egress".to_owned()))
    .collect();
    assert_eq!(seen, expected);
    // Nothing of this flow says that people or pictures are missing from a file.
    let (writes, with_missing): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE has_missing) FROM seen_recording_writes",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(writes > 0);
    assert_eq!(with_missing, 0);
    let (rows, rows_with_missing): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE missing_people OR missing_pictures) \
         FROM meeting_recordings",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(rows > 0);
    assert_eq!(rows_with_missing, 0);

    db.finish().await;
}

#[tokio::test]
async fn the_database_refuses_composing_on_an_egress_row_in_every_status() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    for status in [
        RecordingStatus::Starting,
        RecordingStatus::Recording,
        RecordingStatus::Stopping,
        RecordingStatus::Processing,
        RecordingStatus::Ready,
        RecordingStatus::Failed,
    ] {
        let rec = create_recording_in_status(
            &db.pool,
            fix.org_id,
            fix.meeting_id,
            fix.session_number,
            &fix.room_name,
            Some(fix.host_id),
            status,
        )
        .await;
        // Every other column is what a composing row needs, so only the recorder refuses.
        let err = sqlx::query(
            "UPDATE meeting_recordings \
             SET status = 'composing', \
                 ended_at = COALESCE(ended_at, now()), \
                 end_reason = COALESCE(end_reason, 'host_stopped'), \
                 blob_id = NULL \
             WHERE id = $1",
        )
        .bind(rec)
        .execute(&db.pool)
        .await
        .expect_err("composing on an egress row");
        let db_err = err.as_database_error().unwrap();
        assert_eq!(db_err.code().as_deref(), Some("23514"), "{status:?}");
        assert_eq!(
            db_err.constraint(),
            Some("ck_meeting_recordings_composing_backend"),
            "{status:?}"
        );
        assert_eq!(recording_status_and_reason(&db.pool, rec).await.0, status);

        if status.is_active() {
            sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
                .bind(rec)
                .execute(&db.pool)
                .await
                .unwrap();
        }
    }

    db.finish().await;
}
