//! The calls of a compose worker: it claims the compose job of a recording whose capture
//! ended, renews its lease while it puts the file together, and reports the file or the failure.

use sqlx::PgConnection;
use uuid::Uuid;

use super::types::{COMPOSE_LEASE_SECONDS, MAX_COMPOSED_BYTES};
use super::{
    COMPOSE, ComposeFailure, ComposeGrant, ComposeResult, ControlError, KeyState, Lease, LimitKind,
    RUNNING, RecorderControl, check_owner, consent_numbers, extend_lease, lock_job, log_prefix,
    read_consent_view, read_log_objects, settle,
};
use crate::recordings::store::RecordingStoreError;
use crate::recordings::transitions::{
    composing_to_failed, composing_to_processing, lock_recording,
};
use crate::recordings::types::recording_output_key;

/// One statement takes the job. A run whose worker let its lease run out comes first, because
/// no other compose can run beside it. Among the jobs that wait and are due, the one with the
/// fewest runs comes first, then the one that waited longest: a job that keeps failing does not
/// stand in front of one that never ran. While a compose runs, a waiting job is not tried. No
/// run starts after the time in which the log is kept.
const CLAIM_SQL: &str = "\
    UPDATE meeting_recording_jobs j \
    SET fence = j.fence + 1, \
        attempts = j.attempts + 1, \
        status = 'running', \
        owner = $1, \
        lease_until = clock_timestamp() + ($2 * interval '1 second'), \
        updated_at = now() \
    WHERE j.kind = 'compose' \
      AND j.recording_id = ( \
          SELECT c.recording_id FROM meeting_recording_jobs c \
          WHERE c.kind = 'compose' \
            AND (c.deadline_at IS NULL OR clock_timestamp() < c.deadline_at) \
            AND ( \
                (c.status = 'running' AND c.lease_until < clock_timestamp()) \
                OR ( \
                    c.status = 'queued' \
                    AND c.next_at <= clock_timestamp() \
                    AND NOT EXISTS ( \
                        SELECT 1 FROM meeting_recording_jobs r \
                        WHERE r.kind = 'compose' \
                          AND r.status = 'running' \
                          AND r.lease_until >= clock_timestamp() \
                    ) \
                ) \
            ) \
          ORDER BY (c.status = 'running') DESC, c.attempts, c.next_at, c.recording_id \
          LIMIT 1 \
          FOR UPDATE SKIP LOCKED \
      ) \
    RETURNING j.recording_id, j.org_id, j.fence, \
              (extract(epoch FROM clock_timestamp()) * 1000000)::bigint";

/// The index that lets one compose run at a time.
const ONE_RUNNING_COMPOSE: &str = "uq_meeting_recording_jobs_running_compose";

/// What a failed run leads to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AfterFailure {
    /// No later run can do better: the recording fails at once.
    GiveUp,
    /// The same input gives the same file, so there are three more runs, after 1, 5 and 15
    /// minutes, and then one every 12 hours.
    Braked,
    /// Something the run needs was not there. It is asked for after 1, 5, 15 and 60 minutes and
    /// then every hour. `is_delay`: whether the failure says that this file is late.
    Hourly { is_delay: bool },
    /// This process can not do the run, another one may: an hour's wait from the first time on.
    StandBack,
}

const MINUTE: i64 = 60;
const HOUR: i64 = 60 * MINUTE;

const fn after_failure(code: ComposeFailure) -> AfterFailure {
    match code {
        ComposeFailure::OutputRejected
        | ComposeFailure::OutputTooLarge
        | ComposeFailure::LogObjectCorrupt
        | ComposeFailure::Internal => AfterFailure::Braked,
        ComposeFailure::LogObjectMissing => AfterFailure::Hourly { is_delay: true },
        ComposeFailure::StoreUnavailable | ComposeFailure::OutOfDisk => {
            AfterFailure::Hourly { is_delay: false }
        }
        ComposeFailure::LogKeyMissing | ComposeFailure::DeadlinePassed => AfterFailure::GiveUp,
    }
}

