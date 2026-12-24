//! PostgreSQL test for the lock order of the recorder control functions: a recording that is
//! deleted while its capture worker records log objects never ends in a deadlock.

use std::time::Duration;

use achilles_meetings::{ControlError, LogObjectMeta, Missing};

use crate::pg::TestDb;
use crate::recordings_control_support::{control, meta, waiting_recording};
use crate::recordings_support::setup_live_meeting;

const RUNS: u32 = 24;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_delete_and_a_recorded_log_object_never_deadlock() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;

    for run in 0..RUNS {
        let id = waiting_recording(&db.pool, &fix).await;
        let ctl = control(&db.pool);
        let grant = ctl.claim_capture("worker-a").await.unwrap().unwrap();
        assert_eq!((grant.recording_id, grant.lease.fence), (id, 1));

        // The worker records objects one after the other until it is told that the job is
        // lost. Every other object raises a mark, which also writes to the recording itself.
        let recorder = tokio::spawn(async move {
            let mut recorded = 0_u32;
            for seq in 0..10_000_u32 {
                let object = LogObjectMeta {
                    missing: Missing {
                        people: seq % 2 == 1,
                        pictures: seq % 4 == 3,
                    },
                    ..meta(seq)
                };
                match ctl.record_log_object(id, 1, object, 0).await {
                    Ok(()) => recorded += 1,
                    Err(ControlError::Lost) => return Ok(recorded),
                    Err(other) => return Err(format!("object {seq}: {other:?}")),
                }
            }
            Err("the delete never arrived".to_owned())
        });

        // The delete arrives a little later each run, so it meets the worker at another point.
        tokio::time::sleep(Duration::from_millis(u64::from(run % 8) * 3)).await;
        let deleted = sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
            .bind(id)
            .execute(&db.pool)
            .await;
        match deleted {
            Ok(done) => assert_eq!(done.rows_affected(), 1, "run {run}"),
            Err(err) => panic!(
                "run {run}: the delete failed with SQLSTATE {:?}: {err}",
                err.as_database_error().and_then(|e| e.code())
            ),
        }

        let recorded = tokio::time::timeout(Duration::from_secs(30), recorder)
            .await
            .unwrap_or_else(|_| panic!("run {run}: the worker never heard that the job is lost"))
            .unwrap();
        match recorded {
            Ok(_) => {}
            Err(why) => {
                assert!(!why.contains("40P01"), "run {run}: a deadlock: {why}");
                panic!("run {run}: {why}");
            }
        }
        let left: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM meeting_recording_log_objects WHERE recording_id = $1",
        )
        .bind(id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(left, 0, "run {run}: no row outlives its recording");
    }

    db.finish().await;
}
