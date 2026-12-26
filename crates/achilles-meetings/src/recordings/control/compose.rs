//! The calls of a compose worker: it claims the compose job of a recording whose capture
//! ended, renews its lease while it puts the file together, and reports the file or the failure.

use std::time::Duration;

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
    RunEnd, close_overdue_compose, compose_again_delay, composing_to_failed,
    composing_to_processing, lock_recording, requeue_compose,
};
use crate::recordings::types::recording_output_key;

/// The lock a compose claim holds until its transaction ends. Only a claim makes a compose
/// run, so while one claim holds this, what it reads about a running compose stays true until
/// it has written.
const CLAIM_LOCK_KEY: &str = "meeting_recording_compose_claim";

/// One statement takes the job. A run whose worker let its lease run out comes first, because
/// no other compose can run beside it. Among the jobs that wait and are due, the one with the
/// fewest runs comes first, then the one that waited longest: a job that keeps failing does not
/// stand in front of one that never ran. No run starts after the time in which the log is kept.
///
/// A claim never waits for a second job row while it holds one, because a delete of a meeting
/// takes the job rows of its recordings in an order of its own. So a row that somebody else
/// holds is passed over, and a waiting job is tried only when no compose runs at all, lease or
/// not: the database then has nothing to compare the new run with. A run that was lost and is
/// held by somebody else leaves this claim with nothing, and the next one looks again.
const CLAIM_SQL: &str = "\
    UPDATE meeting_recording_jobs j \
    SET fence = j.fence + 1, \
        attempts = j.attempts + 1, \
        status = 'running', \
        owner = $1, \
        lease_until = clock_timestamp() + ($2 * interval '1 second'), \
        progress_ms = NULL, \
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
    /// The run went all the way, and the same input gives the same file: a full try. The job
    /// waits as it does after a file that was rejected, see `compose_again_delay`.
    Braked,
    /// Something the run needs was not there, so it is no full try. The job waits in the same
    /// steps, counted over the claims that were none, and never longer than an hour.
    /// `is_delay`: whether the failure says that this file is late.
    Hourly { is_delay: bool },
    /// This process can not do the run, another one may: an hour's wait from the first time on.
    StandBack,
}

const HOUR: Duration = Duration::from_secs(60 * 60);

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

/// How long the job waits after a run failed. `full_tries` are its runs that went all the way,
/// `other_runs` every other claim: a run that missed something, one whose worker died, one that
/// stood back. The run that just failed is in the count it belongs to. Neither count moves the
/// wait of the other kind. `None`: the job does not run again.
const fn wait_after(after: AfterFailure, full_tries: i32, other_runs: i32) -> Option<Duration> {
    match after {
        AfterFailure::GiveUp => None,
        AfterFailure::StandBack => Some(HOUR),
        AfterFailure::Braked => Some(compose_again_delay(full_tries)),
        AfterFailure::Hourly { .. } => {
            let wait = compose_again_delay(other_runs);
            if wait.as_secs() > HOUR.as_secs() {
                Some(HOUR)
            } else {
                Some(wait)
            }
        }
    }
}

impl RecorderControl {
    /// Takes the next compose job. `None` when none is due, or while another compose runs. A
    /// job whose log key is gone ends its recording as failed here, and the call answers
    /// [`ControlError::KeyMissing`]. A key that only this process can not derive leaves the
    /// recording as it is: the job stands back for an hour.
    pub async fn claim_compose(&self, owner: &str) -> Result<Option<ComposeGrant>, ControlError> {
        check_owner(owner)?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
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
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(CLAIM_LOCK_KEY)
            .execute(&mut *conn)
            .await?;
        let claimed: Result<Option<(Uuid, Uuid, i64, i64)>, sqlx::Error> =
            sqlx::query_as(CLAIM_SQL)
                .bind(owner)
                .bind(COMPOSE_LEASE_SECONDS)
                .fetch_optional(&mut *conn)
                .await;
        let claimed = match claimed {
            Ok(claimed) => claimed,
            // A compose that this claim could not see runs after all. The database keeps the
            // second run out.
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
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let answer = renew_in(&mut tx, recording_id, fence, progress_ms).await;
        settle(tx, answer).await
    }

    /// Hands the file of this run to the recording. The store must hold it under the run's key
    /// with exactly the reported size. The same call again gets the same answer. The hash
    /// worker of this process is woken when the control was given its wake.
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

        let mut tx = achilles_db::begin_request(&self.pool).await?;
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
        settle(tx, answer).await?;
        // The file is committed and waits for the hash worker.
        if let Some(wakes) = &self.wakes {
            wakes.wake_hash();
        }
        Ok(())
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
        let mut tx = achilles_db::begin_request(&self.pool).await?;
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

    // This run is a full try or one of the other claims, never both.
    let full_tries = job
        .full_tries
        .saturating_add(i32::from(after == AfterFailure::Braked));
    let other_runs = job.attempts.saturating_sub(full_tries);
    // After the deadline nothing runs again, whatever the code says.
    let wait = wait_after(after, full_tries, other_runs).filter(|_| !job.is_past_deadline);
    let Some(wait) = wait else {
        let is_own_code =
            after == AfterFailure::GiveUp && code != ComposeFailure::DeadlinePassed.as_str();
        let is_ended = if is_own_code {
            composing_to_failed(conn, recording_id, code).await?
        } else {
            // The deadline ends the recording here as it does when no worker reports it.
            close_overdue_compose(conn, recording_id).await?
        };
        return if is_ended {
            Ok(())
        } else {
            Err(unavailable(
                "the compose job runs, but its recording is not being put together",
            ))
        };
    };
    let end = match after {
        AfterFailure::Braked => RunEnd::FullTry,
        AfterFailure::Hourly { is_delay: false } => RunEnd::Unrelated,
        AfterFailure::Hourly { is_delay: true }
        | AfterFailure::StandBack
        | AfterFailure::GiveUp => RunEnd::Late,
    };
    requeue_compose(conn, recording_id, wait, code, end).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_run_waits_by_its_code_and_by_the_runs_of_its_kind() {
        // A full try waits by the full tries, however many other claims the job had.
        let braked = after_failure(ComposeFailure::Internal);
        for full_tries in 1..=5 {
            for other_runs in [0, 3, 40] {
                assert_eq!(
                    wait_after(braked, full_tries, other_runs),
                    Some(compose_again_delay(full_tries))
                );
            }
        }

        // A run that missed something waits by the other claims, however many full tries.
        let hourly = after_failure(ComposeFailure::StoreUnavailable);
        let expected = [60, 300, 900, 3600, 3600].map(|secs| Some(Duration::from_secs(secs)));
        for full_tries in [0, 3, 40] {
            let waits: Vec<_> = (1..=5)
                .map(|other_runs| wait_after(hourly, full_tries, other_runs))
                .collect();
            assert_eq!(waits, expected);
        }

        assert_eq!(wait_after(AfterFailure::StandBack, 0, 1), Some(HOUR));
        assert_eq!(wait_after(AfterFailure::StandBack, 3, 40), Some(HOUR));
        let key_missing = after_failure(ComposeFailure::LogKeyMissing);
        assert_eq!(wait_after(key_missing, 0, 1), None);
        let deadline_passed = after_failure(ComposeFailure::DeadlinePassed);
        assert_eq!(wait_after(deadline_passed, 3, 4), None);
    }
}