/// How long the job waits after its `runs`th run failed. `None`: it does not run again.
const fn wait_seconds(after: AfterFailure, runs: i32) -> Option<i64> {
    let late = match after {
        AfterFailure::GiveUp => return None,
        AfterFailure::StandBack => return Some(HOUR),
        AfterFailure::Braked => 12 * HOUR,
        AfterFailure::Hourly { .. } => HOUR,
    };
    Some(match runs {
        ..=1 => MINUTE,
        2 => 5 * MINUTE,
        3 => 15 * MINUTE,
        _ => late,
    })
}

impl RecorderControl {
    /// Takes the next compose job. `None` when none is due, or while another compose runs. A
    /// job whose log key is gone ends its recording as failed here, and the call answers
    /// [`ControlError::KeyMissing`]. A key that only this process can not derive leaves the
    /// recording as it is: the job stands back for an hour.
    pub async fn claim_compose(&self, owner: &str) -> Result<Option<ComposeGrant>, ControlError> {
        check_owner(owner)?;
        let mut tx = self.pool.begin().await?;
        let answer = self.claim_compose_in(&mut tx, owner).await;
        let (recording_id, fence, after) = match settle(tx, answer).await? {
            Claimed::Nothing => return Ok(None),
            Claimed::Grant(grant) => return Ok(Some(*grant)),
            Claimed::NoKey {
                recording_id,
                fence,
                after,
            } => (recording_id, fence, after),
        };
        // The claim is committed and holds no lock. Ending the recording takes its locks first.
        let code = ComposeFailure::LogKeyMissing.as_str();
        match self.end_run(recording_id, fence, code, after).await {
            // Somebody else ended the job in between. The answer to this worker is the same.
            Ok(()) | Err(ControlError::Lost) => Err(ControlError::KeyMissing),
            Err(other) => Err(other),
        }
    }

    async fn claim_compose_in(
        &self,
        conn: &mut PgConnection,
        owner: &str,
    ) -> Result<Claimed, ControlError> {
        let claimed: Result<Option<(Uuid, Uuid, i64, i64)>, sqlx::Error> =
            sqlx::query_as(CLAIM_SQL)
                .bind(owner)
                .bind(COMPOSE_LEASE_SECONDS)
                .fetch_optional(&mut *conn)
                .await;
        let claimed = match claimed {
            Ok(claimed) => claimed,
            // Another worker's claim got in first. The database keeps the second run out.
            Err(err) if is_one_running_compose(&err) => return Ok(Claimed::Nothing),
            Err(err) => return Err(err.into()),
        };
        let Some((recording_id, org_id, fence, server_now_us)) = claimed else {
            return Ok(Claimed::Nothing);
        };
        let log_key = match self.read_log_key(conn, recording_id).await? {
            KeyState::Usable(log_key) => log_key,
            KeyState::RowMissing => {
                let after = AfterFailure::GiveUp;
                return Ok(Claimed::NoKey {
                    recording_id,
                    fence,
                    after,
                });
            }
            KeyState::OtherMasterKey => {
                let after = AfterFailure::StandBack;
                return Ok(Claimed::NoKey {
                    recording_id,
                    fence,
                    after,
                });
            }
        };
        let objects = read_log_objects(conn, recording_id).await?;
        let consents = read_consent_view(conn, recording_id).await?;
        let (consent_seq, consent_view_seq) = consent_numbers(conn, recording_id).await?;
        Ok(Claimed::Grant(Box::new(ComposeGrant {
            recording_id,
            lease: Lease {
                fence,
                server_now_us,
                stop_requested: false,
                consent_seq,
                consent_view_seq,
            },
            org_id,
            log_prefix: log_prefix(org_id, recording_id),
            log_key,
            objects,
            consents,
            output_key: recording_output_key(org_id, recording_id, fence),
            max_output_bytes: MAX_COMPOSED_BYTES,
        })))
    }

    /// Keeps the compose job for another lease and stores how far the run is.
    pub async fn renew_compose(
        &self,
        recording_id: Uuid,
        fence: i64,
        progress_ms: i64,
    ) -> Result<Lease, ControlError> {
        let mut tx = self.pool.begin().await?;
        let answer = renew_in(&mut tx, recording_id, fence, progress_ms).await;
        settle(tx, answer).await
    }

