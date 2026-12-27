//! PostgreSQL tests for the lock order of the recorder control functions: a recording that is
//! deleted while its capture worker records log objects, or while a compose worker claims a
//! job, never ends in a deadlock, and of several compose claims at once one gets the job.

use std::time::Duration;

use achilles_meetings::{ControlError, LogObjectMeta, Missing};

use crate::pg::TestDb;
use crate::recordings_composing_support::job_of;
use crate::recordings_control_support::{
    control, expire_lease, make_compose_due, meta, second_pool, waiting_compose, waiting_recording,
};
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_delete_and_a_compose_claim_never_deadlock() {
    let db = TestDb::new().await;
    // The delete of a meeting removes the jobs of its recordings one recording after the other.
    // It rests after each recording here, so that the claim arrives while the jobs of the first
    // recording are gone and those of the second are still untouched. The name of the trigger
    // sorts behind the ones of the foreign keys, so it runs after the jobs of its row went.
    sqlx::raw_sql(
        "CREATE FUNCTION rest_after_recording_delete() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN PERFORM pg_sleep(0.5); RETURN NULL; END; $$; \
         CREATE TRIGGER trg_rest_after_recording_delete \
             AFTER DELETE ON meeting_recordings \
             FOR EACH ROW EXECUTE FUNCTION rest_after_recording_delete();",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    for run in 0..RUNS {
        // Two recordings of one meeting. The compose of one runs under a lease that ran out,
        // the compose of the other waits and is due. Which of the two is the older one changes
        // from run to run, so the delete meets them in either order.
        let fix = setup_live_meeting(&db.pool, false).await;
        let older = waiting_compose(&db.pool, &fix, 1).await;
        let newer = waiting_compose(&db.pool, &fix, 1).await;
        let (lost, waiting) = if run % 2 == 0 {
            (newer, older)
        } else {
            (older, newer)
        };
        make_compose_due(&db.pool, lost, 600).await;
        make_compose_due(&db.pool, waiting, -600).await;
        let ctl = control(&db.pool);
        let grant = ctl.claim_compose("composer-a").await.unwrap().unwrap();
        assert_eq!(grant.recording_id, lost, "run {run}");
        expire_lease(&db.pool, lost, "compose").await;
        make_compose_due(&db.pool, waiting, 600).await;

        let pool = db.pool.clone();
        let meeting_id = fix.meeting_id;
        let delete = tokio::spawn(async move {
            sqlx::query("DELETE FROM meetings WHERE id = $1")
                .bind(meeting_id)
                .execute(&pool)
                .await
        });
        // The claim arrives while the delete has removed the first of the two compose jobs and
        // rests before the second.
        tokio::time::sleep(Duration::from_millis(250)).await;
        let claimed = ctl.claim_compose("composer-b").await;

        match delete.await.unwrap() {
            Ok(done) => assert_eq!(done.rows_affected(), 1, "run {run}"),
            Err(err) => panic!(
                "run {run}: the delete failed with SQLSTATE {:?}: {err}",
                err.as_database_error().and_then(|e| e.code())
            ),
        }
        match claimed {
            // The run that was lost, when the delete had not reached it yet.
            Ok(Some(grant)) => assert_eq!(grant.recording_id, lost, "run {run}"),
            Ok(None) => {}
            Err(err) => panic!("run {run}: the claim failed: {err:?}"),
        }
        assert!(ctl.claim_compose("composer-b").await.unwrap().is_none());
        for id in [older, newer] {
            assert_eq!(job_of(&db.pool, id, "compose").await, None, "run {run}");
        }
    }

    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn of_several_compose_claims_at_once_exactly_one_gets_a_job() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    // Workers in two processes: each has its own pool.
    let other_pool = second_pool(&db.pool).await;

    for run in 0..RUNS {
        // Two jobs wait and are due. In every other run a third one runs under a lease that
        // ran out, and it is the one to take.
        let first = waiting_compose(&db.pool, &fix, 1).await;
        let second = waiting_compose(&db.pool, &fix, 1).await;
        let lost = if run % 2 == 1 {
            let lost = waiting_compose(&db.pool, &fix, 1).await;
            for waiting in [first, second] {
                make_compose_due(&db.pool, waiting, -600).await;
            }
            let grant = control(&db.pool)
                .claim_compose("composer-gone")
                .await
                .unwrap()
                .unwrap();
            assert_eq!(grant.recording_id, lost, "run {run}");
            expire_lease(&db.pool, lost, "compose").await;
            for waiting in [first, second] {
                make_compose_due(&db.pool, waiting, 600).await;
            }
            Some(lost)
        } else {
            None
        };

        let workers: Vec<_> = (0..6)
            .map(|worker| {
                let pool = if worker % 2 == 0 {
                    db.pool.clone()
                } else {
                    other_pool.clone()
                };
                tokio::spawn(async move {
                    control(&pool)
                        .claim_compose(&format!("composer-{worker}"))
                        .await
                        .map(|grant| grant.map(|grant| grant.recording_id))
                })
            })
            .collect();
        let mut taken = Vec::new();
        for worker in workers {
            match worker.await.unwrap() {
                Ok(Some(recording_id)) => taken.push(recording_id),
                Ok(None) => {}
                Err(err) => panic!("run {run}: a claim failed: {err:?}"),
            }
        }
        assert_eq!(taken, [lost.unwrap_or(first)], "run {run}: one winner");

        // Out of the way for the next run.
        for id in [Some(first), Some(second), lost].into_iter().flatten() {
            sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
                .bind(id)
                .execute(&db.pool)
                .await
                .unwrap();
        }
    }

    other_pool.close().await;
    db.finish().await;
}