    /// Hands the file of this run to the recording. The store must hold it under the run's key
    /// with exactly the reported size. The same call again gets the same answer.
    ///
    /// Nothing is written when the answer is an error. [`ControlError::Unavailable`] also
    /// stands for a file that is empty, is not in the store or has another size there.
    pub async fn finish_compose(
        &self,
        recording_id: Uuid,
        fence: i64,
        result: ComposeResult,
    ) -> Result<(), ControlError> {
        // A first look without a lock, so that a worker that lost the job hears it before the
        // store is asked, and a repeated call is answered without the store.
        let job: Option<(String, Uuid)> = sqlx::query_as(
            "SELECT status, org_id FROM meeting_recording_jobs \
             WHERE recording_id = $1 AND kind = 'compose' AND fence = $2",
        )
        .bind(recording_id)
        .bind(fence)
        .fetch_optional(&self.pool)
        .await?;
        let org_id = match job {
            Some((status, org_id)) if status == RUNNING => org_id,
            Some((status, _)) if status == "done" => return Ok(()),
            _ => return Err(ControlError::Lost),
        };

        let size_bytes = i64::try_from(result.size_bytes)
            .ok()
            .filter(|_| result.size_bytes <= MAX_COMPOSED_BYTES)
            .ok_or(ControlError::Limit(LimitKind::ObjectTooLarge))?;
        if size_bytes == 0 {
            return Err(unavailable("the composed file is empty"));
        }
        let Some(store) = &self.output_store else {
            return Err(unavailable("no store was given to check the composed file"));
        };
        // The store is asked while no transaction is open: it may take long.
        let output_key = recording_output_key(org_id, recording_id, fence);
        match store.output_size(&output_key).await {
            Ok(stored) if stored == result.size_bytes => {}
            Ok(_) => {
                return Err(unavailable(
                    "the composed file has another size in the store",
                ));
            }
            Err(RecordingStoreError::Missing) => {
                return Err(unavailable("the composed file is not in the store"));
            }
            Err(err) => return Err(ControlError::Unavailable(err.to_string())),
        }

        let mut tx = self.pool.begin().await?;
        let duration_seconds = result.duration_ms.max(0) / 1000;
        let answer = finish_in(
            &mut tx,
            recording_id,
            fence,
            &output_key,
            size_bytes,
            duration_seconds,
        )
        .await;
        settle(tx, answer).await
    }

    /// Ends a run that did not make a file. Most codes let the job run again later, with a
    /// longer wait each time. Two of them, and any code after the time in which the log is
    /// kept, fail the recording at once.
    pub async fn fail_compose(
        &self,
        recording_id: Uuid,
        fence: i64,
        code: ComposeFailure,
    ) -> Result<(), ControlError> {
        self.end_run(recording_id, fence, code.as_str(), after_failure(code))
            .await
    }

    async fn end_run(
        &self,
        recording_id: Uuid,
        fence: i64,
        code: &'static str,
        after: AfterFailure,
    ) -> Result<(), ControlError> {
        let mut tx = self.pool.begin().await?;
        let answer = end_run_in(&mut tx, recording_id, fence, code, after).await;
        settle(tx, answer).await
    }
}

/// What a compose claim found.
enum Claimed {
    Nothing,
    Grant(Box<ComposeGrant>),
    /// The job is claimed, but its log can not be opened here.
    NoKey {
        recording_id: Uuid,
        fence: i64,
        after: AfterFailure,
    },
}

fn unavailable(why: &str) -> ControlError {
    ControlError::Unavailable(why.to_owned())
}

fn is_one_running_compose(err: &sqlx::Error) -> bool {
    err.as_database_error().is_some_and(|db_err| {
        db_err.code().as_deref() == Some("23505")
            && db_err.constraint() == Some(ONE_RUNNING_COMPOSE)
    })
}

async fn renew_in(
    conn: &mut PgConnection,
    recording_id: Uuid,
    fence: i64,
    progress_ms: i64,
) -> Result<Lease, ControlError> {
    let job = lock_job(conn, recording_id, COMPOSE, fence)
        .await?
        .running()?;
    extend_lease(conn, recording_id, COMPOSE, COMPOSE_LEASE_SECONDS).await?;
    sqlx::query(
        "UPDATE meeting_recording_jobs SET progress_ms = $2 \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(recording_id)
    .bind(progress_ms.max(0))
    .execute(&mut *conn)
    .await?;
    let (consent_seq, consent_view_seq) = consent_numbers(conn, recording_id).await?;
    Ok(Lease {
        fence,
        server_now_us: job.now_us,
        stop_requested: false,
        consent_seq,
        consent_view_seq,
    })
}

async fn finish_in(
    conn: &mut PgConnection,
    recording_id: Uuid,
    fence: i64,
    output_key: &str,
    size_bytes: i64,
    duration_seconds: i64,
) -> Result<(), ControlError> {
    if lock_recording(conn, recording_id).await?.is_none() {
        return Err(ControlError::Lost);
    }
    let job = lock_job(conn, recording_id, COMPOSE, fence).await?;
    match job.status.as_str() {
        RUNNING => {}
        // The file of this run was taken before: the worker asks again because the first
        // answer did not reach it.
        "done" => return Ok(()),
        _ => return Err(ControlError::Lost),
    }
    let taken = composing_to_processing(
        conn,
        recording_id,
        output_key,
        size_bytes,
        Some(duration_seconds),
    )
    .await?;
    if taken {
        Ok(())
    } else {
        Err(unavailable(
            "the compose job runs, but its recording is not being put together",
        ))
    }
}

async fn end_run_in(
    conn: &mut PgConnection,
    recording_id: Uuid,
    fence: i64,
    code: &'static str,
    after: AfterFailure,
) -> Result<(), ControlError> {
    if lock_recording(conn, recording_id).await?.is_none() {
        return Err(ControlError::Lost);
    }
    let job = lock_job(conn, recording_id, COMPOSE, fence)
        .await?
        .running()?;

    // After the deadline nothing runs again, whatever the code says.
    let wait = wait_seconds(after, job.attempts).filter(|_| !job.is_past_deadline);
    let Some(wait) = wait else {
        let code = if after == AfterFailure::GiveUp {
            code
        } else {
            ComposeFailure::DeadlinePassed.as_str()
        };
        return if composing_to_failed(conn, recording_id, code).await? {
            Ok(())
        } else {
            Err(unavailable(
                "the compose job runs, but its recording is not being put together",
            ))
        };
    };
    let is_delay = !matches!(after, AfterFailure::Hourly { is_delay: false });
    sqlx::query(
        "UPDATE meeting_recording_jobs \
         SET status = 'queued', \
             owner = NULL, \
             lease_until = NULL, \
             next_at = now() + ($2 * interval '1 second'), \
             last_error = $3, \
             first_failed_at = CASE WHEN $4 THEN COALESCE(first_failed_at, now()) \
                                    ELSE first_failed_at END, \
             updated_at = now() \
         WHERE recording_id = $1 AND kind = 'compose'",
    )
    .bind(recording_id)
    .bind(wait)
    .bind(code)
    .bind(is_delay)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_run_waits_by_its_code_and_by_how_often_the_job_ran() {
        let braked = after_failure(ComposeFailure::Internal);
        let waits: Vec<_> = (1..=5).map(|runs| wait_seconds(braked, runs)).collect();
        let expected = [60, 300, 900, 43_200, 43_200].map(Some);
        assert_eq!(waits, expected);

        let hourly = after_failure(ComposeFailure::StoreUnavailable);
        let waits: Vec<_> = (1..=5).map(|runs| wait_seconds(hourly, runs)).collect();
        assert_eq!(waits, [60, 300, 900, 3600, 3600].map(Some));

        assert_eq!(wait_seconds(AfterFailure::StandBack, 1), Some(3600));
        assert_eq!(
            wait_seconds(after_failure(ComposeFailure::LogKeyMissing), 1),
            None
        );
        assert_eq!(
            wait_seconds(after_failure(ComposeFailure::DeadlinePassed), 7),
            None
        );
    }
}
